import type pg from "pg";
import { structuredLog } from "./redaction.js";

/**
 * The shared flight status service's providers (docs/specs/sprint-9/x-flight-status-service.md, S-11). The control plane holds the keys; a trip
 * site never sees one. This module is the ONLY place that knows a provider: each adapter turns one provider's answer for a flight number and
 * day into the closed instance shape the trip site reads. Around them it keeps what is common: a cache shared by every trip, a call budget
 * PER PROVIDER (their quotas differ) and per trip, a pause after a refused key, the order providers are tried in, and the last answer each
 * gave (for the owner dashboard).
 *
 * THE KEY NEVER LEAVES `request()`. Aviationstack puts its key in the query string, so a URL is a secret: no URL is ever logged, stored,
 * returned or put in an error, and a request that fails is reduced to a closed code before anything leaves this module. A base URL that is
 * not https (a loopback address aside) is refused outright, so a key is never sent in clear text.
 *
 * The provider's own text is data: every value is checked and shortened here, and the site checks it again.
 */

export const DEFAULT_MONTHLY_CALLS = 180; // AeroDataBox's free plan: 400 units, 2 per flight-status call
export const DEFAULT_TRIP_CALLS = 45;
export const AVIATIONSTACK_DEFAULT_MONTHLY_CALLS = 90; // its free plan: 100 requests
export const AVIATIONSTACK_DEFAULT_TRIP_CALLS = 22;
/** After a provider refuses its key, it is left alone for this long, and the refused call is not charged. */
export const KEY_REFUSED_PAUSE_MS = 30 * 60_000;
export const CACHE_MS = 10 * 60_000;
const TIMEOUT_MS = 8_000;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_FLIGHTS = 10;

/** The body as text, read in pieces and abandoned past the cap (a hostile 400 MB answer is never held whole). Null when too big or unreadable. */
async function readCappedText(response: Response, maxBytes: number): Promise<string | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) { await reader.cancel().catch(() => {}); return null; }
      chunks.push(value);
    }
  } catch { return null; }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

export const PROVIDER_IDS = ["aerodatabox", "aviationstack"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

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

export const str = (value: unknown, max: number): string | null => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null);
export const isoTime = (value: unknown): string | null => {
  const text = typeof value === "string" ? value : null;
  if (!text) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};
const utc = (moment: unknown): string | null => (moment && typeof moment === "object" ? isoTime((moment as { utc?: unknown }).utc) : null);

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

/**
 * Does `text` carry our key, or a piece of it? A provider (or a proxy) that echoes a request may change its case, percent-encode it, space it out or
 * cut it to a field's length, so both sides are folded (percent-decoded where possible, lower-cased, everything but letters and digits dropped) and any
 * 6-character run of the key counts, as does the name of the query parameter that holds it. A run of 6 keeps a false match on an ordinary word rare
 * (a hex key: about 3 in 10,000 lookups at most), and a wrongly dropped answer only means the next provider is asked.
 */
export function echoesKey(text: string, key: string): boolean {
  const fold = (v: string) => {
    let decoded = v;
    try { decoded = decodeURIComponent(v); } catch { /* keep the raw text */ }
    return `${v}\n${decoded}`.toLowerCase().replace(/[^a-z0-9\n]/g, "");
  };
  const haystack = fold(text);
  if (/accesskey|apikey/.test(haystack)) return true;
  const needle = fold(key).replace(/\n/g, "");
  if (needle.length === 0) return false;
  const run = Math.min(6, needle.length);
  if (needle.length < 4) return false;
  for (let i = 0; i + run <= needle.length; i++) if (haystack.includes(needle.slice(i, i + run))) return true;
  return false;
}

