-- rollback: compatible — three new tables; nothing existing reads them, and with them empty every code path is the one before
-- A saved model chain for the companions, what each profile holds, and the last delivery attempt
-- (docs/specs/sprint-10/x-owner-f2-companion-delivery.md).
--
-- `companion_model_desired` is the owner's saved chain, in Hermes provider words: at most one row. No row means
-- "nothing wanted": a rollout's companion step then leaves every profile's config.yaml as it is.
-- `companion_model_states` is what a profile's config.yaml holds, as the companion host's installer read it back
-- (the worker's sweep and the rollout both write it). `companion_model_deliveries` is the rollout's last attempt.
--
-- `profile` is the Hermes profile name, an internal identifier: the owner API serves the trip, never this column.
-- The jsonb columns hold provider and model names only. Every reader shape-checks them again before use: the
-- database is not trusted on the companion host, and a stored row is not trusted by the owner API.

CREATE TABLE IF NOT EXISTS control_plane.companion_model_desired (
  id          boolean PRIMARY KEY DEFAULT true,
  chain       jsonb NOT NULL,
  delegation  jsonb,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text NOT NULL,

  CONSTRAINT companion_model_desired_one_row CHECK (id),
  CONSTRAINT companion_model_desired_chain_check CHECK (
    jsonb_typeof(chain) = 'array' AND jsonb_array_length(chain) BETWEEN 1 AND 4 AND pg_column_size(chain) <= 2048),
  CONSTRAINT companion_model_desired_delegation_check CHECK (
    delegation IS NULL OR (jsonb_typeof(delegation) = 'object' AND pg_column_size(delegation) <= 512)),
  CONSTRAINT companion_model_desired_by_check CHECK (char_length(updated_by) BETWEEN 1 AND 120)
);

CREATE TABLE IF NOT EXISTS control_plane.companion_model_states (
  profile     text PRIMARY KEY,
  -- The one live trip that names the profile (none, or several: NULL, never a guess).
  trip_id     text,
  status      text NOT NULL,
  chain       jsonb,
  delegation  jsonb,
  read_at     timestamptz NOT NULL,

  CONSTRAINT companion_model_states_profile_check CHECK (profile ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  CONSTRAINT companion_model_states_trip_check CHECK (trip_id IS NULL OR trip_id ~ '^trip_[A-Za-z0-9]{8,64}$'),
  CONSTRAINT companion_model_states_status_check CHECK (status IN ('ok', 'absent', 'refused', 'unsupported', 'unreadable')),
  CONSTRAINT companion_model_states_chain_check CHECK (
    chain IS NULL OR (status = 'ok' AND jsonb_typeof(chain) = 'array' AND pg_column_size(chain) <= 4096)),
  CONSTRAINT companion_model_states_delegation_check CHECK (
    delegation IS NULL OR (status = 'ok' AND jsonb_typeof(delegation) = 'object' AND pg_column_size(delegation) <= 512))
);

CREATE INDEX IF NOT EXISTS companion_model_states_trip_idx ON control_plane.companion_model_states (trip_id);

CREATE TABLE IF NOT EXISTS control_plane.companion_model_deliveries (
  profile     text PRIMARY KEY,
  trip_id     text NOT NULL,
  outcome     text NOT NULL,
  wanted      jsonb NOT NULL,
  at          timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT companion_model_deliveries_profile_check CHECK (profile ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  CONSTRAINT companion_model_deliveries_trip_check CHECK (trip_id ~ '^trip_[A-Za-z0-9]{8,64}$'),
  CONSTRAINT companion_model_deliveries_outcome_check CHECK (outcome IN (
    'applied', 'unchanged', 'written_not_restarted', 'refused_edited', 'refused_unknown_provenance',
    'refused_provider_not_signed_in', 'refused_invalid', 'failed')),
  CONSTRAINT companion_model_deliveries_wanted_check CHECK (jsonb_typeof(wanted) = 'object' AND pg_column_size(wanted) <= 4096)
);

CREATE INDEX IF NOT EXISTS companion_model_deliveries_trip_idx ON control_plane.companion_model_deliveries (trip_id);
