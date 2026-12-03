-- rollback: compatible — a new table that nothing before this release reads or writes; a prior version ignores it, and dropping it loses only the companion's photo history
-- What became of the photos the relay tried to save from a trip's chats (owner's decision 2026-12-03: the companion can ask the relay).
-- One row per photo that reached an outcome: `saved` (the site has it, a duplicate included), `refused` (the site said no, so it
-- is not retried) or `lost` (the file could not be fetched or the site could not be reached before the media expired). It holds NO
-- name, number, chat id, message id or file: only the trip, the platform, whether it was a group, how it was asked for and when,
-- because the companion reads it as counts ("2 saved, 1 lost in the last hour") and a restart of the relay must not forget them.
-- Rows older than a week are removed by the relay as it writes.
SET LOCAL lock_timeout = '5s';

CREATE TABLE control_plane.photo_save_log (
  id          bigserial PRIMARY KEY,
  trip_id     text NOT NULL REFERENCES control_plane.trips(id) ON DELETE CASCADE,
  platform    text NOT NULL CHECK (platform IN ('telegram', 'whatsapp')),
  group_chat  boolean NOT NULL,
  mode        text NOT NULL CHECK (mode IN ('auto', 'requested')),
  outcome     text NOT NULL CHECK (outcome IN ('saved', 'refused', 'lost')),
  recorded_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX photo_save_log_trip_recent ON control_plane.photo_save_log (trip_id, recorded_at DESC);
