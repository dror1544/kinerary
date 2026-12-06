-- rollback: compatible — widens a CHECK list by one closed word; the previous worker never writes it, and it only reads the 'queued' and 'sending' rows, which are unchanged
--
-- A delivery whose person can no longer be addressed at the moment of sending (the account is suspended or deleted, the membership was
-- revoked, or the person stopped being an organizer of that trip) ends `skipped`, not `sent`, `failed` or `opted_out`: nothing was
-- decided about their consent, and nothing went out. Boundary review of #804 (finding F3).
SET LOCAL lock_timeout = '5s';

ALTER TABLE control_plane.announcement_deliveries DROP CONSTRAINT announcement_deliveries_result_check;
ALTER TABLE control_plane.announcement_deliveries ADD CONSTRAINT announcement_deliveries_result_check CHECK (result IN (
  'queued', 'sending', 'sent', 'failed', 'opted_out', 'no_address', 'no_chat', 'trip_running', 'not_configured', 'expired', 'skipped'));
