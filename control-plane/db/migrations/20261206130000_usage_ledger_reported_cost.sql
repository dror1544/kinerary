-- rollback: compatible — adds nullable columns only; a prior version never names them, so it writes rows without them (NULL = no reported cost, priced from the table as before) and ignores the cursor columns
--
-- OWNER DASHBOARD, SLICE S2c (docs/specs/sprint-10/x-owner-dashboard.md, "A. One usage ledger"): the cost a provider REPORTS.
--
-- WHY. S2 priced every call at read time from a dated price table the owner keeps by hand, and a model with no price row was an unknown
-- cost. Most providers say what a call cost (OpenRouter's `usage.cost`, the Claude CLI's `total_cost_usd`, a companion's Hermes
-- session counters), so the number is now taken from the provider and the price table is only the fallback, for a provider that
-- reports none (the Codex CLI, a Hermes one-shot). Nothing is guessed: a call that reported no cost and has no price stays NULL.
--
-- `reported_cost_usd` is the amount for the WHOLE ROW (a companion row stands for many calls), in dollars, as an exact decimal. NULL
-- means "the provider said nothing", never 0 (a reported 0, a free model, is a real 0). `cost_source` says what kind of figure it is:
--   reported  — the provider said so on the call (OpenRouter's `usage.cost`; a companion's actual billed cost);
--   estimated — a figure that is not money a provider billed: a Hermes companion's own estimate from a published price snapshot, or
--               what the Claude CLI says a call would have cost at API prices (a quota signal on a subscription);
--   deferred  — NO figure, on purpose: a companion row written while the series has a cost cursor but the host gave no cost reading
--               for it (or a reading below the cursor). The cost cursor is not moved, so the NEXT reading books everything since it,
--               including these calls; pricing them from the table as well would count them twice. The owner's page counts them as
--               unknown and never prices them.
-- A price changed later never rewrites any of them: the owner's page reads `reported_cost_usd` first and the price table only where it
-- is NULL and the source is not `deferred`. A dollar figure always says where it came from: a figure is set with `reported` or
-- `estimated`; NULL goes with no source or with `deferred`.
--
-- THE CURSOR COLUMNS. The companions' counters are cumulative, so the sweep books the DIFFERENCE since its cursor, and now the same for
-- the two cost figures Hermes keeps (its estimate and the actual cost a provider billed it), in millionths of a dollar. NULL means "no
-- cost reading yet": a series whose cursor predates this migration gets its baseline from the next reading WITHOUT booking it (its
-- earlier rows have no reported cost, and booking the whole history onto one row would put it on the wrong day).
SET LOCAL lock_timeout = '5s';

ALTER TABLE control_plane.model_usage_events
  ADD COLUMN reported_cost_usd numeric CHECK (reported_cost_usd IS NULL OR (reported_cost_usd >= 0 AND reported_cost_usd <= 1000000)),
  ADD COLUMN cost_source text CHECK (cost_source IS NULL OR cost_source IN ('reported', 'estimated', 'deferred')),
  ADD CONSTRAINT model_usage_events_cost_pair CHECK ((reported_cost_usd IS NULL) = (cost_source IS NULL OR cost_source = 'deferred'));

ALTER TABLE control_plane.companion_usage_cursors
  ADD COLUMN estimated_cost_micros bigint CHECK (estimated_cost_micros IS NULL OR estimated_cost_micros >= 0),
  ADD COLUMN actual_cost_micros bigint CHECK (actual_cost_micros IS NULL OR actual_cost_micros >= 0);
