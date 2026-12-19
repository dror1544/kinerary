-- rollback: compatible — new table only, nothing reads it yet
--
-- ONE IDENTITY RECORD FOR EVERY MESSAGE SERVICE (single-message-identity project, PR 1 of 8: the table and nothing else).
--
-- `control_plane.trip_identities`: one row per (trip, channel, sender key). It will be the single source of truth for "which sender is which
-- traveller on this trip" and for "when was that sender last seen", across Telegram, WhatsApp and the trip site's web chat. Today that fact
-- is written in five places (trip_person_links, whatsapp_chat_presence, the site's users.telegram_claim_id, the site's whatsapp_senders,
-- and the People tile's own joins) and read from three; this table is where they converge.
--
-- THIS MIGRATION ONLY CREATES THE TABLE. No existing table is altered, no row is copied (the backfill is a later PR), and nothing writes
-- or reads it: with the per-trip switch `single_identity` off for every trip, behaviour is exactly as before. The previous release neither
-- knows nor touches this table, so a rollback keeps the data.
--
-- THE ROSTER STAYS ON THE SITE. `participant_username` points at a roster username; it never copies the roster. It is NULL for a sender
-- nobody has decided about yet (an "undecided" sender, as in whatsapp_chat_presence) and for an ignored one.
--
-- SENDER KEY. The Telegram numeric id (a private-chat id, as in trip_person_links), `wa_` + 32 hex (the relay's keyed hash of a WhatsApp
-- id) or `webu_` + 32 hex (the relay's HMAC of a signed-in web-chat user). Never shown, never logged, never sent to a model. No phone number,
-- message text, message id, media id or chat id is stored here (the rule of whatsapp_chat_presence).
--
-- ROLE IS NOT A COLUMN. A role is derived at read time from the trip's membership, as resolveWhatsAppPerson does today; a stored role is
-- one more value that can go stale and silently promote a removed organizer. (The spec's table lists `role` as "derived at read time".)
--
-- CONFLICT RULE (owner decision 2026-12-16), carried by `decided_by` and `decided_at`, enforced by the writer in a later PR:
--   organizer beats self-claim beats system inference; between two organizer decisions the later `decided_at` wins; an `ignored` set by
--   an organizer is lifted only by an organizer.
--   'organizer' an organizer decided it (dashboard, or the organizer-only confirmation).
--   'self'      the sender claimed it themselves (a numbered reply, a tap on their own name).
--   'system'    inferred (web chat from the signed-in login; membership).
--   'site'      copied from a decision the trip site recorded (its Photo senders page); the writer ranks it as an organizer's.
--
-- PROMPT BOOKKEEPING (prompt_count, last_prompt_at, blocked_until) belongs to the existing WhatsApp prompt machine and is carried across
-- so its counters are not lost; no new prompt on any channel is introduced by this project (WhatsApp quiet rule, owner 2026-12-09).
--
-- Idempotent (IF NOT EXISTS), as migrations in this directory that create only new objects are.

CREATE TABLE IF NOT EXISTS control_plane.trip_identities (
  -- Opaque row id (`tid_` + 32 hex).
  id                   text        PRIMARY KEY,
  trip_id              text        NOT NULL REFERENCES control_plane.trips(id) ON DELETE CASCADE,
  channel              text        NOT NULL,
  sender_key           text        NOT NULL,
  -- The site's username for them; NULL while undecided (and for an ignored sender).
  participant_username text,
  -- The trip name to call them. For an undecided sender only the cleaned channel name; erased when ignored.
  display_name         text,
  -- How we know. NULL while undecided.
  verified_via         text,
  -- Who decided it and when (the conflict rule above). NULL while undecided.
  decided_by           text,
  decided_at           timestamptz,
  -- seen: spoke or posted. left: the channel reported them leaving (the next sighting sets it back to seen).
  -- ignored: an organizer marked the sender "not a member".
  state                text        NOT NULL DEFAULT 'seen',
  -- The one last-seen record. A sighting writes last_seen_at; a photo also writes last_photo_at.
  first_seen_at        timestamptz NOT NULL,
  last_seen_at         timestamptz NOT NULL,
  last_photo_at        timestamptz,
  -- Unchanged from trip_person_links (20261122090000): the control-plane account that redeemed a dashboard code. Same type and FK
  -- (no ON DELETE action, as there), so an account cannot be deleted from under a row that names it.
  account_user_id      text        REFERENCES control_plane.users(id),
  -- WhatsApp prompt machine only; frozen, no new prompts.
  prompt_count         integer     NOT NULL DEFAULT 0,
  last_prompt_at       timestamptz,
  blocked_until        timestamptz,
  CONSTRAINT trip_identities_id_shape CHECK (id ~ '^tid_[0-9a-f]{32}$'),
  CONSTRAINT trip_identities_channel_check CHECK (channel IN ('telegram', 'whatsapp', 'web')),
  -- The key's shape follows the channel, so a hash can never be filed under the wrong one.
  CONSTRAINT trip_identities_sender_shape CHECK (
    (channel = 'telegram' AND sender_key ~ '^[0-9]{1,20}$')
    OR (channel = 'whatsapp' AND sender_key ~ '^wa_[0-9a-f]{32}$')
    OR (channel = 'web' AND sender_key ~ '^webu_[0-9a-f]{32}$')
  ),
  CONSTRAINT trip_identities_username_check CHECK (participant_username IS NULL OR char_length(participant_username) BETWEEN 1 AND 80),
  CONSTRAINT trip_identities_name_check CHECK (display_name IS NULL OR char_length(display_name) BETWEEN 1 AND 80),
  -- How a row came to be, per channel. Spec section 3: interview_chat, group_chat_claim (Telegram); dashboard_code, group_membership,
  -- organizer_confirmed (WhatsApp); site_login (web); site_assignment (an organizer on the site, Telegram or WhatsApp).
  CONSTRAINT trip_identities_verified_via_check CHECK (
    verified_via IS NULL
    OR (channel = 'telegram' AND verified_via IN ('interview_chat', 'group_chat_claim', 'site_assignment'))
    OR (channel = 'whatsapp' AND verified_via IN ('dashboard_code', 'group_membership', 'organizer_confirmed', 'site_assignment'))
    OR (channel = 'web' AND verified_via = 'site_login')
  ),
  CONSTRAINT trip_identities_decided_by_check CHECK (decided_by IS NULL OR decided_by IN ('organizer', 'self', 'system', 'site')),
  -- A named traveller always says how and by whom it was decided: a row that names a person with no provenance cannot be ranked
  -- by the conflict rule, and "unknown ranks lowest" must not be reachable by omission.
  CONSTRAINT trip_identities_decided_check CHECK (
    participant_username IS NULL
    OR (verified_via IS NOT NULL AND decided_by IS NOT NULL AND decided_at IS NOT NULL)
  ),
  CONSTRAINT trip_identities_state_check CHECK (state IN ('seen', 'left', 'ignored')),
  -- An ignored sender keeps no name (the whatsapp_chat_presence rule).
  CONSTRAINT trip_identities_ignored_name CHECK (state <> 'ignored' OR display_name IS NULL),
  CONSTRAINT trip_identities_prompt_count CHECK (prompt_count BETWEEN 0 AND 1000000),
  CONSTRAINT trip_identities_seen_order CHECK (last_seen_at >= first_seen_at)
);

-- One row per sender per channel per trip: the key every resolver call and every sighting upsert uses.
CREATE UNIQUE INDEX IF NOT EXISTS trip_identities_sender_idx
  ON control_plane.trip_identities (trip_id, channel, sender_key);

-- One live row per traveller per channel per trip (the existing "one account per traveller per trip" rule, as one statement for every
-- channel). An ignored row does not hold the slot, so a sender who was hidden can be replaced; an undecided row has no username.
CREATE UNIQUE INDEX IF NOT EXISTS trip_identities_traveller_idx
  ON control_plane.trip_identities (trip_id, channel, participant_username)
  WHERE participant_username IS NOT NULL AND state <> 'ignored';

-- "One person across channels is a read": group a trip's rows by traveller (the People tile's last seen).
CREATE INDEX IF NOT EXISTS trip_identities_person_idx
  ON control_plane.trip_identities (trip_id, participant_username)
  WHERE participant_username IS NOT NULL;

-- The retention sweep (an undecided sender not seen for a long time) and the tile's "most recent" read by age.
CREATE INDEX IF NOT EXISTS trip_identities_seen_idx
  ON control_plane.trip_identities (trip_id, last_seen_at);
