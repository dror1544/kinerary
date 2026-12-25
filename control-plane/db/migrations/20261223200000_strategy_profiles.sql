-- rollback: compatible — seven new tables, their indexes and one append-only trigger on a table this migration creates; nothing existing changes shape, and an older release reads none of them
-- Strategy profiles and usage limits (docs/specs/sprint-10/x-owner-f4-strategy-profiles.md).
--
-- A profile holds a model chain per task and usage limits. It is applied to accounts one by one (account_strategy) or is
-- the default for every account that has no row there: "no assignment" is resolved when read, so nothing is written when
-- an account is created. An account may carry limits of its own over its profile's (strategy_limits, owner_kind 'user').
--
-- limit_events is both the owner's record of who reached which limit and the durable "told once" marker: one row per
-- limit and period. limit_enforcement_state is the relay's own word on whether limits are being enforced at all.

CREATE TABLE IF NOT EXISTS control_plane.strategy_profiles (
  id          text PRIMARY KEY,
  name        text NOT NULL,
  is_default  boolean NOT NULL DEFAULT false,
  -- N4: what a call with tokens and no known cost counts as, in US dollars per million tokens. NULL: such calls are left
  -- out of a cost limit and the page says how many.
  unpriced_usd_per_million numeric,
  -- The owner who saved it, as sha256 of "owner:<owner id>".
  changed_by  text NOT NULL,
  changed_at  timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT strategy_profiles_id_check CHECK (id ~ '^prof_[a-f0-9]{24}$'),
  CONSTRAINT strategy_profiles_name_check CHECK (name ~ '^[A-Za-z0-9][A-Za-z0-9 _.-]{0,39}$'),
  CONSTRAINT strategy_profiles_ceiling_check CHECK (unpriced_usd_per_million IS NULL OR (unpriced_usd_per_million > 0 AND unpriced_usd_per_million <= 10000)),
  CONSTRAINT strategy_profiles_changed_by_check CHECK (changed_by ~ '^sha256:[a-f0-9]{64}$')
);

CREATE UNIQUE INDEX IF NOT EXISTS strategy_profiles_name_idx ON control_plane.strategy_profiles (lower(name));
CREATE UNIQUE INDEX IF NOT EXISTS strategy_profiles_one_default_idx ON control_plane.strategy_profiles (is_default) WHERE is_default;

CREATE TABLE IF NOT EXISTS control_plane.strategy_profile_chains (
  profile_id  text NOT NULL REFERENCES control_plane.strategy_profiles(id) ON DELETE CASCADE,
  task        text NOT NULL,
  runner      text NOT NULL,
  model       text NOT NULL,
  fallbacks   jsonb NOT NULL DEFAULT '[]'::jsonb,

  PRIMARY KEY (profile_id, task),
  CONSTRAINT strategy_profile_chains_task_check CHECK (task ~ '^[a-z][a-z_]{1,39}$'),
  CONSTRAINT strategy_profile_chains_runner_check CHECK (runner IN ('claude', 'codex', 'openrouter', 'hermes')),
  CONSTRAINT strategy_profile_chains_model_check CHECK (model <> '' AND length(model) <= 200),
  CONSTRAINT strategy_profile_chains_fallbacks_check CHECK (jsonb_typeof(fallbacks) = 'array' AND jsonb_array_length(fallbacks) <= 3)
);

