/**
 * Owner dashboard F6, provider status (docs/specs/sprint-10/x-owner-f6-provider-status-alerts.md, sections 3 to 5.1, 5.2):
 * `GET /v1/owner/models/status` and `POST /v1/owner/models/status/check`, and the daily check that fills the same table.
 *
 * WHO MAY DO WHAT (F6-3)
 *   read     the status                          a session or any owner key
 *   session  "Check keys now"                    a PERSON at the page only: it unseals every saved credential
 *
 * A CHECK READS A STATUS CODE AND NOTHING ELSE. It is `verifyCredential` (owner-models.ts): the credential goes to the provider in a
 * header, the status code comes back as one of four words. A provider's response body is never stored, logged or returned. The one
 * exception is OpenRouter's key-info answer, whose single numeric field `limit_remaining` is read and kept (see `readOpenRouterCredit`); no
 * other field of it is kept and the body is never logged.
 *
 * A FAILURE COMES FROM THE LEDGER (F6-1). Nothing is recorded on the call path: the usage ledger already has one row per call with its
 * outcome, and the status reads it at request time. The ledger names the RUNNER that served a call (`claude`, `codex`, `openrouter`,
 * `hermes`), the page names the CREDENTIAL (`anthropic`, `claude_cli`, `openrouter`, `codex_cli`); `LEDGER_PROVIDER_ALIAS` is the one
 * place the two meet. A ledger provider that is neither is listed under its own name with ledger facts only (spec 4.4).
 */
import type { FastifyReply } from "fastify";
import type pg from "pg";
import { MODEL_PROVIDERS, readRuntimeReport, type ModelCredentialStore, type ModelProviderId, type WritableProviderId } from "./model-credentials.js";
import { verifyCredential, type OwnerModelsContext, type VerifyOutcome, type Who } from "./owner-models.js";
import { structuredLog } from "./redaction.js";
import { REPORTABLE_SERVICES } from "./usage-ledger.js";

const DAY_MS = 86_400_000;
/** The credit lookup's own limits: the same timeout and the same refusal to follow a redirect as `verifyCredential`. */
const CREDIT_TIMEOUT_MS = 8_000;
const CREDIT_MAX_BODY_CHARS = 65_536;
/** At most one "Check keys now" run per this long (spec 5.2). */
export const CHECK_NOW_INTERVAL_MS = 30_000;
/** How far back "the latest call that was not ok" is looked for. */
const LAST_FAILURE_LOOKBACK_DAYS = 30;

/** The ledger's runner kind to the credential the page shows it under. Everything else is shown under its own name. */
export const LEDGER_PROVIDER_ALIAS: Readonly<Record<string, ModelProviderId>> = {
  claude: "anthropic",
  anthropic: "anthropic",
  openrouter: "openrouter",
  claude_cli: "claude_cli",
  codex: "codex_cli",
  codex_cli: "codex_cli",
};

export const utcDayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
export const utcDayStart = (ms: number): number => Date.parse(`${utcDayOf(ms)}T00:00:00.000Z`);

// ── Credit left (decision F6-4) ──────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Only OpenRouter documents an endpoint that a normal key may call about itself: `GET https://openrouter.ai/api/v1/key`, whose answer is
 * `{ "data": { "limit_remaining": <number or null>, ... } }` (https://openrouter.ai/docs/api-reference/limits, read 2026-12-26).
 * `limit_remaining` is what is left of the KEY's own spending limit in its reset window, null for an unlimited key: it is not the account's
 * balance. Anything else (no limit, an unreadable answer, a negative or absurd number) is null. Only that one number is read.
 */
export async function readOpenRouterCredit(value: string, fetchImpl: typeof fetch = fetch): Promise<number | null> {
  try {
    const response = await fetchImpl("https://openrouter.ai/api/v1/key", {
      method: "GET", headers: { authorization: `Bearer ${value}` }, redirect: "error", signal: AbortSignal.timeout(CREDIT_TIMEOUT_MS),
    });
    if (response.status < 200 || response.status >= 300) { try { await response.body?.cancel(); } catch { /* nothing to release */ } return null; }
    const text = await response.text();
    if (text.length > CREDIT_MAX_BODY_CHARS) return null;
    const left = (JSON.parse(text) as { data?: { limit_remaining?: unknown } } | null)?.data?.limit_remaining;
    return typeof left === "number" && Number.isFinite(left) && left >= 0 && left <= 1_000_000_000 ? left : null;
  } catch {
    return null;
  }
}

// ── The check ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface CheckDeps {
  db: Pick<pg.Pool, "query">;
  credentials: ModelCredentialStore;
  fetch?: typeof fetch | undefined;
  now: () => number;
  log?: ((line: string) => void) | undefined;
}

