-- rollback: compatible — a widened CHECK that only a new WhatsApp value passes and one new table the previous release never reads; the previous release reads a WhatsApp person link by (trip, sender id) without branching on verified_via (chat-binding-codes.ts resolveWhatsAppPerson, closeIfMembershipEnded, redeemChatBindingCode, removeWhatsAppConnection; people.ts joins a link to an OPEN private binding, which an identity link never has), and listWhatsAppConnections reads a verified_via it does not know as dashboard_code, so a rollback mislabels an organizer_confirmed link on the connections page only (and only if it also has an open binding, which `me` redemption removes)
--
-- A WHATSAPP GROUP MEMBER IS RECOGNISED AS A TRAVELLER, AND SHOWS AS IN THE CHAT (docs/specs/sprint-9/x-whatsapp-identity-link.md).
--
-- Two things, and nothing else:
--
--   1. `trip_person_links.verified_via` may be 'organizer_confirmed' for a WhatsApp row: an organizer confirmed, in the "who is who" list,
--      that this sender is this traveller. ('group_membership', already allowed, is what the sender's own numbered reply writes.)
--      THIS CONSTRAINT IS RESTATED IN FULL. The Telegram identity link (20261206120000) widened the same constraint with
--      'group_chat_claim'; this migration lands after it, so it lists every value that is valid today and dropping one here would
--      reject a Telegram claim already stored. Restating it validates every row once; the table holds a handful of rows per trip.
--   2. `control_plane.whatsapp_chat_presence`: one row per (trip, sender) for a sender seen in a bound group: WHEN, and what KIND, and
--      for as long as nobody has decided who they are, the display name they chose. Never message text, a message id, a media id, a
--      chat id, a phone number or the real WhatsApp id; the sender is the relay's keyed hash (`wa_` + 32 hex), the same value that keys
--      trip_person_links for a WhatsApp row. This AMENDS spec 625 AC-27 ("a WhatsApp id or number is not written to the database") only
--      so far as the keyed id and a bounded display name may live here; phone numbers and real ids still may not.
--
-- LOCK HAZARD. The ALTER takes an ACCESS EXCLUSIVE lock on `trip_person_links` while it validates its rows; that table holds one row per
-- linked person (a handful per trip), so the lock is short, and the migration runner applies it in one transaction.

-- ── 1. the widened CHECK (restated in full) ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE control_plane.trip_person_links
  DROP CONSTRAINT IF EXISTS trip_person_links_verified_via_check;
ALTER TABLE control_plane.trip_person_links
  ADD CONSTRAINT trip_person_links_verified_via_check
    CHECK (
      (platform = 'telegram' AND verified_via IN ('interview_chat', 'group_chat_claim'))
      OR (platform = 'whatsapp' AND verified_via IN ('dashboard_code', 'group_membership', 'organizer_confirmed'))
    );

-- ── 2. who was seen in a group ──────────────────────────────────────────────────────────────────────────────────────────

CREATE TABLE control_plane.whatsapp_chat_presence (
  -- Opaque row id (`wip_` + 32 hex): the only handle the organizer's routes ever carry for a sender.
  id             text        PRIMARY KEY,
  trip_id        text        NOT NULL REFERENCES control_plane.trips(id) ON DELETE CASCADE,
  -- The relay's keyed hash of the sender's linked-identity id; never the id itself.
  sender_id      text        NOT NULL,
  first_seen_at  timestamptz NOT NULL,
  last_seen_at   timestamptz NOT NULL,
  last_photo_at  timestamptz,
  -- The WhatsApp display name (push name), cleaned, ONLY while the sender is undecided: erased the moment they are linked or ignored.
  display_name   text,
  -- seen: spoke in the group. left: the bridge reported them leaving (the next message sets it back to seen). ignored: an organizer
  -- marked them "not a member"; no prompt, no list row, name erased.
  state          text        NOT NULL DEFAULT 'seen',
  left_at        timestamptz,
  prompt_count   integer     NOT NULL DEFAULT 0,
  last_prompt_at timestamptz,
  -- No prompt for this sender on this trip until then ('infinity' after a Release or an organizer's "not a member").
  blocked_until  timestamptz,
  CONSTRAINT whatsapp_chat_presence_sender_shape CHECK (sender_id ~ '^wa_[0-9a-f]{32}$'),
  CONSTRAINT whatsapp_chat_presence_id_shape CHECK (id ~ '^wip_[0-9a-f]{32}$'),
  CONSTRAINT whatsapp_chat_presence_state_check CHECK (state IN ('seen', 'left', 'ignored')),
  CONSTRAINT whatsapp_chat_presence_name_check CHECK (display_name IS NULL OR char_length(display_name) BETWEEN 1 AND 80),
  CONSTRAINT whatsapp_chat_presence_ignored_name CHECK (state <> 'ignored' OR display_name IS NULL),
  CONSTRAINT whatsapp_chat_presence_prompt_count CHECK (prompt_count BETWEEN 0 AND 1000000),
  CONSTRAINT whatsapp_chat_presence_seen_order CHECK (last_seen_at >= first_seen_at)
);

CREATE UNIQUE INDEX whatsapp_chat_presence_sender_idx
  ON control_plane.whatsapp_chat_presence (trip_id, sender_id);
-- The retention sweep (an undecided sender not seen for 60 days) reads by age.
CREATE INDEX whatsapp_chat_presence_seen_idx
  ON control_plane.whatsapp_chat_presence (trip_id, last_seen_at);
