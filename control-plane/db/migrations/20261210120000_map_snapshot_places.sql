-- rollback: compatible — an added nullable column; the old code ignores it
-- The places behind a map picture (#879): what the trip chat's interactive map card draws and lists. An array of at most eight
-- `{ n, name, address?, lat, lng }` (n = the pin's number, the address is the geocoder's label), written by the companion's `render_map`
-- with the picture and read by the relay, which posts it to the trip's site with the picture. NULL is a map from before this column,
-- or a PNG-only map: the picture goes alone, as it always did.
-- THIS REVERSES an earlier note of this table (20261203140000_map_snapshots.sql): "the row holds the trip and the picture only: not the
-- place names asked for". Place names ARE stored from here on, for the days the picture is kept (14), because the chat card needs them.
-- Still never stored: the asker's position (the picture shows only a 0.01-degree grid value, and this holds none), a distance, a chat.
-- The same lookup rule holds: by (id, trip_id), never by id alone. The site and the relay re-check every value; this column is not trusted.
SET LOCAL lock_timeout = '5s';

ALTER TABLE control_plane.map_snapshots ADD COLUMN places jsonb;
ALTER TABLE control_plane.map_snapshots ADD CONSTRAINT map_snapshots_places_check
  CHECK (places IS NULL OR (jsonb_typeof(places) = 'array' AND jsonb_array_length(places) <= 8));