/**
 * Asks each of `only` (default: every saved credential) whether its provider takes it, and stores the answer. Returns how many it checked.
 * A credential that cannot be opened is not checked (the store has already said so, by provider and code). Never logs or returns a value.
 */
export async function runProviderChecks(deps: CheckDeps, by: "daily" | "owner", only?: readonly string[]): Promise<number> {
  const stored = await deps.credentials.list();
  let checked = 0;
  for (const meta of stored) {
    if (only && !only.includes(meta.provider)) continue;
    const value = await deps.credentials.reveal(meta.provider as WritableProviderId);
    if (value === null) continue;
    const outcome = await verifyCredential(meta.provider, value, deps.fetch);
    const credit = outcome === "accepted" && meta.provider === "openrouter" ? await readOpenRouterCredit(value, deps.fetch) : null;
    const at = new Date(deps.now());
    await deps.db.query(
      `INSERT INTO control_plane.model_provider_checks (provider, outcome, checked_at, asked_by, credit_remaining_usd, credit_checked_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (provider) DO UPDATE SET outcome = EXCLUDED.outcome, checked_at = EXCLUDED.checked_at, asked_by = EXCLUDED.asked_by,
         credit_remaining_usd = EXCLUDED.credit_remaining_usd, credit_checked_at = EXCLUDED.credit_checked_at`,
      [meta.provider, outcome, at, by, credit, credit === null ? null : at],
    );
    checked++;
  }
  return checked;
}

/** The daily pass: only the saved credentials with no check yet on this UTC day (by the daily job or by hand). A restart repeats nothing. */
export async function runDailyChecks(deps: CheckDeps): Promise<number> {
  const day = utcDayStart(deps.now());
  const done = await deps.db.query<{ provider: string }>(
    "SELECT provider FROM control_plane.model_provider_checks WHERE checked_at >= $1", [new Date(day)],
  );
  const doneToday = new Set(done.rows.map((row) => row.provider));
  const due = (await deps.credentials.list()).map((meta) => meta.provider).filter((provider) => !doneToday.has(provider));
  return due.length === 0 ? 0 : runProviderChecks(deps, "daily", due);
}

export interface ProviderCheckLoopDeps extends CheckDeps { env: NodeJS.ProcessEnv; intervalMs?: number }

/** Starts the daily check, or says nothing and starts nothing: `OWNER_PROVIDER_CHECKS_ENABLED` must be exactly "1" (spec 3). Returns the timer. */
export function startProviderCheckLoop(deps: ProviderCheckLoopDeps): NodeJS.Timeout | null {
  if (deps.env.OWNER_PROVIDER_CHECKS_ENABLED !== "1") return null;
  const log = deps.log ?? (() => {});
  let running = false;
  const tick = (): void => {
    if (running) return;
    running = true;
    runDailyChecks(deps)
      .then((count) => { if (count > 0) log(structuredLog("info", "owner_provider_checks.ran", { count })); })
      .catch((error) => {
        log(structuredLog("error", "owner_provider_checks.failed", { safe_error_code: typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : error instanceof Error ? error.name : "UNKNOWN" }));
      })
      .finally(() => { running = false; });
  };
  tick();
  const timer = setInterval(tick, deps.intervalMs ?? 10 * 60_000);
  timer.unref();
  return timer;
}

// ── The status (5.1) ─────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface ProviderStatus {
  id: string; label: string; known: boolean;
  credential: { configured: boolean; source: "saved" | "environment" | "none" | "unknown" };
  check: { outcome: VerifyOutcome; checkedAt: string; by: "daily" | "owner" } | null;
  credit: { remainingUsd: number; checkedAt: string } | null;
  lastFailure: { outcome: string; at: string; service: string } | null;
  lastDay: { calls: number; failed: number; backupCalls: number; backupRate: number | null };
}

