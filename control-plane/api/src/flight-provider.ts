import type pg from "pg";
import { structuredLog } from "./redaction.js";

/**
 * The shared flight status service's provider (docs/specs/sprint-9/x-flight-status-service.md). The control plane holds the one
 * key; a trip site never sees it. This module is the ONLY place that knows the provider (AeroDataBox): it turns the provider's
 * answer for one flight number and day into the closed instance shape the trip site reads, caches it, and counts the calls
 * against a monthly budget before each one is made.
 *
 * The provider's own text is data: every value is checked and shortened here, and the site checks it again.
 */

export const DEFAULT_MONTHLY_CALLS = 180; // the free plan is 400 units and a flight-status call costs 2: 200 calls, with a margin
/** One trip may use this many of the month's calls (a quarter of the default): one trip cannot spend the fleet's month. */
export const DEFAULT_TRIP_CALLS = 45;
/** After the provider refuses the key, no call is made for this long, and the refused call is not charged. */
export const KEY_REFUSED_PAUSE_MS = 30 * 60_000;
export const CACHE_MS = 10 * 60_000;
const TIMEOUT_MS = 8_000;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_FLIGHTS = 10;

export interface FeedFlight {
  status: string | null;
  cancelled: boolean;
  diverted: boolean;
  scheduled_out: string | null;
  estimated_out: string | null;
  scheduled_in: string | null;
  estimated_in: string | null;
  origin: { code_iata: string | null; timezone: string | null };
  destination: { code_iata: string | null; timezone: string | null };
  gate_origin: string | null;
  terminal_origin: string | null;
  gate_destination: string | null;
  terminal_destination: string | null;
  baggage_claim: string | null;
}

/** What one look at a flight came to: the candidate instances (maybe none), or a short code saying why not. */
export type LookupResult = { ok: true; flights: FeedFlight[] } | { ok: false; code: string };

const str = (value: unknown, max: number): string | null => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null);
const iso = (value: unknown): string | null => {
  const text = typeof value === "string" ? value : null;
  if (!text) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};
const utc = (moment: unknown): string | null => (moment && typeof moment === "object" ? iso((moment as { utc?: unknown }).utc) : null);

/** One AeroDataBox FlightContract as the closed feed instance. Pure. `Canceled` (one L) is a cancellation; `CanceledUncertain` is a guess, not one. */
export function fromAeroDataBox(raw: unknown): FeedFlight {
  const f = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const side = (key: string) => (f[key] && typeof f[key] === "object" ? f[key] : {}) as Record<string, unknown>;
  const dep = side("departure");
  const arr = side("arrival");
  const airport = (m: Record<string, unknown>) => {
    const a = (m.airport && typeof m.airport === "object" ? m.airport : {}) as Record<string, unknown>;
    return { code_iata: str(a.iata, 4), timezone: str(a.timeZone, 64) };
  };
  // `CanceledUncertain` is a guess: it must not read as a cancellation anywhere (the web matches the word), so it is not passed on.
  const rawStatus = str(f.status, 40);
  const status = rawStatus === "CanceledUncertain" ? "Unknown" : rawStatus;
  return {
    status,
    cancelled: status === "Canceled",
    diverted: status === "Diverted",
    scheduled_out: utc(dep.scheduledTime),
    estimated_out: utc(dep.revisedTime) ?? utc(dep.predictedTime),
    scheduled_in: utc(arr.scheduledTime),
    estimated_in: utc(arr.revisedTime) ?? utc(arr.predictedTime),
    origin: airport(dep),
    destination: airport(arr),
    gate_origin: str(dep.gate, 12),
    terminal_origin: str(dep.terminal, 12),
    gate_destination: str(arr.gate, 12),
    terminal_destination: str(arr.terminal, 12),
    baggage_claim: str(arr.baggageBelt, 12),
  };
}

export interface FlightProviderDeps {
  db: pg.Pool;
  apiKey: string;
  baseUrl?: string;
  /** The header the key travels in: `X-Api-Key` for the provider's own API, another name for a marketplace plan. */
  authHeader?: string;
  monthlyCalls?: number;
  /** One trip's share of the month. */
  tripCalls?: number;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  log?: (line: string) => void;
}

export interface FlightProvider {
  lookup(identifier: string, dateFrom: string, tripId?: string): Promise<LookupResult>;
}

const monthOf = (now: Date) => now.toISOString().slice(0, 7);

