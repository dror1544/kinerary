-- rollback: compatible — a new table that nothing before this release reads or writes; a prior version ignores it, and dropping it loses only the map pictures a companion made (each is made again on request)
-- Map pictures a trip's companion asked for ("show me the route"): one PNG per row, kept until `expires_at` (14 days) so the relay can
-- send it to a chat, and removed by the companion's `render_map` tool as it inserts. The row holds the trip and the picture only:
-- not the place names asked for, not the asker's position, not the chat. `id` is `map_` + 24 hex characters and is the capability
-- named in the `[[map:<id>]]` token the companion puts in its reply. `created_at` is what the per-trip limit (10 an hour) counts.
SET LOCAL lock_timeout = '5s';

CREATE TABLE control_plane.map_snapshots (
  id         text PRIMARY KEY CHECK (id ~ '^map_[0-9a-f]{24}$'),
  trip_id    text NOT NULL REFERENCES control_plane.trips(id) ON DELETE CASCADE,
  png        bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

CREATE INDEX map_snapshots_trip_recent ON control_plane.map_snapshots (trip_id, created_at DESC);