/** One provider: how to ask, and how to read the answer. `request` is the only place the key is used. */
export interface ProviderAdapter {
  id: ProviderId;
  label: string;
  defaultBaseUrl: string;
  /** The request for one flight and day. The returned URL may hold the key (a query parameter): never log or return it. */
  request(identifier: string, dateFrom: string, key: string, base: string, options: { authHeader?: string }): { url: string; headers: Record<string, string> };
  /** The flights in a 2xx answer for this flight number, or null when it is not a flight list. */
  parse(body: unknown, identifier: string): FeedFlight[] | null;
  /** A provider that can only answer for about now (a real-time feed) says so: a lookup for another day skips it, uncharged. */
  canServe?(dateFrom: string, now: Date): boolean;
}

export const aeroDataBoxAdapter: ProviderAdapter = {
  id: "aerodatabox",
  label: "AeroDataBox",
  defaultBaseUrl: "https://api.aerodatabox.com",
  request(identifier, dateFrom, key, base, options) {
    const header = /^[A-Za-z0-9-]{1,40}$/.test(options.authHeader ?? "") ? (options.authHeader as string) : "X-Api-Key";
    // RapidAPI wants the API's host named in a header beside the key; it is sent only when the base URL is a RapidAPI host.
    let rapid: Record<string, string> = {};
    try { const h = new URL(base).hostname; if (/(^|\.)rapidapi\.com$/i.test(h)) rapid = { "x-rapidapi-host": h }; } catch { /* no extra header */ }
    return { url: `${base}/flights/Number/${encodeURIComponent(identifier)}/${dateFrom}`, headers: { [header]: key, accept: "application/json", ...rapid } };
  },
  parse(body) { return Array.isArray(body) ? body.slice(0, MAX_FLIGHTS).map(fromAeroDataBox) : null; },
};

/**
 * The wall-clock time `wall` ("YYYY-MM-DDTHH:mm[:ss]", no offset) in the IANA zone `timeZone`, as a UTC instant. Null when the zone or the time is not valid:
 * never a guess. Two passes settle the offset across a daylight-saving change.
 */
