-- rollback: compatible — adds two columns a prior version never names (one nullable, one defaulted to an empty list); its inserts and updates leave them as they are
-- Which of the trip's details an organizer edited from the dashboard, and when (x-dashboard-user-pages S4). `details_edited_fields` holds
-- the names of the fields the owner changed ('name', 'destination', 'type', and 'dates' in a later slice); `details_edited_at` is the last edit.
-- `syncCardFromIntake` reads the list so that confirming an interview again cannot overwrite what the owner chose after the trip was made,
-- field by field: a trip whose TYPE was edited still takes its confirmed dates.
SET LOCAL lock_timeout = '5s';
ALTER TABLE control_plane.trips
  ADD COLUMN IF NOT EXISTS details_edited_at timestamptz,
  ADD COLUMN IF NOT EXISTS details_edited_fields text[] NOT NULL DEFAULT '{}';
