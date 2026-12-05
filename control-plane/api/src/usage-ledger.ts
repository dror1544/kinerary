/**
 * The usage ledger (docs/specs/sprint-10/x-owner-dashboard.md, slice S2, "A. One usage ledger"): one `model_usage_events` row for each
 * model call the control plane's own runners make, and the dated price rows that turn a row's token counts into dollars when the owner
 * reads them (owner-usage-queries.ts).
 *
 * WHERE IT HOOKS IN. `withUsageLedger` wraps a `StructuredModelRunner` on the OUTSIDE (outside `switchableRunner`, so `apply`,
 * `canServe` and `effective` still pass through), which is the one place every task result already passes: relay interpret, extract,
 * vision and judge in the relay process, plan review in the API process. The wrapper reads `describe(task)` BEFORE the call (what will
 * serve it now) and `describeFallback(task)` for a call whose result says `usedFallback`, because `describe` always names the primary
 * and would price every fallback call at the wrong model.
 *
 * WHAT IS RECORDED: counts, closed words, ids, a timestamp. NEVER the prompt, the answer, an attachment, or a failure's `detail` (a
 * BAD_OUTPUT detail is the model's own text). The outcome is the runner's failure REASON, a closed word.
 *
 * RECORDING NEVER CHANGES A CALL. The write is started after the result is in hand and is not awaited (the group judge answers inside
 * a 3-second wall), and a failed write is logged with its SQLSTATE and nothing else.
 *
 * THE SWITCH is `USAGE_LEDGER_ENABLED=1` (exactly "1"), default OFF and read per process, in the shape of `ASSISTANT_EVENTS_ENABLED`:
 * shipping this code never switches recording on. Every process that builds a runner logs `usage_ledger.enabled|disabled` at start.
 *
 * WHAT IS NOT RECORDED YET, so nobody reads a missing row as a free call (`UNWIRED_SOURCES`): the companions (Hermes keeps its own
 * session token counts; a worker job reading them into this table through `recordUsageEvent` with a `sourceKey` is the later slice)
 * and the Hermes extraction fallback inside `itinerary-extract.ts`, which does not go through a runner.
 */
import { randomBytes } from "node:crypto";
import type pg from "pg";
import type { RunnerFailure, RunnerResult, StructuredModelRequest, StructuredModelRunner } from "./model-runner.js";
import { structuredLog } from "./redaction.js";

export const USAGE_LEDGER_SETTING = "USAGE_LEDGER_ENABLED";

/** What the ledger cannot see yet. Printed with the boot line so a deployment knows what the totals leave out. */
export const UNWIRED_SOURCES = ["companion (Hermes sessions)", "hermes extraction fallback"] as const;

/** The ledger's `service` for a runner task. A task nobody mapped is recorded as `other` (never the free text of its name). */
const SERVICE_BY_TASK: Readonly<Record<string, string>> = {
  interpret: "relay.interpret",
  extract: "relay.extract",
  extract_intake: "relay.extract",
  extract_itinerary: "relay.extract",
  read_image: "relay.vision",
  group_judge: "relay.judge",
  plan_review: "plan_review",
};

export function serviceForTask(task: string): string {
  return SERVICE_BY_TASK[task] ?? "other";
}

const TRIP_ID = /^trip_[A-Za-z0-9]{8,64}$/;
const USER_ID = /^user_[A-Za-z0-9]{8,64}$/;
const PROVIDER = /^[a-z0-9][a-z0-9_.-]{0,39}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9_.:/@+-]{0,99}$/;

export type UsageOutcome = "ok" | "failed" | "rate_limited" | "timed_out" | "upstream_error" | "unauthorized" | "bad_output";

const OUTCOME_BY_REASON: Readonly<Partial<Record<RunnerFailure, UsageOutcome>>> = {
  FAILED: "failed",
  RATE_LIMITED: "rate_limited",
  TIMED_OUT: "timed_out",
  UPSTREAM_ERROR: "upstream_error",
  UNAUTHORIZED: "unauthorized",
  BAD_OUTPUT: "bad_output",
};

export interface UsageEvent {
  occurredAt?: Date;
  tripId?: string | null;
  userId?: string | null;
  service: string;
  provider?: string | null;
  model?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cachedTokens?: number | null;
  totalTokens?: number | null;
  latencyMs?: number | null;
  outcome: UsageOutcome;
  usedFallback?: boolean;
  /** Idempotency for a source that reads usage after the fact: the same key written twice is one row. */
  sourceKey?: string | null;
}

const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
const matching = (re: RegExp, value: unknown): string | null => (typeof value === "string" && re.test(value) ? value : null);

/**
 * Writes one row. A value that does not fit the column's shape becomes NULL rather than failing the row (a trip id typed wrongly
 * must not lose the call's cost); `sourceKey` makes a repeat a no-op. Returns whether a row was written.
 */