CREATE TABLE IF NOT EXISTS control_plane.strategy_limits (
  owner_kind  text NOT NULL,
  owner_id    text NOT NULL,
  service     text NOT NULL,
  subject     text NOT NULL,
  unit        text NOT NULL,
  period      text NOT NULL,
  -- NULL: an account switching its profile's limit for this key off.
  amount      numeric,
  at_limit    text NOT NULL DEFAULT 'stop',
  switch_runner    text,
  switch_model     text,
  switch_fallbacks jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- For a switch limit: the higher amount at which calls stop. NULL: the cheaper chain has no ceiling.
  stop_amount numeric,
  changed_by  text NOT NULL,
  changed_at  timestamptz NOT NULL DEFAULT now(),
  profile_id  text GENERATED ALWAYS AS (CASE WHEN owner_kind = 'profile' THEN owner_id END) STORED
              REFERENCES control_plane.strategy_profiles(id) ON DELETE CASCADE,
  user_id     text GENERATED ALWAYS AS (CASE WHEN owner_kind = 'user' THEN owner_id END) STORED
              REFERENCES control_plane.users(id) ON DELETE CASCADE,

  PRIMARY KEY (owner_kind, owner_id, service, subject, unit, period),
  CONSTRAINT strategy_limits_owner_kind_check CHECK (owner_kind IN ('profile', 'user')),
  CONSTRAINT strategy_limits_service_check CHECK (service IN ('all', 'relay.interpret', 'relay.extract', 'relay.vision', 'relay.judge', 'companion')),
  CONSTRAINT strategy_limits_subject_check CHECK (subject IN ('user', 'trip')),
  CONSTRAINT strategy_limits_unit_check CHECK (unit IN ('tokens', 'cost')),
  CONSTRAINT strategy_limits_period_check CHECK (period IN ('day', 'month')),
  CONSTRAINT strategy_limits_amount_check CHECK (amount IS NULL OR (amount > 0 AND amount <= 1000000000000)),
  CONSTRAINT strategy_limits_off_is_account_only CHECK (amount IS NOT NULL OR owner_kind = 'user'),
  CONSTRAINT strategy_limits_at_limit_check CHECK (at_limit IN ('stop', 'switch')),
  CONSTRAINT strategy_limits_switch_shape CHECK (
    (at_limit = 'switch' AND switch_runner IN ('claude', 'codex', 'openrouter', 'hermes') AND switch_model <> '' AND length(switch_model) <= 200)
    OR (at_limit = 'stop' AND switch_runner IS NULL AND switch_model IS NULL AND stop_amount IS NULL)),
  CONSTRAINT strategy_limits_switch_fallbacks_check CHECK (jsonb_typeof(switch_fallbacks) = 'array' AND jsonb_array_length(switch_fallbacks) <= 3),
  CONSTRAINT strategy_limits_stop_amount_check CHECK (stop_amount IS NULL OR (amount IS NOT NULL AND stop_amount > amount AND stop_amount <= 1000000000000)),
  CONSTRAINT strategy_limits_changed_by_check CHECK (changed_by ~ '^sha256:[a-f0-9]{64}$')
);

CREATE TABLE IF NOT EXISTS control_plane.account_strategy (
  user_id     text PRIMARY KEY REFERENCES control_plane.users(id) ON DELETE CASCADE,
  -- RESTRICT: a profile that accounts are assigned to is not deleted from under them.
  profile_id  text NOT NULL REFERENCES control_plane.strategy_profiles(id) ON DELETE RESTRICT,
  changed_by  text NOT NULL,
  changed_at  timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT account_strategy_changed_by_check CHECK (changed_by ~ '^sha256:[a-f0-9]{64}$')
);

CREATE INDEX IF NOT EXISTS account_strategy_profile_idx ON control_plane.account_strategy (profile_id);

-- No foreign keys: "what did the Free profile say on the 14th" must be answerable after it is gone.
CREATE TABLE IF NOT EXISTS control_plane.strategy_history (
  id          text PRIMARY KEY,
  -- profile: a profile saved or deleted. account_profile: an assignment. account_limits: an account's own limits.
  what        text NOT NULL,
  subject_id  text NOT NULL,
  -- The document as saved; NULL for a deletion or an assignment removed.
  document    jsonb,
  changed_by  text NOT NULL,
  changed_at  timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT strategy_history_id_is_opaque CHECK (id ~ '^sth_[a-f0-9]{32}$'),
  CONSTRAINT strategy_history_what_check CHECK (what IN ('profile', 'account_profile', 'account_limits')),
  CONSTRAINT strategy_history_changed_by_check CHECK (changed_by ~ '^sha256:[a-f0-9]{64}$')
);

