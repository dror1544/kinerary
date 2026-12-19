-- rollback: compatible — one new table, written only by the worker's companion usage sweep and read only by the owner's cost page
-- Which companions the usage sweep could read (docs/specs/sprint-10/x-owner-f1-ledger-coverage.md).
--
-- The sweep (control_plane_worker/companion_usage.py) learns on every run which profiles the companion host could not read
-- and why. Until now that went to the worker's log only, so on the owner's Cost page a trip whose companion was not read
-- simply had fewer calls. One row per profile the control plane knows: read or not, the closed reason, when it was last
-- checked and since when it has been in this state. No counts, no model, nothing a person wrote.
--
-- `profile` is the Hermes profile name, an internal identifier: the owner API serves the trip, never this column.

CREATE TABLE IF NOT EXISTS control_plane.companion_usage_reads (
  profile     text PRIMARY KEY,
  -- The one live trip that names the profile, as the sweep resolves it (none, or several: NULL, never a guess).
  trip_id     text,
  status      text NOT NULL,
  checked_at  timestamptz NOT NULL,
  changed_at  timestamptz NOT NULL,

  CONSTRAINT companion_usage_reads_profile_check CHECK (profile ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  CONSTRAINT companion_usage_reads_trip_check CHECK (trip_id IS NULL OR trip_id ~ '^trip_[A-Za-z0-9]{8,64}$'),
  CONSTRAINT companion_usage_reads_status_check CHECK (status IN ('ok', 'absent', 'refused', 'unsupported', 'unreadable'))
);