/** Pure: one ledger row's raw provider name, to the id it is shown under. */
export const shownProviderId = (ledgerProvider: string): string =>
  Object.hasOwn(LEDGER_PROVIDER_ALIAS, ledgerProvider) ? String(LEDGER_PROVIDER_ALIAS[ledgerProvider]) : String(ledgerProvider);
/** The ledger names that belong to a credential the page knows. A self-reported row (below) counts only under one of these. */
export const KNOWN_LEDGER_PROVIDERS: readonly string[] = Object.keys(LEDGER_PROVIDER_ALIAS);
/** A provider's label for a notice or a page: only a catalogue id has one. Anything else is null, and is never printed in a notice. */
export const catalogueLabel = (id: string): string | null => MODEL_PROVIDERS.find((spec) => spec.id === id)?.label ?? null;
/** At most this many ledger providers the catalogue does not know are listed (the busiest first). */
export const MAX_UNKNOWN_PROVIDERS = 10;

/** Pure: a rate to four places, null with no calls. */
export const backupRateOf = (backupCalls: number, calls: number): number | null => (calls > 0 ? Math.round((backupCalls / calls) * 10_000) / 10_000 : null);

export async function providerStatusBody(
  db: pg.Pool, credentials: ModelCredentialStore | undefined, checksEnabled: boolean, nowMs: number,
) {
  const since = new Date(nowMs - DAY_MS);
  const lookback = new Date(nowMs - LAST_FAILURE_LOOKBACK_DAYS * DAY_MS);
  const [stored, relay, checks, lastDay, failures] = await Promise.all([
    credentials ? credentials.list() : Promise.resolve([]),
    readRuntimeReport(db, "relay"),
    db.query<{ provider: string; outcome: VerifyOutcome; checked_at: Date; asked_by: "daily" | "owner"; credit_remaining_usd: string | null; credit_checked_at: Date | null }>(
      "SELECT provider, outcome, checked_at, asked_by, credit_remaining_usd::text, credit_checked_at FROM control_plane.model_provider_checks",
    ),
    db.query<{ provider: string; calls: string; failed: string; backup: string }>(
      `SELECT coalesce(provider, 'unknown') AS provider, coalesce(sum(calls), 0)::bigint AS calls,
              coalesce(sum(calls) FILTER (WHERE outcome <> 'ok'), 0)::bigint AS failed,
              coalesce(sum(calls) FILTER (WHERE used_fallback), 0)::bigint AS backup
         FROM control_plane.model_usage_events WHERE occurred_at >= $1 AND occurred_at <= $2
          AND (service <> ALL($3::text[]) OR provider = ANY($4::text[])) GROUP BY 1`,
      [since, new Date(nowMs), [...REPORTABLE_SERVICES], [...KNOWN_LEDGER_PROVIDERS]],
    ),
    db.query<{ provider: string; outcome: string; occurred_at: Date; service: string }>(
      `SELECT DISTINCT ON (provider) coalesce(provider, 'unknown') AS provider, outcome, occurred_at, service
         FROM control_plane.model_usage_events WHERE occurred_at >= $1 AND occurred_at <= $2 AND outcome <> 'ok'
          AND (service <> ALL($3::text[]) OR provider = ANY($4::text[]))
        ORDER BY provider, occurred_at DESC`,
      [lookback, new Date(nowMs), [...REPORTABLE_SERVICES], [...KNOWN_LEDGER_PROVIDERS]],
    ),
  ]);
  const storedById = new Map(stored.map((row) => [row.provider as string, row]));
  const checkById = new Map(checks.rows.map((row) => [row.provider, row]));
  const days = new Map<string, { calls: number; failed: number; backup: number }>();
  for (const row of lastDay.rows) {
    const id = shownProviderId(row.provider);
    const into = days.get(id) ?? { calls: 0, failed: 0, backup: 0 };
    into.calls += Number(row.calls); into.failed += Number(row.failed); into.backup += Number(row.backup);
    days.set(id, into);
  }
  const failureById = new Map<string, ProviderStatus["lastFailure"] & { atMs: number }>();
  for (const row of failures.rows) {
    const id = shownProviderId(row.provider);
    const seen = failureById.get(id);
    if (!seen || row.occurred_at.getTime() > seen.atMs) failureById.set(id, { outcome: row.outcome, at: row.occurred_at.toISOString(), service: row.service, atMs: row.occurred_at.getTime() });
  }
  const shape = (id: string, label: string, known: boolean, credential: ProviderStatus["credential"]): ProviderStatus => {
    const check = credential.source === "saved" ? checkById.get(id) : undefined;
    const day = days.get(id) ?? { calls: 0, failed: 0, backup: 0 };
    const failure = failureById.get(id);
    return {
      id, label, known, credential,
      check: check ? { outcome: check.outcome, checkedAt: check.checked_at.toISOString(), by: check.asked_by } : null,
      credit: check && check.credit_remaining_usd !== null && check.credit_checked_at
        ? { remainingUsd: Number(check.credit_remaining_usd), checkedAt: check.credit_checked_at.toISOString() } : null,
      lastFailure: failure ? { outcome: failure.outcome, at: failure.at, service: failure.service } : null,
      lastDay: { calls: day.calls, failed: day.failed, backupCalls: day.backup, backupRate: backupRateOf(day.backup, day.calls) },
    };
  };
  const providers: ProviderStatus[] = MODEL_PROVIDERS.map((spec) => {
    const seen = relay?.report.providers[spec.id];
    const credential: ProviderStatus["credential"] = storedById.has(spec.id)
      ? { configured: true, source: "saved" }
      : seen && typeof seen.available === "boolean"
        ? { configured: seen.available, source: seen.source === "saved" || seen.source === "environment" ? seen.source : "none" }
        : { configured: false, source: "unknown" };
    return shape(spec.id, spec.label, true, credential);
  });
  const known = new Set<string>(MODEL_PROVIDERS.map((spec) => spec.id));
  const unknown = [...days.keys(), ...failureById.keys()].filter((id, i, all) => !known.has(id) && all.indexOf(id) === i)
    .sort((a, b) => (days.get(b)?.calls ?? 0) - (days.get(a)?.calls ?? 0) || (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, MAX_UNKNOWN_PROVIDERS);
  for (const id of unknown) providers.push(shape(id, id, false, { configured: false, source: "unknown" }));
  return { checksEnabled, generatedAt: new Date(nowMs).toISOString(), providers };
}

// ── Routes ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface ProviderStatusContext extends OwnerModelsContext {
  checksEnabled: boolean;
  log: (line: string) => void;
}

