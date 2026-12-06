-- rollback: compatible — two additive columns on assistant_events (one nullable, one assigned by the database) and one new table; the previous release names its columns on every insert and never reads either, so it runs on this schema unchanged

-- Owner dashboard S4, the live view (docs/specs/sprint-10/x-owner-dashboard.md, section C and AC-7).
--
-- The live view is built on the assistant events the relay already records, because they are the one place a message in and a message
-- out are counted without their text. Two things were missing from them, and a third thing from the relay.
--
-- 1. assistant_events.platform. The events carry `channel_type` (group, organizer_dm: what KIND of chat) but not WHERE it was: Telegram,
--    WhatsApp or the trip site's chat room are not told apart anywhere in the row, and no chat id is stored that could tell them. One closed
--    word is added, set by the relay from the turn's own platform. NULL on every row written before this, and on every row a Hermes plugin
--    writes (it does not know the platform): the view counts those under "unknown". It is a new recorded fact about a conversation, so
--    it is named in the PR for the owner (CLAUDE.md, the family notice that ASSISTANT_EVENTS_ENABLED waits on).
--
-- 2. assistant_events.seq. A reconnect cursor has to be in INSERTION order: `occurred_at` is the relay's clock, and a row lands up to a
--    flush interval (2 s) after it happened, so a cursor on time would skip rows that arrive late. `seq` is assigned by the database when
--    the row is inserted. It is not an event field (the contract has no seq: no caller can set it, GENERATED ALWAYS refuses a value) and it
--    is not served as anything but the stream's cursor.
--    ALTER ... ADD COLUMN ... GENERATED ... AS IDENTITY REWRITES the table, under ACCESS EXCLUSIVE, while the old relay is still writing to
--    it. Production has `lock_timeout = 0`, so the SET LOCAL below makes the file FAIL after 5 s (everything rolled back, nothing half
--    applied) instead of queueing every later insert behind the lock; run it again. The table holds 90 days of metadata-only rows.
--
-- 3. relay_health: the relay's own report of itself, one row per component, written every few seconds while OWNER_LIVE_ENABLED=1. The
--    WhatsApp bridge's state lives only in the relay's memory (BridgeStateTracker), so without this the API cannot say it. The state is a
--    CLOSED word; `observed_at` is the relay's heartbeat, and a row that has not moved is shown as stale, not as its last word.
--
-- WHAT IS NOT HERE: no text, name, phone number, chat id or alias, in any of the three. test/owner-live-leak.test.ts reads the stream and
-- the snapshot against seeded sentinels.

SET LOCAL lock_timeout = '5s';

ALTER TABLE control_plane.assistant_events
  ADD COLUMN platform text CHECK (platform IN ('telegram', 'whatsapp', 'web')),
  ADD COLUMN seq bigint GENERATED ALWAYS AS IDENTITY;

-- The stream reads "everything after this cursor, oldest first".
CREATE UNIQUE INDEX assistant_events_seq_idx ON control_plane.assistant_events (seq);

CREATE TABLE control_plane.relay_health (
  component   text PRIMARY KEY CHECK (component IN ('relay', 'whatsapp_bridge')),
  state       text NOT NULL CHECK (state IN ('up', 'connected', 'unavailable', 'logged_out', 'disconnected', 'other')),
  observed_at timestamptz NOT NULL
);
