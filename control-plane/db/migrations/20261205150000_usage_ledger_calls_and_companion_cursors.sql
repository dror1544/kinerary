-- rollback: compatible — one column with a default and two new tables that no earlier release reads or writes; a prior version inserts rows without `calls` (the default 1 applies), counts rows rather than the column, and ignores the cursor table
--
-- OWNER DASHBOARD, SLICE S2b (docs/specs/sprint-10/x-owner-dashboard.md, "A. One usage ledger", AC-3): the companions' usage.
--
-- WHY `calls`. A relay call is one row. A companion's Hermes session reports only COUNTERS (calls and tokens so far, per model), so the
-- sweep that reads them writes one row per series per sweep carrying everything that happened since the last one. Counting that as "1
-- call" would understate a companion's calls by the number of turns in the sweep; `calls` says how many model calls the row stands for.
-- It is 1 for every row written before this migration and by every writer that records a single call, and the owner's page sums it.
--
-- WHY A CURSOR. Hermes counters are CUMULATIVE per (session, model, provider, task). The sweep needs "what has this series reported so
-- far" to write only the difference, and it must survive a restart: the cursor is that, written in the SAME transaction as the ledger
-- row it accounts for. The host sends a one-way hash of (profile, session id, series) in place of the session id; the worker then keys
-- it again with `companion_usage_salt` (one random 32-byte value, made on first use) before storing it, so `series_key` and the ledger's
-- `source_key` cannot be tested against guessed session ids (they are low-entropy) by anyone who reads them.
SET LOCAL lock_timeout = '5s';

ALTER TABLE control_plane.model_usage_events
  ADD COLUMN calls integer NOT NULL DEFAULT 1 CHECK (calls >= 1);

CREATE TABLE control_plane.companion_usage_cursors (
  series_key         text PRIMARY KEY CHECK (series_key ~ '^[a-f0-9]{32}$'),
  api_calls          bigint NOT NULL CHECK (api_calls >= 0),
  input_tokens       bigint NOT NULL CHECK (input_tokens >= 0),
  output_tokens      bigint NOT NULL CHECK (output_tokens >= 0),
  cache_read_tokens  bigint NOT NULL CHECK (cache_read_tokens >= 0),
  cache_write_tokens bigint NOT NULL CHECK (cache_write_tokens >= 0),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE control_plane.companion_usage_salt (
  only_row   boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  salt       bytea NOT NULL CHECK (octet_length(salt) = 32),
  created_at timestamptz NOT NULL DEFAULT now()
);