export function registerProviderStatusRoutes(ctx: ProviderStatusContext): void {
  const { scope, db, deps, guard, audit, now, log } = ctx;
  const via = (who: Who) => ({ via: who.via, ...(who.keyId ? { keyRef: who.keyId } : {}) });
  /** One fixed body for any failure; the code (never the driver's text) goes to the log. */
  const unavailable = (reply: FastifyReply, error: unknown) => {
    log(structuredLog("error", "owner.provider_status_failed", { code: typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : "unknown" }));
    return reply.code(500).send({ error: "unavailable" });
  };
  let lastRun: number | null = null;

  scope.get("/v1/owner/models/status", async (request, reply) => {
    const who = await guard(request, reply, "read", false);
    if (!who) return reply;
    try { return await providerStatusBody(db, deps.credentials, ctx.checksEnabled, now()); } catch (error) { return unavailable(reply, error); }
  });

  scope.post("/v1/owner/models/status/check", async (request, reply) => {
    const who = await guard(request, reply, "session", true);
    if (!who) return reply;
    if (!deps.credentials) return reply.code(503).send({ error: "unavailable" });
    if (lastRun !== null && now() - lastRun < CHECK_NOW_INTERVAL_MS) return reply.code(429).send({ error: "too_soon" });
    lastRun = now();
    // The audit row is written whether or not the run finished: a credential may have been unsealed and sent before it failed.
    let checked = 0; let failed = false;
    try {
      checked = await runProviderChecks({ db, credentials: deps.credentials, fetch: deps.fetch, now, log }, "owner");
    } catch (error) {
      failed = true;
      await audit("owner.models.check", who.owner.id, "providers", { ...via(who), checked, failed }).catch(() => undefined);
      return unavailable(reply, error);
    }
    try {
      await audit("owner.models.check", who.owner.id, "providers", { ...via(who), checked, failed });
      return await providerStatusBody(db, deps.credentials, ctx.checksEnabled, now());
    } catch (error) { return unavailable(reply, error); }
  });
}
