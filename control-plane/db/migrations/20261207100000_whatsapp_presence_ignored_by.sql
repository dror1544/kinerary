-- rollback: compatible — one nullable column on whatsapp_chat_presence that the previous release never reads or writes; its INSERTs and UPDATEs name their columns, so they run unchanged, and a row they leave stale (an 'ignored_by' that no longer matches 'state') is only ever read behind `state = 'ignored'` by this release's code
--
-- WHO MARKED A WHATSAPP SENDER "NOT A MEMBER" (docs/specs/sprint-9/x-whatsapp-identity-link.md; review follow-ups to PR #841).
--
-- A presence row is `ignored` when an organizer marks the sender "not a member": on the trip site's Photo senders page (the SITE'S decision,
-- which the control plane copies) or in the control plane's own list (the ORGANIZER'S decision here, which the site never hears of).
-- When the site later restores the sender, only the first kind may follow it: a sender an organizer hid here must stay hidden whatever the
-- site says, or a site assignment would silently undo a decision made on this page. So the row says which it was.
--
--   'site'      copied from the trip site's `ignored`; the site restoring the sender restores this row too.
--   'organizer' made by "Not a member" in the control plane's list.
--   NULL        a row made before this column existed, and every row that is not ignored. Read as 'organizer': NEVER restored by the site
--               (the fail-safe direction: a hidden sender stays hidden until a person un-hides them).
--
-- Additive and nullable, so the previous release keeps running. No backfill: a NULL is already the safe reading.

ALTER TABLE control_plane.whatsapp_chat_presence ADD COLUMN ignored_by text;
ALTER TABLE control_plane.whatsapp_chat_presence
  ADD CONSTRAINT whatsapp_chat_presence_ignored_by_check CHECK (ignored_by IS NULL OR ignored_by IN ('site', 'organizer'));