export function zonedToUtc(wall: string, timeZone: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(wall);
  if (!m || !/^[A-Za-z0-9_+/-]{1,64}$/.test(timeZone)) return null;
  const [y, mo, d, h, mi, se] = [+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!, +(m[6] ?? 0)];
  // A real calendar time only: no month 13, no 30 February, no 25:00, no year 0-99 (which Date.UTC would move to 19xx).
  if (y < 1900 || mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59 || se > 59) return null;
  const asUtc = Date.UTC(y, mo - 1, d, h, mi, se);
  const check = new Date(asUtc);
  if (!Number.isFinite(asUtc) || check.getUTCDate() !== d || check.getUTCMonth() !== mo - 1) return null;
  try {
    const fmt = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const wallAt = (ms: number): number => {
      const parts = Object.fromEntries(fmt.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
      return Date.UTC(+parts.year!, +parts.month! - 1, +parts.day!, +parts.hour!, +parts.minute!, +parts.second!);
    };
    // The zone's offsets a day either side bracket any daylight-saving change; an instant is right only if the zone's own clock then reads exactly `wall`.
    // Never present: the wall clock fell in a spring-forward gap (null, never a guess). Present twice: the autumn repeat, and the EARLIER instant is taken, always.
    const offsets = new Set([wallAt(asUtc - 86_400_000) - (asUtc - 86_400_000), wallAt(asUtc + 86_400_000) - (asUtc + 86_400_000), wallAt(asUtc) - asUtc]);
    const matches = [...offsets].map((o) => asUtc - o).filter((utc) => wallAt(utc) === asUtc).sort((a, b) => a - b);
    return matches.length ? new Date(matches[0]!).toISOString() : null;
  } catch { return null; }
}

/**
 * Aviationstack through APILayer's gateway (https://api.apilayer.net/aviationstack/v1, the key in the `access_key` query parameter). Its free plan is
 * REAL-TIME only (a day parameter is paid): it answers about flights on the air or about to be, so it serves a lookup for today (UTC) and its neighbours
 * and is skipped for any other day. A REAL answer's quirk, seen against AeroDataBox for the same flight: the times carry "+00:00" but are the airport's LOCAL
 * wall clock (LY1 TLV departs "00:45+00:00" = 00:45 in Asia/Jerusalem), so the offset is ignored and the time is read in the airport's own `timezone`;
 * a time with no valid zone is dropped, never guessed. A codeshare is listed under its own number: only the flight asked for is kept.
 */
export function fromAviationstack(raw: unknown): FeedFlight {
  const f = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const side = (key: string) => (f[key] && typeof f[key] === "object" ? f[key] : {}) as Record<string, unknown>;
  const dep = side("departure");
  const arr = side("arrival");
  const at = (m: Record<string, unknown>, field: string): string | null => {
    const zone = str(m.timezone, 64);
    const wall = typeof m[field] === "string" ? (m[field] as string) : null;
    return zone && wall ? zonedToUtc(wall, zone) : null;
  };
  const place = (m: Record<string, unknown>) => ({ code_iata: str(m.iata, 4), timezone: str(m.timezone, 64) });
  const status = str(f.flight_status, 40);
  return {
    status,
    cancelled: status === "cancelled",
    diverted: status === "diverted",
    scheduled_out: at(dep, "scheduled"),
    estimated_out: at(dep, "estimated"),
    scheduled_in: at(arr, "scheduled"),
    estimated_in: at(arr, "estimated"),
    origin: place(dep),
    destination: place(arr),
    gate_origin: str(dep.gate, 12),
    terminal_origin: str(dep.terminal, 12),
    gate_destination: str(arr.gate, 12),
    terminal_destination: str(arr.terminal, 12),
    baggage_claim: str(arr.baggage, 12),
  };
}

export const aviationstackAdapter: ProviderAdapter = {
  id: "aviationstack",
  label: "Aviationstack",
  defaultBaseUrl: "https://api.apilayer.net/aviationstack/v1",
  request(identifier, _dateFrom, key, base) {
    // The key is in the address: this URL is a secret and is never logged, stored or returned (the caller reduces any failure to a code).
    const url = `${base}/flights?access_key=${encodeURIComponent(key)}&flight_iata=${encodeURIComponent(identifier)}&limit=${MAX_FLIGHTS}`;
    return { url, headers: { accept: "application/json" } };
  },
  parse(body, identifier) {
    const data = body && typeof body === "object" ? (body as { data?: unknown }).data : null;
    if (!Array.isArray(data)) return null;
    const wanted = identifier.toUpperCase();
    return data
      .filter((d) => { const fl = d && typeof d === "object" ? (d as { flight?: { iata?: unknown } }).flight : null; return typeof fl?.iata === "string" && fl.iata.toUpperCase() === wanted; })
      .slice(0, MAX_FLIGHTS).map(fromAviationstack);
  },
  canServe(dateFrom, now) {
    const day = Date.parse(`${dateFrom}T00:00:00Z`);
    const today = Date.parse(`${now.toISOString().slice(0, 10)}T00:00:00Z`);
    return Number.isFinite(day) && Math.abs(day - today) <= 86_400_000;
  },
};

/** The adapters that exist: a provider with no adapter is never started. */
export const ADAPTERS: Partial<Record<ProviderId, ProviderAdapter>> = { aerodatabox: aeroDataBoxAdapter, aviationstack: aviationstackAdapter };

export interface ProviderConfig {
  adapter: ProviderAdapter;
  apiKey: string;
  baseUrl?: string;
  /** The header the key travels in, for a provider that takes it in a header. */
  authHeader?: string;
  monthlyCalls: number;
  /** One trip's share of this provider's month. */
  tripCalls: number;
}

export interface FlightProviderDeps {
  db: pg.Pool;
  /** In the order they are tried: the first is the primary, the rest are fallbacks used only when one before them failed. */
  providers: ProviderConfig[];
  fetchImpl?: typeof fetch;
  now?: () => Date;
  log?: (line: string) => void;
}

export interface FlightProvider {
  lookup(identifier: string, dateFrom: string, tripId?: string): Promise<LookupResult>;
}

const monthOf = (now: Date) => now.toISOString().slice(0, 7);

/** https always; plain http only to a loopback address (a test stand-in). Anything else would send a key in clear text. */
export function secureBaseUrl(base: string): boolean {
  try {
    const u = new URL(base);
    if (u.protocol === "https:") return true;
    return u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  } catch { return false; }
}

/** Remembers how a provider last answered, for the owner dashboard (times and a closed code only). Never throws. */
async function noteStatus(db: pg.Pool, now: Date, provider: ProviderId, kind: "success" | "refused" | "failure", code: string | null): Promise<void> {
  const at = now.toISOString();
  // A success clears the last failure (time and code together); a refusal or a failure sets both, so a time never sits beside another's code.
  try {
    if (kind === "success") {
      await db.query(
        `INSERT INTO control_plane.flight_provider_state (provider, last_success_at, updated_at) VALUES ($2, $1::timestamptz, $1::timestamptz)
         ON CONFLICT (provider) DO UPDATE SET last_success_at = EXCLUDED.last_success_at, last_failure_at = NULL, last_failure_code = NULL, updated_at = EXCLUDED.updated_at`,
        [at, provider],
      );
      return;
    }
    await db.query(
      `INSERT INTO control_plane.flight_provider_state (provider, last_key_refused_at, last_failure_at, last_failure_code, updated_at)
       VALUES ($4, CASE WHEN $2 THEN $1::timestamptz END, $1::timestamptz, $3, $1::timestamptz)
       ON CONFLICT (provider) DO UPDATE SET
         last_key_refused_at = CASE WHEN $2 THEN EXCLUDED.last_key_refused_at ELSE control_plane.flight_provider_state.last_key_refused_at END,
         last_failure_at = EXCLUDED.last_failure_at, last_failure_code = EXCLUDED.last_failure_code, updated_at = EXCLUDED.updated_at`,
      [at, kind === "refused", code, provider],
    );
  } catch { /* the dashboard is a view; losing a row never fails a lookup */ }
}

export interface BudgetState { spent: number; cap: number; trip: number; tripCap: number }

/** Counts one call for `tripId` against THIS provider's month, atomically; false when the month or the trip's share is spent. */
export async function takeBudget(db: pg.Pool, now: Date, provider: ProviderId, cap: number, tripId = "trip_unknown", tripCap = cap): Promise<boolean> {
  const result = await db.query(
    `INSERT INTO control_plane.flight_provider_calls (month, provider, trip_id, calls, updated_at)
       SELECT $1, $6, $2, 1, $3::timestamptz
        WHERE (SELECT COALESCE(SUM(calls), 0) FROM control_plane.flight_provider_calls WHERE month = $1 AND provider = $6) < $4
     ON CONFLICT (month, provider, trip_id) DO UPDATE SET calls = control_plane.flight_provider_calls.calls + 1, updated_at = EXCLUDED.updated_at
       WHERE control_plane.flight_provider_calls.calls < $5
         AND (SELECT COALESCE(SUM(calls), 0) FROM control_plane.flight_provider_calls WHERE month = $1 AND provider = $6) < $4
     RETURNING calls`,
    [monthOf(now), tripId, now.toISOString(), cap, tripCap, provider],
  );
  return (result.rowCount ?? 0) === 1;
}

/** Gives back a call that never counted (the provider refused the key, or was not reached). */
export async function refundBudget(db: pg.Pool, now: Date, provider: ProviderId, tripId: string): Promise<void> {
  await db.query("UPDATE control_plane.flight_provider_calls SET calls = GREATEST(calls - 1, 0) WHERE month = $1 AND provider = $2 AND trip_id = $3", [monthOf(now), provider, tripId]);
}

export async function budgetState(db: pg.Pool, now: Date, provider: ProviderId, cap: number, tripCap: number, tripId = "trip_unknown"): Promise<BudgetState> {
  const r = await db.query<{ spent: string; trip: string }>(
    "SELECT COALESCE(SUM(calls), 0) AS spent, COALESCE(SUM(calls) FILTER (WHERE trip_id = $3), 0) AS trip FROM control_plane.flight_provider_calls WHERE month = $1 AND provider = $2",
    [monthOf(now), provider, tripId],
  );
  return { spent: Number(r.rows[0]?.spent ?? 0), cap, trip: Number(r.rows[0]?.trip ?? 0), tripCap };
}

/** Codes after which the NEXT provider is tried: the first one could not answer. An answer, even an empty one, is final. */
const FALL_BACK = (code: string) => code === "BUDGET_SPENT" || code === "BUDGET_UNAVAILABLE" || code === "PROVIDER_KEY_REFUSED" || code === "PROVIDER_UNREACHABLE" || code === "PROVIDER_BODY_INVALID" || code.startsWith("PROVIDER_HTTP_");

export function createFlightProvider(deps: FlightProviderDeps): FlightProvider {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? (() => {});
  const pausedUntil = new Map<ProviderId, number>();
  const warned = new Map<ProviderId, string>(); // the month and level last said aloud: one line per level per month, not one per call
  const configs = deps.providers.filter((p) => {
    const base = (p.baseUrl || p.adapter.defaultBaseUrl).replace(/\/$/, "");
    if (secureBaseUrl(base)) return true;
    log(structuredLog("error", "flight_provider.insecure_base_url", { provider: p.adapter.id, effect: "this provider is not used: its base URL is not https, and a key would travel in clear text" }));
    return false;
  });
  // One look per flight and day at a time, and the answer kept for a few minutes: two trips on one flight, or a site that asks
  // twice, cost one call. A failure is kept too, so a provider that is down is not asked again by every trip.
  const cache = new Map<string, { at: number; result: LookupResult }>();
  const inflight = new Map<string, Promise<LookupResult>>();

  async function callOne(p: ProviderConfig, identifier: string, dateFrom: string, tripId: string): Promise<LookupResult> {
    const id = p.adapter.id;
    if (now().getTime() < (pausedUntil.get(id) ?? 0)) return { ok: false, code: "PROVIDER_KEY_REFUSED" };
    const takenAt = now(); // a refund goes to the month the call was counted in, even when the answer comes after midnight
    let taken = false;
    try { taken = await takeBudget(deps.db, takenAt, id, p.monthlyCalls, tripId, p.tripCalls); } catch {
      // The count could not be read or written: no call is made, and the next provider is tried. Only a code is kept (the driver's message names a table and a value).
      log(structuredLog("error", "flight_provider.budget_unavailable", { provider: id, safe_error_code: "BUDGET_UNAVAILABLE" }));
      return { ok: false, code: "BUDGET_UNAVAILABLE" };
    }
    if (!taken) {
      const state = await budgetState(deps.db, now(), id, p.monthlyCalls, p.tripCalls, tripId);
      const level = `${now().toISOString().slice(0, 7)}:${state.spent >= p.monthlyCalls ? "month" : "trip"}`;
      if (warned.get(id) !== level) {
        warned.set(id, level);
        log(structuredLog("error", "flight_provider.budget_spent", { provider: id, trip_id: tripId, spent: state.spent, cap: p.monthlyCalls, trip_calls: state.trip, trip_cap: p.tripCalls, effect: state.spent >= p.monthlyCalls ? `no lookup through ${id} until the month turns` : `this trip gets no lookup through ${id} until the month turns` }));
      }
      return { ok: false, code: "BUDGET_SPENT" };
    }
    const base = (p.baseUrl || p.adapter.defaultBaseUrl).replace(/\/$/, "");
    let response: Response;
    try {
      const req = p.adapter.request(identifier, dateFrom, p.apiKey, base, { authHeader: p.authHeader });
      response = await fetchImpl(req.url, { headers: req.headers, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      // Whatever the error says (it may quote the address, and the address may hold the key) is dropped: only a code goes on.
      await refundBudget(deps.db, takenAt, id, tripId).catch(() => {});
      await noteStatus(deps.db, now(), id, "failure", "PROVIDER_UNREACHABLE");
      return { ok: false, code: "PROVIDER_UNREACHABLE" };
    }
    if (response.status === 401 || response.status === 403) {
      // A wrong key or header: nothing was served, so nothing is charged, and the provider is left alone for a while.
      await response.body?.cancel().catch(() => {});
      await refundBudget(deps.db, takenAt, id, tripId).catch(() => {});
      pausedUntil.set(id, now().getTime() + KEY_REFUSED_PAUSE_MS);
      await noteStatus(deps.db, now(), id, "refused", `PROVIDER_HTTP_${response.status}`);
      log(structuredLog("error", "flight_provider.key_refused", { provider: id, safe_error_code: `PROVIDER_HTTP_${response.status}`, effect: `no lookup through ${id} for 30 minutes; check its key and its settings` }));
      return { ok: false, code: "PROVIDER_KEY_REFUSED" };
    }
    if (response.status === 204) { await noteStatus(deps.db, now(), id, "success", null); return { ok: true, flights: [] }; }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const code = `PROVIDER_HTTP_${response.status}`;
      await noteStatus(deps.db, now(), id, "failure", code);
      return { ok: false, code };
    }
    let flights: FeedFlight[] | null = null;
    try {
      const text = await readCappedText(response, MAX_BODY_BYTES);
      if (text !== null) flights = p.adapter.parse(JSON.parse(text), identifier);
    } catch { flights = null; }
    // An answer that carries our own key back (a provider or a proxy echoing a request) is not passed on to any trip site.
    if (flights && echoesKey(JSON.stringify(flights), p.apiKey)) flights = null;
    if (!flights) { await noteStatus(deps.db, now(), id, "failure", "PROVIDER_BODY_INVALID"); return { ok: false, code: "PROVIDER_BODY_INVALID" }; }
    await noteStatus(deps.db, now(), id, "success", null);
    return { ok: true, flights };
  }

  async function call(identifier: string, dateFrom: string, tripId: string): Promise<LookupResult> {
    if (!/^[A-Z0-9]{2,3}\d{1,4}$/.test(identifier) || !/^\d{4}-\d{2}-\d{2}$/.test(dateFrom)) return { ok: false, code: "INVALID_FLIGHT" };
    if (configs.length === 0) return { ok: false, code: "NO_PROVIDER" };
    let last: LookupResult = { ok: false, code: "NOT_SERVED" };
    for (const p of configs) {
      // A real-time-only provider is not asked about another day (nothing is charged, nothing is recorded against it).
      if (p.adapter.canServe && !p.adapter.canServe(dateFrom, now())) continue;
      last = await callOne(p, identifier, dateFrom, tripId);
      if (last.ok || !FALL_BACK(last.code)) return last;
    }
    return last;
  }

  return {
    async lookup(identifier, dateFrom, tripId = "trip_unknown") {
      const key = `${identifier}|${dateFrom}`;
      const hit = cache.get(key);
      if (hit && now().getTime() - hit.at < CACHE_MS) return hit.result;
      const running = inflight.get(key);
      if (running) return running;
      const p = call(identifier, dateFrom, tripId).catch((): LookupResult => ({ ok: false, code: "PROVIDER_ERROR" })).then((result) => {
        // A budget answer is one trip's (or this moment's), never every trip's: only an answer from a provider is kept.
        if (result.ok || !(result.code === "BUDGET_SPENT" || result.code === "BUDGET_UNAVAILABLE")) cache.set(key, { at: now().getTime(), result });
        if (cache.size > 500) for (const k of cache.keys()) { cache.delete(k); if (cache.size <= 250) break; }
        return result;
      }).finally(() => inflight.delete(key));
      inflight.set(key, p);
      return p;
    },
  };
}
