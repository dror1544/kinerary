-- rollback: compatible — widens one CHECK and adds one partial index; a release without it resolves a web row as unbound and counts it as an open binding (old resolveChatRoute: a platform other than telegram/whatsapp is `unbound`), and its teardown closes it like any other row
--
-- WEB CHAT, SLICE S4 (docs/specs/sprint-9/x-web-group-chat.md, AC-14): the binding table learns a third platform, `web`,
-- for a trip's own chat room on its site. One room per trip: an open `web` binding is that room's route (chat id
-- `web_<32 hex>@r`, a keyed hash of the trip id, minted by `ensureWebRoomBinding` in `src/web-room.ts`). Nothing sends to or
-- reads from the room yet; this file and the routing code only let the control plane HOLD the row and refuse to treat it as
-- a Telegram or WhatsApp chat anywhere.
--
-- THE ROW HAS NO ADDRESS. The room is the trip itself, so `transport_address` and `phone_last4` stay NULL on a web row, open
-- or closed. The existing CHECKs already say that (`transport_address IS NOT NULL` only for an OPEN WHATSAPP row;
-- `phone_last4` only on a WhatsApp private row), so they are NOT edited here; `web-room-binding.test.ts` pins that a web row
-- carrying either is refused and that a web row closes with both NULL (what teardown's close statement writes).
--
-- THE CHAT ID NEVER HOLDS A TRIP ID. `web_<32 hex>@r` shares no shape with a Telegram id (digits, optional minus, no `@`),
-- a WhatsApp group (`wa_<32 hex>@g`) or a WhatsApp private chat (`wa_<32 hex>@p`), so the unique index over open chat ids
-- (`telegram_chat_bindings_active_chat_idx`) still means "one open binding per chat" across all three platforms, and a chat id
-- alone still selects its row without anyone passing a platform in.
--
-- ONE OPEN ROOM PER TRIP is enforced here, not left to the id derivation: the id is derived with a key that may be rotated,
-- and a rotated key would otherwise let a second room open for the trip. Writers of other platforms are unaffected: the index
-- only covers `platform = 'web'`, and the previous release writes no such row.
--
-- LOCK HAZARD. As in 20261122090000: the ALTER takes an ACCESS EXCLUSIVE lock on `telegram_chat_bindings` while the old API
-- and relay are serving, and production has `lock_timeout = 0`. `applyMigrations` runs each file in one transaction, so the
-- SET LOCAL below is scoped to it: the migration FAILS after 5 seconds (55P03, nothing half applied) instead of queueing
-- every chat lookup behind a stalled ALTER, and is simply run again. Re-adding a CHECK validates every existing row; the
-- table holds one row per bound chat, so that is a short scan.
--
-- NOT CHANGED, on purpose: `trip_person_links` (the web loop resolves the person from the site's own payload, not from a
-- link row) and `chat_binding_codes.platform` (a web room is never bound by a code).

SET LOCAL lock_timeout = '5s';

ALTER TABLE control_plane.telegram_chat_bindings
  DROP CONSTRAINT telegram_chat_bindings_platform_ck,
  DROP CONSTRAINT telegram_chat_bindings_platform_chat_shape_ck;

ALTER TABLE control_plane.telegram_chat_bindings
  ADD CONSTRAINT telegram_chat_bindings_platform_ck
    CHECK (platform IN ('telegram', 'whatsapp', 'web')),
  -- Each platform's chat ids have their own shape; the three cannot overlap. The Telegram branch (`!~ '@'`) already refuses
  -- a web-shaped id on a Telegram row, and a legacy writer that names no platform gets 'telegram' and so cannot write one.
  ADD CONSTRAINT telegram_chat_bindings_platform_chat_shape_ck
    CHECK (
      (platform = 'whatsapp' AND (chat_id ~ '^wa_[0-9a-f]{32}@g$' OR chat_id ~ '^wa_[0-9a-f]{32}@p$'))
      OR (platform = 'web' AND chat_id ~ '^web_[0-9a-f]{32}@r$')
      OR (platform = 'telegram' AND chat_id !~ '@')
    );

CREATE UNIQUE INDEX telegram_chat_bindings_web_room_idx
  ON control_plane.telegram_chat_bindings (trip_id)
  WHERE platform = 'web' AND closed_at IS NULL;
