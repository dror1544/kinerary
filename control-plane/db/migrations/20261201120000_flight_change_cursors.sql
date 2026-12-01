-- rollback: compatible — one new table only; a prior dispatcher marks a trip_flight_changed row skipped (unknown type) and never sends it
-- Flight status watch (docs/specs/sprint-9/x-flight-status-watch.md): ONE LINE PER FLIGHT TO THE TRIP'S GROUP WHEN ITS
-- STATUS CHANGES.
--
-- The trip's own site watches the flight and keeps the changes (its `flight_changes` table, an append-only id sequence).
-- The control plane asks each switched-on trip's site "what changed since the newest change the group heard about?" once a
-- minute through the runtime gateway, and enqueues one targeted outbox row per flight (target 'trip_group', the shape
-- 20261117090000_trip_audience_outbox.sql added). This table is the only state the control plane keeps for it: one row per
-- trip with the id of the newest change it has seen. No flight data is stored here: the site is the source and is asked
-- again on every poll. A trip whose switch is off, or that has no open Telegram group, has its row deleted, so when it comes
-- back it starts from the changes as they are then and never replays history.
--
-- WHAT THIS DOES NOT DO: it sends nothing and changes no existing row. The feature is off for every trip until an operator
-- turns the switch `flight_status_watch` on, and the organizer's own `flight_group_report` setting on the site gates the line.

CREATE TABLE control_plane.flight_change_cursors (
  trip_id        text PRIMARY KEY REFERENCES control_plane.trips(id),
  last_change_id integer NOT NULL CHECK (last_change_id >= 0),
  last_polled_at timestamptz,
  last_sent_at   timestamptz,
  updated_at     timestamptz NOT NULL DEFAULT now()
);
