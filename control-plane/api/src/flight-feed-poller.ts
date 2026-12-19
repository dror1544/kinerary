import type pg from "pg";
import { z } from "zod";
import { findSwitch } from "../../../shared/feature-switches.js";
import { structuredLog } from "./redaction.js";
import { runtimeUpstreamFor } from "./runtime-upstream.js";
import { readCapped } from "./plan-change-poller.js";
import { NOT_RETIRED_SQL } from "./trip-retirement.js";
import type { FlightProvider } from "./flight-provider.js";

/**
 * The shared flight status service's feed (docs/specs/sprint-9/x-flight-status-service.md).
 *
 * Once a minute, for each live trip whose switch `flight_status_watch` is on, it asks the trip's own site "which flights do you
 * want looked up now?" through the runtime gateway (`GET /internal/t/<trip>/flight-watch/wanted`, the control-plane exchange key;
 * the gateway reads the site with that trip's own key), looks each one up with the ONE provider key this process holds (a shared
 * cache and a monthly call budget live in flight-provider.ts), and posts what it found back
 * (`POST /internal/t/<trip>/flight-watch/observations`). The site decides what is a change and what the group hears; this only
 * carries the provider's answer. No trip is ever given the key, and no site calls the control plane.
 *
 * The site's own cadence and window decide what is "wanted", so a flight nobody needs is never looked up. A failed or refused
 * look-up is posted as a short code, so the site waits its cadence before asking again instead of every minute.
 * Nothing is stored here but the call count (a migration) and the in-process cache.
 */

export const FLIGHT_FEED_SWITCH = "flight_status_watch";
export const FLIGHT_FEED_INTERVAL_MS = 60_000;
const SITE_TIMEOUT_MS = 5_000;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_WANTED = 6;

const wantedSchema = z.object({
  flights: z.array(z.object({
    identifier: z.string().regex(/^[A-Z0-9]{2,3}\d{1,4}$/),
    date_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    route: z.array(z.string().regex(/^[A-Z]{3}$/)).max(2),
  })).max(100),
});
export type WantedFlight = z.infer<typeof wantedSchema>["flights"][number];

export interface FlightFeedDeps {
  db: pg.Pool;
  exchangeKey: string;
  runtimeOrigin: string;
  upstreamHostSuffixes: readonly string[];
  upstreamAllowedHosts?: readonly string[];
  provider: FlightProvider;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
  /** Overrides the switch read (tests). Absent: the control plane's own resolver, which fails to off. */
  switchOn?: (tripId: string) => Promise<boolean>;
}

export interface FlightFeedSummary { trips: number; looked: number; posted: number; failed: number }

const origin = (deps: FlightFeedDeps, tripId: string, action: "wanted" | "observations") =>
  `${deps.runtimeOrigin.replace(/\/$/, "")}/internal/t/${encodeURIComponent(tripId)}/flight-watch/${action}`;

