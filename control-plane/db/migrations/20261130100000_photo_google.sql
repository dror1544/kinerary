-- rollback: compatible — new tables only; no earlier release reads or writes them, and a code-only rollback keeps them
-- Google Photos as a second photo library (#699 S3a, docs/specs/sprint-9/699-user-photo-library.md).
--
-- photo_google_albums: Google gives an album back only to the app that made it, and an album has no description to carry
-- Kinerary's marker (Immich's album-by-name-and-marker match, spec Behaviour), so which album is a trip's is kept HERE: one
-- "trip" album per trip (L2) and one "best" album ("Best of <trip>"), per connection. Matching by title would let two trips
-- of the same name share an album.
--
-- photo_google_items: the media item Kinerary created for a photo, by the site's device_asset_id. Google has no "already have
-- these bytes" answer, so this is what makes a re-run of a lost claim not upload twice, and what the later `update` and `best`
-- jobs find their photo by (the library is never searched). `best_added` records that the item went into the "Best of" album:
-- whether Google refuses a second add is not documented, so a second add is never sent.
--
-- photo_oauth_states: the pending "Connect Google Photos" sign-ins. The state is stored as its SHA-256 only, the PKCE verifier
-- sealed under the same key as a connection's credential, and a row is DELETEd to be used (single use, atomically). It is
-- bound to the user and to the web session that started it, and lives ten minutes.
--
-- The first two cascade from what they belong to; disconnecting a library removes its albums map and its items map with it
-- (nothing in Google is touched).

CREATE TABLE control_plane.photo_google_albums (
  connection_id text NOT NULL REFERENCES control_plane.photo_connections(id) ON DELETE CASCADE,
  trip_id text NOT NULL REFERENCES control_plane.trips(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('trip', 'best')),
  album_id text NOT NULL CHECK (album_id ~ '^[A-Za-z0-9_-]{1,255}$'),
  product_url text CHECK (product_url IS NULL OR product_url ~ '^https://'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (connection_id, trip_id, kind)
);

CREATE TABLE control_plane.photo_google_items (
  connection_id text NOT NULL REFERENCES control_plane.photo_connections(id) ON DELETE CASCADE,
  device_asset_id text NOT NULL CHECK (length(device_asset_id) BETWEEN 1 AND 128),
  media_item_id text NOT NULL CHECK (media_item_id ~ '^[A-Za-z0-9_-]{1,255}$'),
  best_added boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (connection_id, device_asset_id)
);

CREATE INDEX photo_google_items_media_idx ON control_plane.photo_google_items (connection_id, media_item_id);

CREATE TABLE control_plane.photo_oauth_states (
  state_digest text PRIMARY KEY CHECK (state_digest ~ '^[a-f0-9]{64}$'),
  user_id text NOT NULL REFERENCES control_plane.users(id) ON DELETE CASCADE,
  session_id text NOT NULL,
  verifier_ct text NOT NULL CHECK (length(verifier_ct) > 0),
  credential_key_id text NOT NULL CHECK (credential_key_id ~ '^k_[0-9a-f]{16}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

CREATE INDEX photo_oauth_states_user_idx ON control_plane.photo_oauth_states (user_id);
CREATE INDEX photo_oauth_states_expires_idx ON control_plane.photo_oauth_states (expires_at);
