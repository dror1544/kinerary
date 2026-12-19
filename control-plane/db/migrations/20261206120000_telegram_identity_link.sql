-- rollback: compatible — a widened CHECK that only a new value passes, one partial unique index and one new table the previous release never reads; the previous release reads person links without branching on verified_via for a Telegram row (chat-router.ts resolveTripPerson, people.ts), and its only writer (the provisioner's organizer link) upserts on (trip_id, telegram_user_id), so an organizer re-interviewed from a DIFFERENT Telegram account would now fail inside that writer's try/except (logged provisioner.organizer_person_link_failed, routing unaffected)
--
-- A TELEGRAM GROUP MEMBER SAYS WHO THEY ARE ON THE TRIP (docs/specs/sprint-9/x-telegram-identity-link.md).
--
-- Three things, and nothing else:
--
--   1. `trip_person_links.verified_via` may be 'group_chat_claim' for a Telegram row: the person tapped their own name in a private
--      chat with the bot, while a live member of the trip's group (relay/telegram-identity.ts `claimTraveller`, the one writer).
--   2. One Telegram account per traveller per trip, in the schema as well as in the writer (a partial unique index, the Telegram
--      twin of trip_person_links_wa_traveller_idx). BEFORE creating it this migration counts the pairs that already break the rule.
--      If there are any it raises a WARNING and does NOT create the index, rather than choosing a row to drop (a re-interview of the
--      organizer from another Telegram account is how one could exist). `claimTraveller` checks the rule itself under a per-trip lock,
--      so a database without the index is still correct; it is only less strict about rows written by something else.
--   3. `control_plane.telegram_identity_prompts`: who was asked "who are you on this trip?", in which state, what was offered. The raw
--      prompt token exists only in the Telegram button and the start link; the table holds its digest. It also holds the account's
--      Telegram first name and @handle as Telegram gave them at the time, ONLY so the organizer can be told who linked themselves and
--      can Release it (the same two fields, with the same checks, as telegram_organizer_trip_links); never an id on any route.
--
-- LOCK HAZARD. The ALTER takes an ACCESS EXCLUSIVE lock on `trip_person_links` while it validates its rows; that table holds one row
-- per linked person (a handful per trip), so the lock is short, and the migration runner applies it in one transaction.

-- ── 1. the widened CHECK ────────────────────────────────────────────────────────────────────────────────────────────────

ALTER TABLE control_plane.trip_person_links
  DROP CONSTRAINT IF EXISTS trip_person_links_verified_via_check;
ALTER TABLE control_plane.trip_person_links
  ADD CONSTRAINT trip_person_links_verified_via_check
    CHECK (
      (platform = 'telegram' AND verified_via IN ('interview_chat', 'group_chat_claim'))
      OR (platform = 'whatsapp' AND verified_via IN ('dashboard_code', 'group_membership'))
    );

-- ── 2. one Telegram account per traveller per trip, if the data allows it ───────────────────────────────────────────────

DO $$
DECLARE
  duplicates integer;
BEGIN
  SELECT count(*) INTO duplicates FROM (
    SELECT 1
      FROM control_plane.trip_person_links
     WHERE platform = 'telegram' AND participant_username IS NOT NULL
     GROUP BY trip_id, participant_username
    HAVING count(*) > 1
  ) pairs;
  IF duplicates > 0 THEN
    RAISE WARNING 'telegram_identity_link: % trip/traveller pair(s) already hold more than one Telegram person link; the unique index trip_person_links_tg_traveller_idx was NOT created. Find them with: SELECT trip_id, participant_username, count(*) FROM control_plane.trip_person_links WHERE platform = ''telegram'' AND participant_username IS NOT NULL GROUP BY 1, 2 HAVING count(*) > 1', duplicates;
  ELSE
    CREATE UNIQUE INDEX IF NOT EXISTS trip_person_links_tg_traveller_idx
      ON control_plane.trip_person_links (trip_id, participant_username)
      WHERE platform = 'telegram' AND participant_username IS NOT NULL;
  END IF;
END
$$;

-- ── 3. the prompts ──────────────────────────────────────────────────────────────────────────────────────────────────────

CREATE TABLE control_plane.telegram_identity_prompts (
  id                  text        PRIMARY KEY,
  trip_id             text        NOT NULL REFERENCES control_plane.trips(id) ON DELETE CASCADE,
  -- The person asked, as Telegram identifies them on every update; the same raw form and shape check as trip_person_links, for the
  -- same reason (a claim is made by comparing the tapper's own id with this one).
  telegram_user_id    text        NOT NULL,
  -- sha256 (hex) of the token in the button and the start link. The token is 64 random bits; the table never holds it.
  token_digest        text        NOT NULL,
  -- open: waiting for an answer (or for the person to open the start link). used: they claimed a traveller. declined: "none of these",
  -- or three typed misses. blocked: an organizer Released their link (never asked again on this trip). expired: asked, not answered.
  state               text        NOT NULL DEFAULT 'open',
  -- The usernames offered, in the order shown, as a JSON array: a tap's index refers ONLY to this list, never to a name from the tap.
  offered             jsonb       NOT NULL DEFAULT '[]'::jsonb,
  suggested           text,
  -- Whether the question went to a private chat that already existed, or an invitation line was posted in the group.
  private_chat        boolean     NOT NULL DEFAULT false,
  telegram_first_name text,
  telegram_username   text,
  -- The traveller the person claimed (state 'used'): how the organizer's list joins a link to who made it.
  claimed_username    text,
  -- When the invitation line was posted in the group (one per 15 minutes per group), and when the question was last shown.
  group_line_at       timestamptz,
  asked_at            timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  -- The question's own life (15 minutes from when it is shown); the invitation line's start link lives 24 hours from created_at.
  expires_at          timestamptz NOT NULL,
  decided_at          timestamptz,
  -- No prompt for this person on this trip until then ('infinity' after a Release).
  blocked_until       timestamptz,
  attempts            integer     NOT NULL DEFAULT 0,
  CONSTRAINT telegram_identity_prompts_user_shape CHECK (telegram_user_id ~ '^[0-9]{1,20}$'),
  CONSTRAINT telegram_identity_prompts_state_check CHECK (state IN ('open', 'used', 'declined', 'blocked', 'expired')),
  CONSTRAINT telegram_identity_prompts_digest_shape CHECK (token_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT telegram_identity_prompts_offered_array CHECK (jsonb_typeof(offered) = 'array'),
  CONSTRAINT telegram_identity_prompts_attempts_check CHECK (attempts BETWEEN 0 AND 10),
  CONSTRAINT telegram_identity_prompts_first_name_check
    CHECK (telegram_first_name IS NULL OR (char_length(telegram_first_name) BETWEEN 1 AND 40 AND position('@' in telegram_first_name) = 0)),
  CONSTRAINT telegram_identity_prompts_username_check
    CHECK (telegram_username IS NULL OR telegram_username ~ '^[A-Za-z0-9_]{1,32}$')
);

-- One open prompt per person per trip.
CREATE UNIQUE INDEX telegram_identity_prompts_open_idx
  ON control_plane.telegram_identity_prompts (trip_id, telegram_user_id)
  WHERE state = 'open';
CREATE UNIQUE INDEX telegram_identity_prompts_token_idx
  ON control_plane.telegram_identity_prompts (token_digest);
-- A private text from a person (is there an open question to answer?) looks only at open prompts: a partial index that is EMPTY while
-- the feature is off everywhere, so that read costs nothing until someone is actually asked.
CREATE INDEX telegram_identity_prompts_open_user_idx
  ON control_plane.telegram_identity_prompts (telegram_user_id)
  WHERE state = 'open';
-- The trigger's own read: has this person been asked lately, or blocked, on this trip.
CREATE INDEX telegram_identity_prompts_person_idx
  ON control_plane.telegram_identity_prompts (trip_id, telegram_user_id, created_at DESC);
