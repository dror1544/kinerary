-- rollback: compatible — a new table that nothing before this release reads or writes; a prior version ignores it, and dropping it loses only the map pictures a companion made (each is made again on request)
-- Map pictures a trip's companion asked for ("show me the route"): one PNG per row, kept until `expires_at` (14 days) so the relay can
-- send it to a chat, and removed by the companion's `render_map` tool on its next call. The row holds the trip and the picture only:
-- not the place names asked for, not the chat. The picture shows the asker's position only rounded to about 1 km.
-- A row is written BEFORE the render (status 'pending') under a per-trip lock, so the hourly limit counts every attempt, failed ones too. `id` is `map_` + 24 hex characters and is the capability
-- named in the `[[map:<id>]]` token the companion puts in its reply. `created_at` is what the per-trip limit (10 an hour) counts.
-- Any reader must look a picture up by (id, trip_id), never by id alone.
SET LOCAL lock_timeout = '5s';

CREATE TABLE control_plane.map_snapshots (
  id         text PRIMARY KEY CHECK (id ~ '^map_[0-9a-f]{24}$'),
  trip_id    text NOT NULL REFERENCES control_plane.trips(id) ON DELETE CASCADE,
  png        bytea,
  status     text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ok', 'failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

CREATE INDEX map_snapshots_trip_recent ON control_plane.map_snapshots (trip_id, created_at DESC);
CREATE INDEX map_snapshots_created ON control_plane.map_snapshots (created_at);
