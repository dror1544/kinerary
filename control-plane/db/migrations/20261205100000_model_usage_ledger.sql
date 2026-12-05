-- rollback: compatible — two new tables that no earlier release reads or writes; a prior version ignores them, and dropping them loses only the recorded model-call counts and the owner's prices (re-entered with `owner price-set`)
--
-- OWNER DASHBOARD, SLICE S2 (docs/specs/sprint-10/x-owner-dashboard.md, "A. One usage ledger"): one row per model call the platform can
-- see, and the price table that turns its token counts into dollars at read time.
--
-- WHAT A ROW HOLDS: counts, closed words and ids. NEVER a prompt, an answer, a message, a file name, a failure's `detail` (a BAD_OUTPUT
-- detail is the model's own text) or a secret. `service` and `outcome` are checked against a closed shape here, and the writer
-- (usage-ledger.ts) maps task names and runner failures to them, so a new free-text field cannot arrive by accident.
--
-- NO FOREIGN KEYS to trips or users, on purpose: deleting a trip or an account must not erase what it cost, and a torn-down trip is
-- renamed by `retire_in_db`, not deleted. A row names a trip or a user only when the call site knew one; otherwise they are NULL and the
-- owner's page shows the call as "unattributed" (never guessed).
--
-- TOKENS ARE NULL WHEN THE PROVIDER DID NOT SAY. `total_tokens` is for a provider that reports only a total (a subscription CLI);
-- `cached_tokens` is reserved for a runner that reports it and is NULL today (the claude adapter folds cached input into input_tokens).
-- A row with no input or no output count cannot be priced and is shown as an unknown cost, never as zero.
--
-- `source_key` is the idempotency key for a source that reads usage after the fact (the companions' sessions, a later slice): the same
-- session and turn written twice is one row. The runner wrapper leaves it NULL (a NULL is not equal to another NULL in a UNIQUE index).
SET LOCAL lock_timeout = '5s';

CREATE TABLE control_plane.model_usage_events (
  id            text PRIMARY KEY CHECK (id ~ '^usg_[a-f0-9]{24}$'),
  occurred_at   timestamptz NOT NULL DEFAULT now(),
  trip_id       text CHECK (trip_id IS NULL OR trip_id ~ '^trip_[A-Za-z0-9]{8,64}$'),
  user_id       text CHECK (user_id IS NULL OR user_id ~ '^user_[A-Za-z0-9]{8,64}$'),
  service       text NOT NULL CHECK (service ~ '^[a-z][a-z0-9_.]{0,47}$'),
  -- The runner kind that served the call (claude, codex, openrouter, hermes): what `describe(task).provider` says.
  provider      text CHECK (provider IS NULL OR provider ~ '^[a-z0-9][a-z0-9_.-]{0,39}$'),
  model         text CHECK (model IS NULL OR model ~ '^[A-Za-z0-9][A-Za-z0-9_.:/@+-]{0,99}$'),
  input_tokens  bigint CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens bigint CHECK (output_tokens IS NULL OR output_tokens >= 0),
  cached_tokens bigint CHECK (cached_tokens IS NULL OR cached_tokens >= 0),
  total_tokens  bigint CHECK (total_tokens IS NULL OR total_tokens >= 0),
  latency_ms    integer CHECK (latency_ms IS NULL OR latency_ms >= 0),
  outcome       text NOT NULL CHECK (outcome IN ('ok', 'failed', 'rate_limited', 'timed_out', 'upstream_error', 'unauthorized', 'bad_output')),
  used_fallback boolean NOT NULL DEFAULT false,
  source_key    text UNIQUE CHECK (source_key IS NULL OR char_length(source_key) BETWEEN 1 AND 200)
);
CREATE INDEX model_usage_events_time_idx ON control_plane.model_usage_events (occurred_at);
CREATE INDEX model_usage_events_trip_idx ON control_plane.model_usage_events (trip_id, occurred_at) WHERE trip_id IS NOT NULL;
CREATE INDEX model_usage_events_user_idx ON control_plane.model_usage_events (user_id, occurred_at) WHERE user_id IS NOT NULL;

-- A price is a dated fact. A change INSERTS a new row with a later `effective_from`; nothing here is updated, so history is not
-- rewritten: a call is priced at the latest row at or before its own time. Per provider and model, dollars per million tokens; a price
-- of 0 is a real price (a free model), absence of a row is "unknown".
CREATE TABLE control_plane.model_prices (
  provider               text NOT NULL CHECK (provider ~ '^[a-z0-9][a-z0-9_.-]{0,39}$'),
  model                  text NOT NULL CHECK (model ~ '^[A-Za-z0-9][A-Za-z0-9_.:/@+-]{0,99}$'),
  effective_from         timestamptz NOT NULL,
  input_usd_per_million  numeric(14, 6) NOT NULL CHECK (input_usd_per_million >= 0),
  output_usd_per_million numeric(14, 6) NOT NULL CHECK (output_usd_per_million >= 0),
  set_by                 text NOT NULL CHECK (char_length(set_by) BETWEEN 1 AND 80),
  created_at             timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, model, effective_from)
);