export async function recordUsageEvent(db: Pick<pg.Pool, "query">, event: UsageEvent): Promise<boolean> {
  const result = await db.query(
    `INSERT INTO control_plane.model_usage_events
       (id, occurred_at, trip_id, user_id, service, provider, model, input_tokens, output_tokens, cached_tokens, total_tokens,
        latency_ms, outcome, used_fallback, source_key)
     VALUES ($1, COALESCE($2, now()), $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
     ON CONFLICT (source_key) DO NOTHING`,
    [
      `usg_${randomBytes(12).toString("hex")}`, event.occurredAt ?? null,
      matching(TRIP_ID, event.tripId), matching(USER_ID, event.userId), event.service,
      matching(PROVIDER, event.provider), matching(MODEL, event.model),
      count(event.inputTokens), count(event.outputTokens), count(event.cachedTokens), count(event.totalTokens),
      count(event.latencyMs), event.outcome, event.usedFallback === true, event.sourceKey ?? null,
    ],
  );
  return (result.rowCount ?? 0) > 0;
}

export interface UsageLedger {
  /** Starts the write and returns at once; a failure is logged, never thrown. */
  record(event: UsageEvent): void;
  /** Resolves when every write started so far has finished (tests, and a clean shutdown). */
  flush(): Promise<void>;
}

export function usageLedgerSetting(env: NodeJS.ProcessEnv): { enabled: boolean; unrecognized: boolean } {
  const raw = (env[USAGE_LEDGER_SETTING] ?? "").trim();
  if (raw === "1") return { enabled: true, unrecognized: false };
  return { enabled: false, unrecognized: !(raw === "" || raw === "0") };
}

function sqlstateOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
}

export function databaseUsageLedger(db: Pick<pg.Pool, "query">, log: (line: string) => void = () => {}): UsageLedger {
  const pending = new Set<Promise<void>>();
  return {
    record(event) {
      const write = recordUsageEvent(db, event).then(() => undefined, (error: unknown) => {
        try {
          log(structuredLog("warn", "usage_ledger.write_failed", { ...(sqlstateOf(error) ? { sqlstate: sqlstateOf(error) } : {}) }));
        } catch { /* logging is never the reason a call fails */ }
      });
      pending.add(write);
      void write.finally(() => pending.delete(write));
    },
    async flush() {
      while (pending.size > 0) await Promise.all([...pending]);
    },
  };
}

/**
 * The ledger for this process, or undefined when the switch is off or there is no database. ALWAYS says which, once: a deployment
 * that forgot the variable gets a line saying recording is off, not a silent empty page.
 */
export function usageLedgerFromEnv(
  env: NodeJS.ProcessEnv, db: Pick<pg.Pool, "query"> | undefined, log: (line: string) => void, process_: string,
): UsageLedger | undefined {
  const setting = usageLedgerSetting(env);
  if (setting.unrecognized) {
    log(structuredLog("warn", "usage_ledger.setting_unrecognized", { setting: USAGE_LEDGER_SETTING, hint: "only 1 enables the usage ledger; treating this as off" }));
  }
  const on = setting.enabled && db !== undefined;
  log(structuredLog(on ? "info" : "warn", on ? "usage_ledger.enabled" : "usage_ledger.disabled", {
    process: process_,
    ...(setting.enabled && !db ? { reason: "no database in this process" } : {}),
    ...(on ? { not_recorded: [...UNWIRED_SOURCES] } : {}),
  }));
  return on ? databaseUsageLedger(db!, log) : undefined;
}

/**
 * Wraps `inner` so each call that reached a model leaves one ledger row. Everything else on the runner (`describe`, `describeFallback`,
 * and a switchable runner's `apply`, `canServe`, `effective`) is passed through untouched. With no ledger, `inner` itself comes back.
 * NOT_CONFIGURED is not recorded: no model was contacted.
 */
export function withUsageLedger<R extends StructuredModelRunner>(inner: R, ledger: UsageLedger | undefined): R {
  if (!ledger) return inner;
  return {
    ...inner,
    async run<T>(req: StructuredModelRequest<T>): Promise<RunnerResult<T>> {
      let primary: { provider: string; model: string } | null = null;
      let fallback: { provider: string; model: string } | null = null;
      try {
        primary = inner.describe ? inner.describe(req.task) : null;
        fallback = inner.describeFallback ? inner.describeFallback(req.task) : null;
      } catch { /* a runner that cannot say what it is still gets its call recorded, unnamed */ }
      const result = await inner.run(req);
      try {
        if (!result.ok && result.reason === "NOT_CONFIGURED") return result;
        const served = result.usedFallback && fallback ? fallback : primary;
        const usage = result.usage;
        ledger.record({
          tripId: req.attribution?.tripId ?? null,
          userId: req.attribution?.userId ?? null,
          service: serviceForTask(req.task),
          provider: served?.provider ?? null,
          model: served?.model ?? null,
          inputTokens: usage?.inputTokens ?? null,
          outputTokens: usage?.outputTokens ?? null,
          totalTokens: usage?.totalTokens ?? null,
          latencyMs: result.ms,
          outcome: result.ok ? "ok" : OUTCOME_BY_REASON[result.reason] ?? "failed",
          usedFallback: result.usedFallback === true,
        });
      } catch { /* recording never changes the answer */ }
      return result;
    },
  } as R;
}

