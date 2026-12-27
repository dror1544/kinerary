-- rollback: compatible — nullable columns on trips and web_sessions, new tables, one new trigger and two widened CHECK lists only; nothing existing changes shape for an older release, which reads none of it (an older worker never writes the new reason, and a row that carries it is re-decided on its next sweep)
-- Delete a trip from the organizer dashboard: keep memories, or remove everything
-- (docs/specs/sprint-10/x-trip-delete.md, slice S1: the whole schema, so that S2 to S7 change none of it).
--
-- WHAT IS ACTUALLY USED IN S1: trips.disposition (cancelled / postponed), web_sessions.sign_in_method, and the two
-- reason lists the reconciler's DISPOSITION stop needs. Everything else here is created now and read by later slices
-- (the request queue by S2/S3, the memory copy by S4/S6, the memory connector's OAuth rows by S6), and nothing in S1
-- writes to it.

-- ── trips: archive, deletion mark, disposition ─────────────────────────────────────────────────────────────────────
-- Orthogonal columns, not a 13th lifecycle_state (spec F5; 20261003060350_trip_suspend.sql gives the same reasoning).
ALTER TABLE control_plane.trips
  ADD COLUMN archived_at            timestamptz,
  ADD COLUMN archived_by            text,
  -- Set, under the jobs-then-trips lock order, by the request route (S2). From then on nothing starts building the trip.
  ADD COLUMN deletion_requested_at  timestamptz,
  ADD COLUMN disposition            text CHECK (disposition IN ('cancelled', 'postponed')),
  ADD COLUMN disposition_at         timestamptz,
  ADD COLUMN disposition_by         text;

-- A mark has its time and its author, and a trip with no mark has neither.
ALTER TABLE control_plane.trips
  ADD CONSTRAINT trips_disposition_pair CHECK (
    (disposition IS NULL AND disposition_at IS NULL AND disposition_by IS NULL)
    OR (disposition IS NOT NULL AND disposition_at IS NOT NULL AND disposition_by IS NOT NULL));

-- A dated change to a postponed trip clears the mark ("Moving it to new dates is the existing date change, and clears
-- the mark"). In the database, not at one call site: the card sync in interview.ts, an operator's correction and the
-- dashboard's later date change all write the two columns, and a postponed trip that has new dates is not postponed.
-- It clears only when the same statement did not set the mark itself, and only for 'postponed' (a cancelled trip stays
-- cancelled until somebody undoes it).
CREATE FUNCTION control_plane.trips_clear_postponed_on_new_dates() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.disposition = 'postponed'
     AND NEW.disposition IS NOT DISTINCT FROM OLD.disposition
     AND (NEW.start_date IS DISTINCT FROM OLD.start_date OR NEW.end_date IS DISTINCT FROM OLD.end_date) THEN
    NEW.disposition := NULL;
    NEW.disposition_at := NULL;
    NEW.disposition_by := NULL;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER trips_clear_postponed_on_new_dates
  BEFORE UPDATE OF start_date, end_date ON control_plane.trips
  FOR EACH ROW EXECUTE FUNCTION control_plane.trips_clear_postponed_on_new_dates();

-- ── web_sessions: how the session was signed in ────────────────────────────────────────────────────────────────────
-- Every createWebSession caller writes it. NULL is a session from before this column; the owner-only delete routes
-- read NULL, and any value they do not recognise, as NOT full (fail safe). Only 'password' and 'google' are full.
ALTER TABLE control_plane.web_sessions
  ADD COLUMN sign_in_method text CHECK (sign_in_method IN
    ('password', 'google', 'email_link', 'password_reset', 'invite', 'trip_password', 'telegram'));

-- ── the companion reconciler's new stop reason ─────────────────────────────────────────────────────────────────────
-- A trip marked cancelled or postponed has its companion stopped (reason DISPOSITION), a certain stop. Both lists are
-- closed CHECKs, so the new code has to be allowed before the worker may record it.
ALTER TABLE control_plane.companion_gateways DROP CONSTRAINT IF EXISTS companion_gateways_reason_check;
ALTER TABLE control_plane.companion_gateways ADD CONSTRAINT companion_gateways_reason_check CHECK (reason IN (
  'INTERVIEWER', 'PIN_ON', 'PIN_OFF', 'TEARDOWN', 'RETIRED', 'DISPOSITION',
  'CURRENT_TRIP', 'WARM', 'UNDERWAY', 'REVIVED', 'QUIET_WINDOW', 'ARCHIVED', 'NOT_CURRENT'));
ALTER TABLE control_plane.companion_gateway_events DROP CONSTRAINT IF EXISTS companion_gateway_events_reason_check;
ALTER TABLE control_plane.companion_gateway_events ADD CONSTRAINT companion_gateway_events_reason_check CHECK (reason IN (
  'INTERVIEWER', 'PIN_ON', 'PIN_OFF', 'TEARDOWN', 'RETIRED', 'DISPOSITION',
  'CURRENT_TRIP', 'WARM', 'UNDERWAY', 'REVIVED', 'QUIET_WINDOW', 'ARCHIVED', 'NOT_CURRENT'));

-- ── the work queue and the tombstone ───────────────────────────────────────────────────────────────────────────────
-- NOT `jobs`: jobs.plan_id is NOT NULL (a deletion has no plan) and jobs.trip_id references trips, which the purge
-- deletes, so the purge would delete its own job. This table has NO foreign key, so it outlives the trip as the
-- tombstone: ids, dates, the choice and counts only, never a name, a path or a traveller's text.
CREATE TABLE control_plane.trip_deletion_requests (
  id               text PRIMARY KEY CHECK (id ~ '^tdr_[A-Za-z0-9]{8,64}$'),
  trip_id          text NOT NULL CHECK (trip_id ~ '^trip_[A-Za-z0-9]{8,64}$'),
  choice           text NOT NULL CHECK (choice IN ('archive', 'restore', 'remove_all', 'delete_draft')),
  requested_by     text NOT NULL,
  requested_at     timestamptz NOT NULL DEFAULT now(),
  -- The confirmation is recorded with the request: the forced command refuses a request without it. A request can only
  -- exist from a full session (password or Google), and a trip running now needs the safe word. Both are enforced here,
  -- not only in the route, so a bug in a route cannot write a request the host would then trust.
  sign_in_method   text NOT NULL CHECK (sign_in_method IN ('password', 'google')),
  confirmed_at     timestamptz NOT NULL DEFAULT now(),
  running_now      boolean NOT NULL,
  safe_word_confirmed boolean NOT NULL DEFAULT false,
  state            text NOT NULL DEFAULT 'requested' CHECK (state IN (
    'requested', 'snapshotting', 'snapshot_failed', 'closing', 'closed', 'frozen', 'archived',
    'held', 'purging', 'purged', 'purge_failed', 'restored')),
  -- When the close phase finished; purge_after is that plus 7 days (a fixed product rule, owner 2026-12-25).
  closed_at        timestamptz,
  purge_after      timestamptz,
  -- `held` has one producer: scripts/trip-deletion.py --hold.
  held_by          text,
  held_at          timestamptz,
  lease_owner      text,
  lease_expires_at timestamptz,
  steps            jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(steps) = 'array'),
  report           jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(report) = 'object'),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT trip_deletion_requests_safe_word CHECK (NOT running_now OR safe_word_confirmed),
  CONSTRAINT trip_deletion_requests_lease_pair CHECK ((lease_owner IS NULL) = (lease_expires_at IS NULL)),
  CONSTRAINT trip_deletion_requests_purge_after CHECK (purge_after IS NULL OR closed_at IS NOT NULL)
);
CREATE INDEX trip_deletion_requests_trip_idx ON control_plane.trip_deletion_requests (trip_id, requested_at);
-- The sweep's two questions: what is waiting to be claimed, and what is due to be purged.
CREATE INDEX trip_deletion_requests_work_idx ON control_plane.trip_deletion_requests (state, purge_after);

