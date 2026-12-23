-- rollback: compatible — two new tables, one index and an append-only trigger on a table this migration creates; nothing existing changes shape, and an older release reads neither
-- A model chain for one trip or one account (docs/specs/sprint-10/x-owner-f3-scoped-bindings.md).
--
-- The GLOBAL chain per task stays where it is, in model_task_settings: an older relay polls that table, so moving its
-- rows here would lose every saved chain on a rollback. This table holds only the exceptions, laid over it:
-- the account's chain, then the trip's, then the global one, then the environment's.
--
-- `scope_id` is the trip or the user. The two generated columns exist to carry the foreign keys, so a deleted trip or
-- account takes its chains with it. The history has no foreign key: "which chain served this trip on the 14th" must be
-- answerable after the trip is gone.

CREATE TABLE IF NOT EXISTS control_plane.model_bindings (
  scope       text NOT NULL,
  scope_id    text NOT NULL,
  task        text NOT NULL,
  runner      text NOT NULL,
  model       text NOT NULL,
  fallbacks   jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- The owner who saved it, as sha256 of "owner:<owner id>", the same form a global chain records.
  changed_by  text NOT NULL,
  changed_at  timestamptz NOT NULL DEFAULT now(),
  trip_id     text GENERATED ALWAYS AS (CASE WHEN scope = 'trip' THEN scope_id END) STORED
              REFERENCES control_plane.trips(id) ON DELETE CASCADE,
  user_id     text GENERATED ALWAYS AS (CASE WHEN scope = 'user' THEN scope_id END) STORED
              REFERENCES control_plane.users(id) ON DELETE CASCADE,

  PRIMARY KEY (scope, scope_id, task),
  CONSTRAINT model_bindings_scope_check CHECK (scope IN ('trip', 'user')),
  CONSTRAINT model_bindings_scope_id_check CHECK (scope_id ~ ('^' || scope || '_[A-Za-z0-9]{8,64}$')),
  CONSTRAINT model_bindings_task_check CHECK (task ~ '^[a-z][a-z_]{1,39}$'),
  CONSTRAINT model_bindings_runner_check CHECK (runner IN ('claude', 'codex', 'openrouter', 'hermes')),
  CONSTRAINT model_bindings_model_check CHECK (model <> '' AND length(model) <= 200),
  CONSTRAINT model_bindings_fallbacks_check CHECK (jsonb_typeof(fallbacks) = 'array' AND jsonb_array_length(fallbacks) <= 3),
  CONSTRAINT model_bindings_changed_by_check CHECK (changed_by ~ '^sha256:[a-f0-9]{64}$')
);

CREATE TABLE IF NOT EXISTS control_plane.model_binding_history (
  id          text PRIMARY KEY,
  scope       text NOT NULL,
  scope_id    text NOT NULL,
  task        text NOT NULL,
  -- Both NULL: the chain was removed and the scope went back to the next one down.
  runner      text,
  model       text,
  fallbacks   jsonb NOT NULL DEFAULT '[]'::jsonb,
  changed_by  text NOT NULL,
  changed_at  timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT model_binding_history_id_is_opaque CHECK (id ~ '^[a-z]{2,12}_[A-Za-z0-9]{8,64}$'),
  CONSTRAINT model_binding_history_scope_check CHECK (scope IN ('trip', 'user')),
  CONSTRAINT model_binding_history_cleared_shape CHECK ((runner IS NULL) = (model IS NULL)),
  CONSTRAINT model_binding_history_changed_by_check CHECK (changed_by ~ '^sha256:[a-f0-9]{64}$')
);

CREATE INDEX IF NOT EXISTS model_binding_history_scope_idx
  ON control_plane.model_binding_history (scope, scope_id, changed_at DESC);

CREATE OR REPLACE FUNCTION control_plane.model_binding_history_is_append_only()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'model_binding_history is append-only';
END;
$$;

DROP TRIGGER IF EXISTS model_binding_history_append_only ON control_plane.model_binding_history;
CREATE TRIGGER model_binding_history_append_only
  BEFORE UPDATE OR DELETE ON control_plane.model_binding_history
  FOR EACH ROW EXECUTE FUNCTION control_plane.model_binding_history_is_append_only();