// ── Prices ─────────────────────────────────────────────────────────────────────

export interface PriceRow {
  provider: string;
  model: string;
  effectiveFrom: string;
  inputUsdPerMillion: string;
  outputUsdPerMillion: string;
  setBy: string;
}

export type PriceInput =
  | { ok: true; provider: string; model: string; input: string; output: string; effectiveFrom: Date }
  | { ok: false; error: "INVALID_PROVIDER" | "INVALID_MODEL" | "INVALID_PRICE" | "INVALID_DATE" };

/** A price is a plain non-negative decimal with at most six places and at most eight before the point (what the column holds). */
const PRICE = /^[0-9]{1,8}(\.[0-9]{1,6})?$/;

export function parsePriceInput(raw: { provider?: unknown; model?: unknown; input?: unknown; output?: unknown; from?: unknown }, now: Date): PriceInput {
  const provider = matching(PROVIDER, raw.provider);
  if (!provider) return { ok: false, error: "INVALID_PROVIDER" };
  const model = matching(MODEL, raw.model);
  if (!model) return { ok: false, error: "INVALID_MODEL" };
  if (typeof raw.input !== "string" || !PRICE.test(raw.input) || typeof raw.output !== "string" || !PRICE.test(raw.output)) return { ok: false, error: "INVALID_PRICE" };
  let effectiveFrom = now;
  if (raw.from !== undefined && raw.from !== "") {
    const parsed = typeof raw.from === "string" && /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?Z)?$/.test(raw.from) ? new Date(raw.from.length === 10 ? `${raw.from}T00:00:00Z` : raw.from) : null;
    if (!parsed || Number.isNaN(parsed.getTime())) return { ok: false, error: "INVALID_DATE" };
    effectiveFrom = parsed;
  }
  return { ok: true, provider, model, input: raw.input, output: raw.output, effectiveFrom };
}

/** Inserts a dated price. An existing price is never changed: a second row at the same instant is refused (false). */
export async function insertPrice(
  db: Pick<pg.Pool, "query">, price: Extract<PriceInput, { ok: true }>, setBy: string,
): Promise<boolean> {
  const result = await db.query(
    `INSERT INTO control_plane.model_prices (provider, model, effective_from, input_usd_per_million, output_usd_per_million, set_by)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
    [price.provider, price.model, price.effectiveFrom, price.input, price.output, setBy],
  );
  return (result.rowCount ?? 0) > 0;
}

/** One stored price row, as `listPrices` shapes it (the database's own number formatting), or null. */
export async function findPrice(db: Pick<pg.Pool, "query">, provider: string, model: string, effectiveFrom: Date): Promise<PriceRow | null> {
  const result = await db.query<{ provider: string; model: string; effective_from: Date; i: string; o: string; set_by: string }>(
    `SELECT provider, model, effective_from, input_usd_per_million::text AS i, output_usd_per_million::text AS o, set_by
       FROM control_plane.model_prices WHERE provider = $1 AND model = $2 AND effective_from = $3`,
    [provider, model, effectiveFrom],
  );
  const r = result.rows[0];
  return r ? { provider: r.provider, model: r.model, effectiveFrom: r.effective_from.toISOString(), inputUsdPerMillion: r.i, outputUsdPerMillion: r.o, setBy: r.set_by } : null;
}

export async function listPrices(db: Pick<pg.Pool, "query">, limit = 500): Promise<PriceRow[]> {
  const result = await db.query<{ provider: string; model: string; effective_from: Date; i: string; o: string; set_by: string }>(
    `SELECT provider, model, effective_from, input_usd_per_million::text AS i, output_usd_per_million::text AS o, set_by
       FROM control_plane.model_prices ORDER BY provider, model, effective_from DESC LIMIT $1`,
    [limit],
  );
  return result.rows.map((r) => ({
    provider: r.provider, model: r.model, effectiveFrom: r.effective_from.toISOString(),
    inputUsdPerMillion: r.i, outputUsdPerMillion: r.o, setBy: r.set_by,
  }));
}