/** Remembers how the provider last answered, for the owner dashboard (times and a short code only). Never throws. */
async function noteStatus(db: pg.Pool, now: Date, kind: "success" | "refused" | "failure", code: string | null): Promise<void> {
  const at = now.toISOString();
  // A success clears the last failure (time and code together); a refusal or a failure sets both, so a time never sits beside another's code.
  try {
    if (kind === "success") {
      await db.query(
        `INSERT INTO control_plane.flight_provider_status (id, last_success_at, updated_at) VALUES (1, $1::timestamptz, $1::timestamptz)
         ON CONFLICT (id) DO UPDATE SET last_success_at = EXCLUDED.last_success_at, last_failure_at = NULL, last_failure_code = NULL, updated_at = EXCLUDED.updated_at`,
        [at],
      );
      return;
    }
    await db.query(
      `INSERT INTO control_plane.flight_provider_status (id, last_key_refused_at, last_failure_at, last_failure_code, updated_at)
       VALUES (1, CASE WHEN $2 THEN $1::timestamptz END, $1::timestamptz, $3, $1::timestamptz)
       ON CONFLICT (id) DO UPDATE SET
         last_key_refused_at = CASE WHEN $2 THEN EXCLUDED.last_key_refused_at ELSE control_plane.flight_provider_status.last_key_refused_at END,
         last_failure_at = EXCLUDED.last_failure_at, last_failure_code = EXCLUDED.last_failure_code, updated_at = EXCLUDED.updated_at`,
      [at, kind === "refused", code],
    );
  } catch { /* the dashboard is a view; losing a row never fails a lookup */ }
}

export interface BudgetState { spent: number; cap: number; trip: number; tripCap: number }

/** Counts one call for `tripId` against this month's budget, atomically; false when the month or the trip's share is spent. */
export async function takeBudget(db: pg.Pool, now: Date, cap: number, tripId = "trip_unknown", tripCap = cap): Promise<boolean> {
  const result = await db.query(
    `INSERT INTO control_plane.flight_provider_usage (month, trip_id, calls, updated_at)
       SELECT $1, $2, 1, $3::timestamptz
        WHERE (SELECT COALESCE(SUM(calls), 0) FROM control_plane.flight_provider_usage WHERE month = $1) < $4
     ON CONFLICT (month, trip_id) DO UPDATE SET calls = control_plane.flight_provider_usage.calls + 1, updated_at = EXCLUDED.updated_at
       WHERE control_plane.flight_provider_usage.calls < $5
         AND (SELECT COALESCE(SUM(calls), 0) FROM control_plane.flight_provider_usage WHERE month = $1) < $4
     RETURNING calls`,
    [monthOf(now), tripId, now.toISOString(), cap, tripCap],
  );
  return (result.rowCount ?? 0) === 1;
}

/** Gives back a call that never counted (the provider refused the key, or was not reached). */
export async function refundBudget(db: pg.Pool, now: Date, tripId: string): Promise<void> {
  await db.query("UPDATE control_plane.flight_provider_usage SET calls = GREATEST(calls - 1, 0) WHERE month = $1 AND trip_id = $2", [monthOf(now), tripId]);
}

export async function budgetState(db: pg.Pool, now: Date, cap: number, tripCap: number, tripId = "trip_unknown"): Promise<BudgetState> {
  const r = await db.query<{ spent: string; trip: string }>(
    "SELECT COALESCE(SUM(calls), 0) AS spent, COALESCE(SUM(calls) FILTER (WHERE trip_id = $2), 0) AS trip FROM control_plane.flight_provider_usage WHERE month = $1",
    [monthOf(now), tripId],
  );
  return { spent: Number(r.rows[0]?.spent ?? 0), cap, trip: Number(r.rows[0]?.trip ?? 0), tripCap };
}

