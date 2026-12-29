-- rollback: compatible — two new columns with defaults and one widened CHECK list on trip_deletion_requests; an older release only inserts into that table, naming neither column, and never reads the new state
-- The worker's sweep over trip_deletion_requests (docs/specs/sprint-10/x-trip-delete.md, slice S2): bounded retries,
-- and a state that says the close was given up on.
--
-- `attempts` counts the runs CLAIMED, not the runs that answered, so a run that takes its worker down with it is still
-- counted and the request cannot be retried for ever. `next_attempt_at` is the backoff: a request is not claimed before
-- it. It cannot live in the lease columns, whose pair CHECK forbids an expiry with no owner.
--
-- `close_failed`: the close was tried as often as it will be and did not finish (or cannot, e.g. another trip now holds
-- the slug). The sweep leaves it alone; the operator was told. The trip keeps its deletion mark, so nothing builds it.
ALTER TABLE control_plane.trip_deletion_requests
  ADD COLUMN attempts        integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  ADD COLUMN next_attempt_at timestamptz;

ALTER TABLE control_plane.trip_deletion_requests DROP CONSTRAINT IF EXISTS trip_deletion_requests_state_check;
ALTER TABLE control_plane.trip_deletion_requests ADD CONSTRAINT trip_deletion_requests_state_check CHECK (state IN (
  'requested', 'snapshotting', 'snapshot_failed', 'closing', 'close_failed', 'closed', 'frozen', 'archived',
  'held', 'purging', 'purged', 'purge_failed', 'restored'));