-- ── the owner's memory copy of an archived trip ────────────────────────────────────────────────────────────────────
-- A derived, filtered index, made from the frozen archive by the site's extractor and loaded by the worker. Both trip_id
-- columns cascade, so the purge of the trip row takes them. The allow-list is applied when the copy is made
-- (shared/memory-visibility.js, S4); the CHECK below is the database's own second wall: nothing stricter than
-- organizers-only is ever stored, whatever wrote it.
CREATE TABLE control_plane.trip_memory_snapshots (
  trip_id            text PRIMARY KEY REFERENCES control_plane.trips(id) ON DELETE CASCADE,
  made_at            timestamptz NOT NULL DEFAULT now(),
  manifest_digest    text NOT NULL CHECK (manifest_digest ~ '^sha256:[a-f0-9]{64}$'),
  allow_list_version integer NOT NULL CHECK (allow_list_version > 0),
  counts             jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(counts) = 'object')
);

CREATE TABLE control_plane.trip_memory_items (
  id         bigserial PRIMARY KEY,
  trip_id    text NOT NULL REFERENCES control_plane.trips(id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (kind IN (
    'trip', 'person', 'need', 'place', 'plan_item', 'booking', 'moment', 'photo', 'rating',
    'chat_message', 'log_line', 'private_conversation')),
  source_id  text NOT NULL CHECK (char_length(source_id) BETWEEN 1 AND 200),
  "at"       timestamptz,
  audience   text NOT NULL CHECK (audience IN ('all', 'organizers')),
  payload    jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  "text"     text,
  -- Hebrew and English alike: the `simple` configuration stems nothing.
  search     tsvector GENERATED ALWAYS AS (to_tsvector('simple', coalesce("text", ''))) STORED,
  -- A re-extract is idempotent: the same item lands on the same row.
  CONSTRAINT trip_memory_items_source UNIQUE (trip_id, kind, source_id)
);
CREATE INDEX trip_memory_items_search_idx ON control_plane.trip_memory_items USING gin (search);
CREATE INDEX trip_memory_items_trip_kind_idx ON control_plane.trip_memory_items (trip_id, kind, "at");

-- ── the memory connector's OAuth (S6): the trip connector's shape, keyed by account ───────────────────────────────
-- Scope memory:read only; tokens and codes are stored as digests, never raw. The authorization code lives in the
-- tokens table (kind 'code', with the redirect and PKCE challenge it was issued against), as the trip connector keeps
-- its codes beside its tokens; that keeps this to the three tables the spec names.
CREATE TABLE control_plane.memory_oauth_clients (
  client_id                  text PRIMARY KEY CHECK (char_length(client_id) BETWEEN 8 AND 200),
  client_secret_digest       text,
  client_name                text CHECK (client_name IS NULL OR char_length(client_name) <= 200),
  redirect_uris              jsonb NOT NULL CHECK (jsonb_typeof(redirect_uris) = 'array'),
  token_endpoint_auth_method text NOT NULL,
  created_at                 timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE control_plane.memory_oauth_grants (
  id           text PRIMARY KEY CHECK (char_length(id) BETWEEN 8 AND 200),
  client_id    text NOT NULL REFERENCES control_plane.memory_oauth_clients(client_id) ON DELETE CASCADE,
  user_id      text NOT NULL REFERENCES control_plane.users(id),
  scope        text NOT NULL DEFAULT 'memory:read' CHECK (scope = 'memory:read'),
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);
CREATE INDEX memory_oauth_grants_user_idx ON control_plane.memory_oauth_grants (user_id) WHERE revoked_at IS NULL;

CREATE TABLE control_plane.memory_oauth_tokens (
  token_digest   text PRIMARY KEY CHECK (token_digest ~ '^sha256:[a-f0-9]{64}$'),
  grant_id       text NOT NULL REFERENCES control_plane.memory_oauth_grants(id) ON DELETE CASCADE,
  kind           text NOT NULL CHECK (kind IN ('code', 'access', 'refresh')),
  expires_at     timestamptz NOT NULL,
  revoked_at     timestamptz,
  -- Only for kind 'code': what it was issued against, and when it was spent.
  redirect_uri   text,
  code_challenge text,
  resource       text,
  used_at        timestamptz
);
CREATE INDEX memory_oauth_tokens_grant_idx ON control_plane.memory_oauth_tokens (grant_id);