async function readWanted(deps: FlightFeedDeps, tripId: string): Promise<WantedFlight[] | null> {
  let response: Response;
  try {
    response = await (deps.fetchImpl ?? fetch)(origin(deps, tripId, "wanted"), {
      method: "GET", headers: { "x-api-key": deps.exchangeKey, accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(SITE_TIMEOUT_MS),
    });
  } catch { return null; }
  if (!response.ok) return null;
  const raw = await readCapped(response, MAX_BODY_BYTES);
  if (raw === "unreachable" || raw === "too_large") return null;
  let json: unknown;
  try { json = JSON.parse(raw); } catch { return null; }
  const parsed = wantedSchema.safeParse(json);
  return parsed.success ? parsed.data.flights.slice(0, MAX_WANTED) : null;
}

async function postObservation(deps: FlightFeedDeps, tripId: string, body: Record<string, unknown>): Promise<boolean> {
  try {
    const response = await (deps.fetchImpl ?? fetch)(origin(deps, tripId, "observations"), {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(SITE_TIMEOUT_MS),
      headers: { "x-api-key": deps.exchangeKey, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
    });
    await response.body?.cancel().catch(() => {});
    return response.ok;
  } catch { return false; }
}

async function readSwitch(deps: FlightFeedDeps, tripId: string, log: (line: string) => void): Promise<boolean> {
  try {
    if (deps.switchOn) return (await deps.switchOn(tripId)) === true;
    if (!findSwitch(FLIGHT_FEED_SWITCH)) return false;
    const result = await deps.db.query<{ enabled: unknown }>("SELECT control_plane.feature_enabled($1, $2) AS enabled", [tripId, FLIGHT_FEED_SWITCH]);
    return result.rows[0]?.enabled === true;
  } catch (error) {
    log(structuredLog("warn", "feature_switch.read_failed", { switch: FLIGHT_FEED_SWITCH, safe_error_code: error instanceof Error ? error.name : "UNKNOWN" }));
    return false; // uncertain is off
  }
}

/** One tick over every live trip with the switch on. Never throws: a failure is a log line and the trip is tried again next tick. */
export async function pollFlightFeedOnce(deps: FlightFeedDeps): Promise<FlightFeedSummary> {
  const log = deps.log ?? (() => {});
  const summary: FlightFeedSummary = { trips: 0, looked: 0, posted: 0, failed: 0 };
  const eligible: string[] = [];
  try {
    const candidates = await deps.db.query<{ trip_id: string }>(
      `SELECT r.trip_id FROM control_plane.runtime_routes r
         JOIN control_plane.trips t ON t.id = r.trip_id AND ${NOT_RETIRED_SQL}
        WHERE r.state = 'ready' ORDER BY r.trip_id`,
    );
    for (const { trip_id: tripId } of candidates.rows) if (await readSwitch(deps, tripId, log)) eligible.push(tripId);
  } catch (error) {
    log(structuredLog("error", "flight_feed.tick_failed", { safe_error_code: error instanceof Error ? error.name : "UNKNOWN" }));
    return summary;
  }
  for (const tripId of eligible) {
    summary.trips++;
    try {
      const ready = await runtimeUpstreamFor(deps.db, tripId, deps.upstreamHostSuffixes, deps.upstreamAllowedHosts);
      if (!ready.ok) { summary.failed++; log(structuredLog("warn", "flight_feed.failed", { trip_id: tripId, safe_error_code: ready.error })); continue; }
      const wanted = await readWanted(deps, tripId);
      if (wanted === null) { summary.failed++; log(structuredLog("warn", "flight_feed.failed", { trip_id: tripId, safe_error_code: "SITE_UNREACHABLE" })); continue; }
      for (const flight of wanted) {
        const found = await deps.provider.lookup(flight.identifier, flight.date_from, tripId);
        summary.looked++;
        const body = { identifier: flight.identifier, date_from: flight.date_from, ...(found.ok ? { flights: found.flights } : { error: found.code }) };
        if (await postObservation(deps, tripId, body)) summary.posted++;
        else { summary.failed++; log(structuredLog("warn", "flight_feed.post_failed", { trip_id: tripId, safe_error_code: "SITE_REFUSED" })); }
        if (!found.ok) log(structuredLog("warn", "flight_feed.lookup_failed", { trip_id: tripId, safe_error_code: found.code }));
      }
    } catch (error) {
      summary.failed++;
      log(structuredLog("warn", "flight_feed.failed", { trip_id: tripId, safe_error_code: error instanceof Error ? error.name : "UNKNOWN" }));
    }
  }
  return summary;
}

/** Starts the loop beside the other pollers: every minute, one tick at a time, `unref`'d. Returns the function that stops it. */
export function startFlightFeedPoller(deps: FlightFeedDeps, intervalMs = FLIGHT_FEED_INTERVAL_MS): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    pollFlightFeedOnce(deps).catch(() => { /* never throws; the last line of defence for the loop */ }).finally(() => { running = false; });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