CREATE INDEX IF NOT EXISTS strategy_history_subject_idx ON control_plane.strategy_history (what, subject_id, changed_at DESC);

CREATE OR REPLACE FUNCTION control_plane.strategy_history_is_append_only()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'strategy_history is append-only';
END;
$$;

DROP TRIGGER IF EXISTS strategy_history_append_only ON control_plane.strategy_history;
CREATE TRIGGER strategy_history_append_only
  BEFORE UPDATE OR DELETE ON control_plane.strategy_history
  FOR EACH ROW EXECUTE FUNCTION control_plane.strategy_history_is_append_only();

-- One row per limit reached per period. No foreign keys, like the usage ledger: the record outlives the trip and the account.
CREATE TABLE IF NOT EXISTS control_plane.limit_events (
  id            text PRIMARY KEY,
  period_start  date NOT NULL,
  subject       text NOT NULL,
  subject_id    text NOT NULL,
  service       text NOT NULL,
  unit          text NOT NULL,
  period        text NOT NULL,
  -- stop, switch, or unenforced (a switch whose chain could not be built: the call was served as usual).
  action        text NOT NULL,
  amount        numeric NOT NULL,
  used          numeric NOT NULL,
  -- Part of `used` is tokens counted at the profile's ceiling price, or calls were left out for want of one.
  estimated     boolean NOT NULL DEFAULT false,
  -- The person and trip of the first call that met the limit; either may be absent.
  user_id       text,
  trip_id       text,
  profile_id    text,
  calls_refused integer NOT NULL DEFAULT 0,
  first_at      timestamptz NOT NULL DEFAULT now(),
  last_at       timestamptz NOT NULL DEFAULT now(),
  -- When the person was told. Set once, by whoever claims it first.
  told_at       timestamptz,

  CONSTRAINT limit_events_id_check CHECK (id ~ '^lev_[a-f0-9]{24}$'),
  CONSTRAINT limit_events_subject_check CHECK (subject IN ('user', 'trip')),
  CONSTRAINT limit_events_subject_id_check CHECK (subject_id ~ ('^' || subject || '_[A-Za-z0-9]{8,64}$')),
  CONSTRAINT limit_events_unit_check CHECK (unit IN ('tokens', 'cost')),
  CONSTRAINT limit_events_period_check CHECK (period IN ('day', 'month')),
  CONSTRAINT limit_events_action_check CHECK (action IN ('stop', 'switch', 'unenforced')),
  CONSTRAINT limit_events_calls_refused_check CHECK (calls_refused >= 0),
  CONSTRAINT limit_events_once_per_period UNIQUE (subject, subject_id, service, unit, period, period_start)
);

CREATE INDEX IF NOT EXISTS limit_events_last_idx ON control_plane.limit_events (last_at DESC);
CREATE INDEX IF NOT EXISTS limit_events_user_idx ON control_plane.limit_events (user_id, last_at DESC) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS limit_events_trip_idx ON control_plane.limit_events (trip_id, last_at DESC) WHERE trip_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS control_plane.limit_enforcement_state (
  process       text PRIMARY KEY,
  checked_at    timestamptz NOT NULL DEFAULT now(),
  enabled       boolean NOT NULL,
  ledger_on     boolean NOT NULL,
  -- A short reason word (never a provider's or a database's message), and when.
  last_error    text,
  last_error_at timestamptz,

  CONSTRAINT limit_enforcement_state_process_check CHECK (process ~ '^[a-z][a-z0-9_-]{0,31}$'),
  CONSTRAINT limit_enforcement_state_error_check CHECK (last_error IS NULL OR last_error ~ '^[a-z][a-z0-9_]{0,47}$')
);
