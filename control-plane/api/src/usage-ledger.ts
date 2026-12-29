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
 * WHAT IS RECORDED: counts, closed words, ids, a timestamp, and the cost the PROVIDER reported on the call (OpenRouter's `usage.cost` as
 * `reported`; the Claude CLI's `total_cost_usd`, an API-price equivalent, as `estimated`) with its source, `reported_cost_usd` / `cost_source`: bounded, never worked out here, NULL for a runner
 * that reports none (the Codex CLI). The owner's page reads it before the price table (owner-usage-queries.ts). NEVER the prompt, the answer, an attachment, or a failure's `detail` (a
 * BAD_OUTPUT detail is the model's own text). The outcome is the runner's failure REASON, a closed word.
 *
 * RECORDING NEVER CHANGES A CALL. The write is started after the result is in hand and is not awaited (the group judge answers inside
 * a 3-second wall), and a failed write is logged with its SQLSTATE and nothing else.
 *
 * THE SWITCH is `USAGE_LEDGER_ENABLED=1` (exactly "1"), default OFF and read per process, in the shape of `ASSISTANT_EVENTS_ENABLED`:
 * shipping this code never switches recording on. Every process that builds a runner logs `usage_ledger.enabled|disabled` at start.
 *
 * OTHER SOURCES, and what each leaves out (`UNWIRED_SOURCES`, printed with the boot line so nobody reads a missing row as a free call):
 *   - the INTERVIEW sidecar (interview-mcp.ts) has no database; it reports its extraction call to the API over its own session
 *     (`httpUsageLedger`, POST /v1/interview/:id/model-usage), service `interview`.
 *   - HERMES ONE-SHOTS (the extraction fallback, the venue-link, consular and destination-info web searches) run the `hermes` CLI, which
 *     prints the answer and no token counts. They are recorded through `recordHermesCall`: a row with the service, latency and outcome
 *     and NO tokens and NO model, so they count as calls but their cost is "unknown", never 0.
 *   - the COMPANIONS (Hermes sessions of the trips' own profiles) are read by the worker's companion usage sweep
 *     (worker/control_plane_worker/companion_usage.py) from each profile's session counters, service `companion`; that job has its own
 *     switch and boot line, in the worker.
 */
import { RUNNER_KINDS } from "./model-task-settings.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import type pg from "pg";
import type { RunnerFailure, RunnerResult, StructuredModelRequest, StructuredModelRunner } from "./model-runner.js";
import { captureHermesUsage, type HermesOneShotUsage } from "./hermes-oneshot.js";
import { structuredLog } from "./redaction.js";

export const USAGE_LEDGER_SETTING = "USAGE_LEDGER_ENABLED";

/** What the ledger cannot see yet. Printed with the boot line so a deployment knows what the totals leave out. */
export const UNWIRED_SOURCES = [
  "hermes one-shot calls carry no token counts unless HERMES_ONESHOT_USAGE=1 (without it their cost reads as unknown)",
  "companion sessions are recorded by the worker's usage sweep, not by this process",
  "the interview service's calls are reported without the cost a provider gave (priced from the price table, or unknown)",
] as const;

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

const SERVICE = /^[a-z][a-z0-9_.]{0,47}$/;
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
  /** How many model calls this row stands for: 1 (the default) for a call recorded as it happened, more for a row that sums a companion's turns. */
  calls?: number | null;
  /**
   * What the provider SAID this call (or, for a companion row, these calls) cost, in dollars: the owner's page reads it before the price
   * table. Absent or invalid is NULL, never 0 (a reported 0 is a real 0). It is stored only together with `costSource`.
   */
  reportedCostUsd?: number | null;
  costSource?: CostSource | null;
}

/**
 * `reported`: the provider said so on the call, as money charged. `estimated`: a figure that is not money a provider billed (a
 * companion Hermes's own estimate, or the Claude CLI's "what this would cost at API prices"). A third value, `deferred`, is written only
 * by the worker's companion sweep (a row whose cost the next reading books) and is never a figure: see the migration.
 */
export const COST_SOURCES = ["reported", "estimated"] as const;
export type CostSource = (typeof COST_SOURCES)[number];
/** No single call or row reports more than this (the column's CHECK holds the same bound): a figure beyond it is not a cost, so it is dropped to NULL, not clamped. */
export const MAX_REPORTED_COST_USD = 1_000_000;

/** The pair the ledger stores: both set or both NULL. A figure that is not a finite number in range, or has no known source, is NULL. */
export function reportedCostPair(cost: unknown, source: unknown): { cost: string | null; source: CostSource | null } {
  if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0 || cost > MAX_REPORTED_COST_USD) return { cost: null, source: null };
  if (typeof source !== "string" || !(COST_SOURCES as readonly string[]).includes(source)) return { cost: null, source: null };
  return { cost: cost.toFixed(8), source: source as CostSource };
}

const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
const matching = (re: RegExp, value: unknown): string | null => (typeof value === "string" && re.test(value) ? value : null);

/**
 * Writes one row. A value that does not fit the column's shape becomes NULL rather than failing the row (a trip id typed wrongly
 * must not lose the call's cost); `sourceKey` makes a repeat a no-op. Returns whether a row was written.
 */
/** A ledger write waits at most this long for a lock on the table and runs at most this long. */
export const USAGE_WRITE_TIMEOUT_MS = 2000;
/** Writes in flight at once, and writes waiting for their turn. Beyond both, a write is dropped and counted. */
export const USAGE_WRITE_CONCURRENCY = 2;
export const USAGE_WRITE_MAX_PENDING = 100;
/** The `calls` column is an integer: a row never stands for more calls than it holds. */
export const MAX_CALLS_PER_ROW = 2_000_000_000;

type LedgerDb = Pick<pg.Pool, "query"> & Partial<Pick<pg.Pool, "connect">>;

export async function recordUsageEvent(db: LedgerDb, event: UsageEvent, options: { timeoutMs?: number } = {}): Promise<boolean> {
  const sql = `INSERT INTO control_plane.model_usage_events
       (id, occurred_at, trip_id, user_id, service, provider, model, input_tokens, output_tokens, cached_tokens, total_tokens,
        latency_ms, outcome, used_fallback, source_key, calls, reported_cost_usd, cost_source)
     VALUES ($1, COALESCE($2, now()), $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
     ON CONFLICT (source_key) DO NOTHING`;
  const paid = reportedCostPair(event.reportedCostUsd, event.costSource);
  const values = [
    `usg_${randomBytes(12).toString("hex")}`, event.occurredAt ?? null,
    matching(TRIP_ID, event.tripId), matching(USER_ID, event.userId), event.service,
    matching(PROVIDER, event.provider), matching(MODEL, event.model),
    count(event.inputTokens), count(event.outputTokens), count(event.cachedTokens), count(event.totalTokens),
    count(event.latencyMs), event.outcome, event.usedFallback === true, event.sourceKey ?? null,
    Math.min(MAX_CALLS_PER_ROW, Math.max(1, count(event.calls) ?? 1)),
    paid.cost, paid.source,
  ];
  // On a pool, in a transaction of its own with a lock and a statement timeout: a lock someone else holds on the ledger (a migration,
  // a manual LOCK) ends this write after `timeoutMs` and returns its connection instead of holding it, so the relay's own queries,
  // which share this pool, are not starved behind a table nobody can write.
  if (db.connect) {
    const ms = Math.max(50, Math.floor(options.timeoutMs ?? USAGE_WRITE_TIMEOUT_MS));
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL lock_timeout = '${ms}ms'`);
      await client.query(`SET LOCAL statement_timeout = '${ms}ms'`);
      const result = await client.query(sql, values);
      await client.query("COMMIT");
      return (result.rowCount ?? 0) > 0;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
  const result = await db.query(sql, values);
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

/**
 * The ledger over a database. A call's answer never waits for it, and it never holds more than USAGE_WRITE_CONCURRENCY connections of
 * the pool it shares with the relay: writes beyond that queue (at most USAGE_WRITE_MAX_PENDING in all), and a write that does not fit
 * is DROPPED and counted, with one `usage_ledger.dropped` line carrying the count when the queue next empties. A cost row lost in a
 * database that cannot take it is the lesser harm; the relay's other queries starved behind it is the greater.
 */
export function databaseUsageLedger(
  db: LedgerDb, log: (line: string) => void = () => {}, options: { timeoutMs?: number; concurrency?: number; maxPending?: number } = {},
): UsageLedger {
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? USAGE_WRITE_CONCURRENCY));
  const maxPending = Math.max(1, Math.floor(options.maxPending ?? USAGE_WRITE_MAX_PENDING));
  const queue: UsageEvent[] = [];
  let running = 0;
  let dropped = 0;
  let idle: Array<() => void> = [];
  const say = (event: string, fields: Record<string, unknown>) => {
    try { log(structuredLog("warn", event, fields)); } catch { /* logging is never the reason a call fails */ }
  };
  const pump = (): void => {
    while (running < concurrency && queue.length > 0) {
      const event = queue.shift()!;
      running += 1;
      void recordUsageEvent(db, event, options).then(() => undefined, (error: unknown) => {
        say("usage_ledger.write_failed", { ...(sqlstateOf(error) ? { sqlstate: sqlstateOf(error) } : {}) });
      }).finally(() => {
        running -= 1;
        pump();
        if (running === 0 && queue.length === 0) {
          if (dropped > 0) { say("usage_ledger.dropped", { count: dropped, effect: "those calls have no ledger row" }); dropped = 0; }
          const waiting = idle;
          idle = [];
          for (const resolve of waiting) resolve();
        }
      });
    }
  };
  return {
    record(event) {
      if (running + queue.length >= maxPending) { dropped += 1; return; }
      queue.push(event);
      pump();
    },
    flush() {
      return running === 0 && queue.length === 0 ? Promise.resolve() : new Promise<void>((resolve) => { idle.push(resolve); });
    },
  };
}

/**
 * The ledger for this process, or undefined when the switch is off or there is no database. ALWAYS says which, once: a deployment
 * that forgot the variable gets a line saying recording is off, not a silent empty page.
 */
export function usageLedgerFromEnv(
  env: NodeJS.ProcessEnv, db: LedgerDb | undefined, log: (line: string) => void, process_: string,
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
 * NOT_CONFIGURED is not recorded: no model was contacted. Nor is LIMIT_REACHED (a usage limit stopped the call before any runner was
 * built): a stopped call is not usage, and a row for it would count against the very limit that stopped it.
 */
export function withUsageLedger<R extends StructuredModelRunner>(
  inner: R, ledger: UsageLedger | undefined, options: { service?: string } = {},
): R {
  if (!ledger) return inner;
  const forcedService = options.service !== undefined && SERVICE.test(options.service) ? options.service : undefined;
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
        if (!result.ok && (result.reason === "NOT_CONFIGURED" || result.reason === "LIMIT_REACHED")) return result;
        const served = result.servedBy ?? (result.usedFallback && fallback ? fallback : primary);
        const usage = result.usage;
        ledger.record({
          tripId: req.attribution?.tripId ?? null,
          userId: req.attribution?.userId ?? null,
          service: forcedService ?? serviceForTask(req.task),
          provider: served?.provider ?? null,
          model: served?.model ?? null,
          inputTokens: usage?.inputTokens ?? null,
          outputTokens: usage?.outputTokens ?? null,
          totalTokens: usage?.totalTokens ?? null,
          latencyMs: result.ms,
          outcome: result.ok ? "ok" : OUTCOME_BY_REASON[result.reason] ?? "failed",
          usedFallback: result.usedFallback === true,
          // What the provider reported on this call, as it said it: OpenRouter's `usage.cost` (`billed`) is `reported`; the Claude CLI's
          // `total_cost_usd` (`api_equivalent`: what the call would cost at API prices, a quota signal on a subscription, not money
          // spent) is `estimated`, and so is a cost whose kind is not stated: a figure is never called billed unless the runner says so.
          // A runner that reports none (the Codex CLI) leaves it NULL; nothing is worked out here from a price.
          ...(usage?.costUsd !== undefined ? { reportedCostUsd: usage.costUsd, costSource: usage.costKind === "billed" ? "reported" as const : "estimated" as const } : {}),
        });
      } catch { /* recording never changes the answer */ }
      return result;
    },
  } as R;
}

// ── Calls that go through no runner ─────────────────────────────────────────────

/**
 * The ledger a call site with no runner of its own writes to. Two layers: the one a request or tool call is running under
 * (`runWithUsageLedger`, the interview sidecar's per-session ledger) and the process's own (`setProcessUsageLedger`, set once at boot
 * by the relay and the API). With neither, `recordHermesCall` runs the call and records nothing: the same "off" as the switch.
 */
const callScope = new AsyncLocalStorage<{ ledger: UsageLedger; service?: string }>();
let processLedger: UsageLedger | undefined;

export function setProcessUsageLedger(ledger: UsageLedger | undefined): void {
  processLedger = ledger;
}

/** `service` relabels every call under it EXCEPT `enrichment` (the interview sidecar: an extraction fallback is `interview`, a web search stays `enrichment`). */
export function runWithUsageLedger<T>(ledger: UsageLedger | undefined, fn: () => T, options: { service?: string } = {}): T {
  return ledger ? callScope.run({ ledger, ...(options.service ? { service: options.service } : {}) }, fn) : fn();
}

/**
 * Runs one `hermes` CLI one-shot (a web search, an extraction fallback) and records it: service, latency, a closed outcome. In its
 * text format the CLI prints no token counts, so the row has none and no model, and the owner's page counts it as an UNPRICED call,
 * not a free one. With HERMES_ONESHOT_USAGE=1 the call is started in the CLI's JSON format and the row carries both (hermes-oneshot.ts).
 * Whatever `fn` returns or throws is passed through unchanged; nothing of either (an answer, an error message) is recorded.
 */
export async function recordHermesCall<T>(
  service: string, fn: () => Promise<T>, attribution: { tripId?: string | null; userId?: string | null } = {},
): Promise<T> {
  const scoped = callScope.getStore();
  const ledger = scoped?.ledger ?? processLedger;
  if (!ledger) return fn();
  const labelled = scoped?.service && service !== "enrichment" ? scoped.service : service;
  const started = Date.now();
  // `usage` is what the one-shot itself reported, when HERMES_ONESHOT_USAGE is on and the CLI said (hermes-oneshot.ts): the model
  // and the token counts, so the row can be priced. Absent, the row is as it always was.
  const write = (outcome: UsageOutcome, usage?: HermesOneShotUsage): void => {
    try {
      ledger.record({
        service: labelled, provider: "hermes", model: usage?.model ?? null, tripId: attribution.tripId ?? null, userId: attribution.userId ?? null,
        ...(usage ? { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cachedTokens: usage.cachedTokens, totalTokens: usage.totalTokens } : {}),
        latencyMs: Date.now() - started, outcome,
      });
    } catch { /* recording never changes a call */ }
  };
  try {
    const { value, usage } = await captureHermesUsage(fn);
    write("ok", usage);
    return value;
  } catch (error) {
    // Only the START of the error's message is read, for one closed word: the CLI wrappers begin a timeout with "hermes timed out".
    const message = error instanceof Error ? error.message : "";
    write(/^hermes timed out/.test(message) ? "timed_out" : "failed");
    throw error;
  }
}

/**
 * A ledger for a process that has no database (the interview sidecar): each event is POSTed to the API, which validates and writes it.
 * Fire and forget, bounded (at most HTTP_USAGE_MAX_IN_FLIGHT at once, the rest dropped and counted like a full database queue), and a
 * failure is one warning line with no response body. `post` is the caller's authenticated request; the body is the event's counts and
 * closed words, never a prompt or an answer.
 */
export const HTTP_USAGE_MAX_IN_FLIGHT = 4;
export function httpUsageLedger(post: (body: Record<string, unknown>) => Promise<unknown>, log: (line: string) => void = () => {}): UsageLedger {
  let inFlight = 0;
  let dropped = 0;
  let idle: Array<() => void> = [];
  const say = (event: string, fields: Record<string, unknown>) => {
    try { log(structuredLog("warn", event, fields)); } catch { /* never the reason a call fails */ }
  };
  return {
    record(event) {
      if (inFlight >= HTTP_USAGE_MAX_IN_FLIGHT) { dropped += 1; return; }
      inFlight += 1;
      const body: Record<string, unknown> = {
        service: event.service, provider: event.provider ?? null, model: event.model ?? null,
        inputTokens: event.inputTokens ?? null, outputTokens: event.outputTokens ?? null, totalTokens: event.totalTokens ?? null,
        latencyMs: event.latencyMs ?? null, outcome: event.outcome, usedFallback: event.usedFallback === true,
      };
      void post(body).then(() => undefined, () => { say("usage_ledger.report_failed", { effect: "that call has no ledger row" }); }).finally(() => {
        inFlight -= 1;
        if (inFlight === 0) {
          if (dropped > 0) { say("usage_ledger.dropped", { count: dropped, effect: "those calls have no ledger row" }); dropped = 0; }
          const waiting = idle;
          idle = [];
          for (const resolve of waiting) resolve();
        }
      });
    },
    flush: () => (inFlight === 0 ? Promise.resolve() : new Promise<void>((resolve) => { idle.push(resolve); })),
  };
}

/**
 * What a sidecar's report may carry, re-checked on the server (the sidecar is a process outside this one): a closed service list, the
 * ledger's own shapes, counts. A value of the wrong shape is dropped to NULL by `recordUsageEvent`, and a service outside the list is
 * refused. The provider is one of the runners (`RUNNER_KINDS`), or nothing: the caller holds an organizer's session, so a free word here would
 * be that person's text on the owner's pages. The trip and the user are NOT taken from the report: the route fills them from the session the sidecar authenticated with.
 */
export const REPORTABLE_SERVICES = ["interview", "enrichment"] as const;
const OUTCOMES: readonly UsageOutcome[] = ["ok", "failed", "rate_limited", "timed_out", "upstream_error", "unauthorized", "bad_output"];
/** The most one reported call may say it used (a count beyond it is refused, not clamped: it is not a call), and the longest it may say it took (a latency beyond it is clamped: it is no cost input). */
export const REPORTED_MAX_TOKENS = 2_000_000;
export const REPORTED_MAX_LATENCY_MS = 300_000;
export function parseReportedUsage(raw: unknown): { ok: true; event: UsageEvent } | { ok: false } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ok: false };
  const r = raw as Record<string, unknown>;
  if (typeof r.service !== "string" || !(REPORTABLE_SERVICES as readonly string[]).includes(r.service)) return { ok: false };
  if (typeof r.outcome !== "string" || !(OUTCOMES as readonly string[]).includes(r.outcome)) return { ok: false };
  // A count is absent (null or missing) or a whole number within its bound. Anything else (a string, a fraction, a negative, 9e15) is a
  // bad report: refused whole, so a caller cannot book a bill by sending a number the writer would only round.
  const bounded = (value: unknown, max: number): number | null | undefined =>
    value === undefined || value === null ? null : typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max ? value : undefined;
  const inputTokens = bounded(r.inputTokens, REPORTED_MAX_TOKENS);
  const outputTokens = bounded(r.outputTokens, REPORTED_MAX_TOKENS);
  const totalTokens = bounded(r.totalTokens, REPORTED_MAX_TOKENS);
  // Latency is not a cost input: a number past the cap is clamped to it, not a reason to lose the call's tokens. Negative or not a whole number is still refused.
  const latencyMs = bounded(r.latencyMs, Number.MAX_SAFE_INTEGER);
  if (inputTokens === undefined || outputTokens === undefined || totalTokens === undefined || latencyMs === undefined) return { ok: false };
  return {
    ok: true,
    event: {
      service: r.service, outcome: r.outcome as UsageOutcome,
      provider: (RUNNER_KINDS as readonly unknown[]).includes(r.provider) ? (r.provider as string) : null, model: matching(MODEL, r.model),
      inputTokens, outputTokens, totalTokens, latencyMs: latencyMs === null ? null : Math.min(latencyMs, REPORTED_MAX_LATENCY_MS), usedFallback: r.usedFallback === true,
    },
  };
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
  | { ok: false; error: "INVALID_PROVIDER" | "INVALID_MODEL" | "INVALID_PRICE" | "INVALID_DATE" | "PRICE_IN_PAST" };

/** A price is a plain non-negative decimal with at most six places and at most eight before the point (what the column holds). */
const PRICE = /^[0-9]{1,8}(\.[0-9]{1,6})?$/;

/** A price may start this long before "now" (clock difference between a caller and this server) and still count as now. */
export const PRICE_PAST_SLACK_MS = 60_000;
const PRICE_YEARS = { min: 2000, max: 2100 } as const;

/**
 * A strict UTC day or instant (`YYYY-MM-DD`, `YYYY-MM-DDTHH:MM[:SS]Z`) that is real: a day or hour that does not exist is refused, not
 * rolled over (2026-02-30), and only years 2000 to 2100 are accepted, so no year the database driver would store in local time (a year
 * before 1900 comes back minutes off) can reach a row.
 */
function parsePriceDate(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?Z)?$/.exec(value);
  if (!m) return null;
  const [year, month, day, hour, minute, second] = [m[1], m[2], m[3], m[4] ?? "0", m[5] ?? "0", m[6] ?? "0"].map(Number) as [number, number, number, number, number, number];
  if (year < PRICE_YEARS.min || year > PRICE_YEARS.max) return null;
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  const same = date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    && date.getUTCHours() === hour && date.getUTCMinutes() === minute && date.getUTCSeconds() === second;
  return same ? date : null;
}

/**
 * A price starts NOW unless a later `from` is given. A start in the past is refused (PRICE_IN_PAST) unless `allowPast` is set, because
 * a cost that is COMPUTED (the call reported none) is read from the price in force at each call's own time: a price dated before calls
 * already recorded reprices them. A cost the provider reported is stored with the call and never repriced. Only the operator's
 * `--backdate` sets `allowPast`.
 */
export function parsePriceInput(
  raw: { provider?: unknown; model?: unknown; input?: unknown; output?: unknown; from?: unknown }, now: Date, options: { allowPast?: boolean } = {},
): PriceInput {
  const provider = matching(PROVIDER, raw.provider);
  if (!provider) return { ok: false, error: "INVALID_PROVIDER" };
  const model = matching(MODEL, raw.model);
  if (!model) return { ok: false, error: "INVALID_MODEL" };
  if (typeof raw.input !== "string" || !PRICE.test(raw.input) || typeof raw.output !== "string" || !PRICE.test(raw.output)) return { ok: false, error: "INVALID_PRICE" };
  let effectiveFrom = now;
  if (raw.from !== undefined && raw.from !== "") {
    const parsed = parsePriceDate(raw.from);
    if (!parsed) return { ok: false, error: "INVALID_DATE" };
    if (!options.allowPast && parsed.getTime() < now.getTime() - PRICE_PAST_SLACK_MS) return { ok: false, error: "PRICE_IN_PAST" };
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