export function createFlightProvider(deps: FlightProviderDeps): FlightProvider {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => new Date());
  const cap = deps.monthlyCalls ?? DEFAULT_MONTHLY_CALLS;
  const tripCap = deps.tripCalls ?? DEFAULT_TRIP_CALLS;
  const log = deps.log ?? (() => {});
  let pausedUntil = 0;
  let warned = ""; // the month and level last said aloud: one line per level per month, not one per call
  const base = (deps.baseUrl || "https://api.aerodatabox.com").replace(/\/$/, "");
  const header = /^[A-Za-z0-9-]{1,40}$/.test(deps.authHeader ?? "") ? (deps.authHeader as string) : "X-Api-Key";
  // RapidAPI wants the API's host named in a header beside the key; it is sent only when the base URL is a RapidAPI host.
  const rapidApiHost = ((): Record<string, string> => {
    try { const h = new URL(base).hostname; return /(^|\.)rapidapi\.com$/i.test(h) ? { "x-rapidapi-host": h } : {}; } catch { return {}; }
  })();
  // One look per flight and day at a time, and the answer kept for a few minutes: two trips on one flight, or a site that asks
  // twice, cost one call. A failure is kept too, so a provider that is down is not asked again by every trip.
  const cache = new Map<string, { at: number; result: LookupResult }>();
  const inflight = new Map<string, Promise<LookupResult>>();

  async function call(identifier: string, dateFrom: string, tripId: string): Promise<LookupResult> {
    if (!/^[A-Z0-9]{2,3}\d{1,4}$/.test(identifier) || !/^\d{4}-\d{2}-\d{2}$/.test(dateFrom)) return { ok: false, code: "INVALID_FLIGHT" };
    if (now().getTime() < pausedUntil) return { ok: false, code: "PROVIDER_KEY_REFUSED" };
    if (!(await takeBudget(deps.db, now(), cap, tripId, tripCap))) {
      const state = await budgetState(deps.db, now(), cap, tripCap, tripId);
      const level = `${now().toISOString().slice(0, 7)}:${state.spent >= cap ? "month" : "trip"}`;
      if (warned !== level) { warned = level; log(structuredLog("error", "flight_provider.budget_spent", { trip_id: tripId, spent: state.spent, cap, trip_calls: state.trip, trip_cap: tripCap, effect: state.spent >= cap ? "no trip gets flight updates until the month turns" : "this trip gets no flight updates until the month turns" })); }
      return { ok: false, code: "BUDGET_SPENT" };
    }
    let response: Response;
    try {
      response = await fetchImpl(`${base}/flights/Number/${encodeURIComponent(identifier)}/${dateFrom}`, {
        headers: { [header]: deps.apiKey, accept: "application/json", ...rapidApiHost },
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      await refundBudget(deps.db, now(), tripId).catch(() => {});
      await noteStatus(deps.db, now(), "failure", "PROVIDER_UNREACHABLE");
      return { ok: false, code: "PROVIDER_UNREACHABLE" };
    }
    if (response.status === 401 || response.status === 403) {
      // A wrong key or header: nothing was served, so nothing is charged, and the provider is left alone for a while.
      await refundBudget(deps.db, now(), tripId).catch(() => {});
      pausedUntil = now().getTime() + KEY_REFUSED_PAUSE_MS;
      await noteStatus(deps.db, now(), "refused", `PROVIDER_HTTP_${response.status}`);
      log(structuredLog("error", "flight_provider.key_refused", { safe_error_code: `PROVIDER_HTTP_${response.status}`, effect: "no flight lookups for 30 minutes; check AERODATABOX_API_KEY and AERODATABOX_AUTH_HEADER" }));
      return { ok: false, code: "PROVIDER_KEY_REFUSED" };
    }
    if (response.status === 204) { await noteStatus(deps.db, now(), "success", null); return { ok: true, flights: [] }; }
    if (!response.ok) { const code = `PROVIDER_HTTP_${response.status}`; await noteStatus(deps.db, now(), "failure", code); return { ok: false, code }; }
    let body: unknown;
    try {
      const text = await response.text();
      if (text.length > MAX_BODY_BYTES) { await noteStatus(deps.db, now(), "failure", "PROVIDER_BODY_INVALID"); return { ok: false, code: "PROVIDER_BODY_INVALID" }; }
      body = JSON.parse(text);
    } catch {
      await noteStatus(deps.db, now(), "failure", "PROVIDER_BODY_INVALID");
      return { ok: false, code: "PROVIDER_BODY_INVALID" };
    }
    if (!Array.isArray(body)) { await noteStatus(deps.db, now(), "failure", "PROVIDER_BODY_INVALID"); return { ok: false, code: "PROVIDER_BODY_INVALID" }; }
    await noteStatus(deps.db, now(), "success", null);
    return { ok: true, flights: body.slice(0, MAX_FLIGHTS).map(fromAeroDataBox) };
  }

  return {
    async lookup(identifier, dateFrom, tripId = "trip_unknown") {
      const key = `${identifier}|${dateFrom}`;
      const hit = cache.get(key);
      if (hit && now().getTime() - hit.at < CACHE_MS) return hit.result;
      const running = inflight.get(key);
      if (running) return running;
      const p = call(identifier, dateFrom, tripId).catch((): LookupResult => ({ ok: false, code: "PROVIDER_ERROR" })).then((result) => {
        cache.set(key, { at: now().getTime(), result });
        if (cache.size > 500) for (const k of cache.keys()) { cache.delete(k); if (cache.size <= 250) break; }
        return result;
      }).finally(() => inflight.delete(key));
      inflight.set(key, p);
      return p;
    },
  };
}
