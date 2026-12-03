-- rollback: compatible — adds one nullable column that a prior version never names; its inserts and updates leave it NULL
-- When an organizer last edited the trip's details (name, destination, type; dates in later slices) from the dashboard
-- (x-dashboard-user-pages S4). NULL means never edited. `syncCardFromIntake` reads it so that confirming an interview again
-- cannot overwrite what the owner chose after the trip was made: an edited card is the owner's.
SET LOCAL lock_timeout = '5s';
ALTER TABLE control_plane.trips ADD COLUMN IF NOT EXISTS details_edited_at timestamptz;
