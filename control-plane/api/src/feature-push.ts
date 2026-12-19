import { NOT_RETIRED_SQL } from "./trip-retirement.js";
import type pg from "pg";
import { FEATURE_SWITCHES } from "../../../shared/feature-switches.js";
import { readCapped } from "./plan-change-poller.js";
import { structuredLog } from "./redaction.js";
import { runtimeUpstreamFor } from "./runtime-upstream.js";

/**
 * The dashboard's feature switch is the ONE control for a trip's site features (owner's decision 2026-12-09, Option C;
 * docs/specs/sprint-9/567-feature-switches.md, slice S3). The site reads trip.config.json once at boot, so a switch written only to
 * `control_plane.feature_switch_settings` used to change nothing on a running site. This module PUSHES the resolved value of every
 * `site`-surface switch to each trip whose runtime route is ready, through the runtime gateway
 * (`POST <runtimeOrigin>/internal/t/<trip>/features`, the control-plane exchange key; the gateway reaches the site with that trip's own
 * key and the site keeps the last value, server/feature-push.js). A site with a ready route needs no container: a trip served by
 * another host is pushed to the same way.
 *
 * WHEN. (1) On a change: the admin route calls `kick(tripId | null)` after the row is committed, without waiting. (2) On a schedule,
 * with a first tick at once when the API starts, so a site that was down, restarted, was restored from a backup or was rolled out
 * afterwards converges. The operator CLI holds only a database URL and no exchange key, so it pushes nothing itself: its change is
 * pushed by the API's next tick (see PUSH_INTERVAL_MS).
 *
 * WHAT. The whole resolved map for the trip, every `site` switch as an explicit true or false, from `control_plane.feature_enabled`
 * (the same answer `feature show` and the dashboard give). The push is idempotent: the site stores what it is told. This process keeps
 * the last map it got an answer for, per trip, only to log a CHANGE and to park an older site. It re-sends the whole map on EVERY pass
 * (a few hundred bytes a trip, idempotent), so a site rebuilt or restored from a backup converges within one pass.
 *
 * FAIL SAFE, which here means DO NOT PUSH. An unreadable resolution sends nothing: an explicit off built from an error would turn off
 * a feature that is live. A push that fails is a counted, fixed-word log line and is retried on the next tick; it never reaches the
 * dashboard write, which has already committed. A 404 from the gateway is a site older than this route: it waits for its rollout, is
 * logged once, and is asked again only every REPUSH_MS. No log line carries a switch name, a value, a key or the driver's message.
 */

export const PUSH_INTERVAL_MS = 30_000;
export const REPUSH_MS = 10 * 60_000;
const PUSH_TIMEOUT_MS = 10_000;
const ANSWER_MAX_BYTES = 4096;
const CONCURRENCY = 4;

/** The switches whose code runs on a trip's site: the ones the site is told. */
export function siteSwitchNames(): string[] {
  return FEATURE_SWITCHES.filter((entry) => (entry.surfaces as readonly string[]).includes("site")).map((entry) => entry.name);
}

/**
 * Every site switch's resolved value for one trip, by `control_plane.feature_enabled`. THROWS on a failed read or a short answer:
 * the caller must not turn "I could not read it" into "off".
 */
export async function resolveSiteSwitches(db: Pick<pg.Pool, "query">, tripId: string): Promise<Record<string, boolean>> {
  const names = siteSwitchNames();
  if (names.length === 0) return {};
  const res = await db.query<{ switch: string; enabled: unknown }>(
    "SELECT s AS switch, control_plane.feature_enabled($1, s) AS enabled FROM unnest($2::text[]) AS s",
    [tripId, names],
  );
  if (res.rows.length !== names.length) throw new Error("short answer");
  const out: Record<string, boolean> = {};
  for (const row of res.rows) out[row.switch] = row.enabled === true;
  return out;
}

export interface FeaturePusherDeps {
  db: pg.Pool;
  /** The control-plane exchange key: sent to `runtimeOrigin` and to nothing else. */
  exchangeKey: string;
  runtimeOrigin: string;
  /** Only the readiness check (runtimeUpstreamFor): the address it finds is never used, the gateway has the route. */
  upstreamHostSuffixes: readonly string[];
  upstreamAllowedHosts?: readonly string[];
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
  now?: () => number;
  /** How long an older site (the gateway answered 404) is left alone before it is asked again. */
  repushMs?: number;
  /** Tests: replaces the resolution. */
  resolve?: (tripId: string) => Promise<Record<string, boolean>>;
}

export interface FeaturePushSummary {
  /** Trips with a ready route that this tick looked at. */
  trips: number;
  /** Maps sent and answered. */
  pushed: number;
  /** Trips whose map could not be read or sent (they are retried on the next tick). */
  failed: number;
  /** Trips whose site is older than the route (they wait for a rollout). */
  unavailable: number;
}

interface TripState {
  digest: string;
  /** When the site last answered 200 for this digest; 0 when it has not. */
  okAt: number;
  /** An older site is not asked again before this instant (while the digest is unchanged). */
  parkedUntil: number;
  /** The fixed word of the failure streak this trip is in, so a retry of the same failure is not logged again. */
  failCode: string | null;
  /** Registry skew: the names an older site accepted, and when the full map was last tried against it. */
  known?: { names: string[]; probedAt: number };
}

type Outcome = { kind: "ok" } | { kind: "unavailable" } | { kind: "failed"; code: string };

const sqlstate = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : "UNKNOWN";
};

export interface FeaturePusher {
  /** One pass over the trips with a ready route (or just `only`). Never throws. Passes are serialised. */
  tick(only?: string): Promise<FeaturePushSummary>;
  /** Asks for a pass soon, without waiting: one trip, or every trip (null). Requests made while one runs are merged, not lost. */
  kick(tripId: string | null): void;
  /** Resolves when no requested pass is running or waiting. */
  idle(): Promise<void>;
  /** Kicks every trip now and then every `intervalMs`. Returns the function that stops it. */
  start(intervalMs?: number): () => void;
}

export function createFeaturePusher(deps: FeaturePusherDeps): FeaturePusher {
  const log = deps.log ?? (() => {});
  const now = deps.now ?? Date.now;
  const repushMs = deps.repushMs ?? REPUSH_MS;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const resolve = deps.resolve ?? ((tripId: string) => resolveSiteSwitches(deps.db, tripId));
  const states = new Map<string, TripState>();

  async function send(tripId: string, switches: Record<string, boolean>): Promise<Outcome> {
    let response: Response;
    try {
      response = await fetchImpl(`${deps.runtimeOrigin.replace(/\/$/, "")}/internal/t/${encodeURIComponent(tripId)}/features`, {
        method: "POST",
        headers: { "x-api-key": deps.exchangeKey, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ switches }),
        // The key rides this request: it is never forwarded to wherever a redirect points.
        redirect: "manual",
        signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
      });
    } catch {
      return { kind: "failed", code: "SITE_UNREACHABLE" };
    }
    const raw = await readCapped(response, ANSWER_MAX_BYTES);
    let answer: unknown = null;
    try { answer = JSON.parse(raw === "too_large" || raw === "unreachable" ? "" : raw); } catch { answer = null; }
    const word = answer && typeof answer === "object" && typeof (answer as { error?: unknown }).error === "string" ? (answer as { error: string }).error : null;
    if (response.status === 200) {
      return answer && typeof answer === "object" && (answer as { ok?: unknown }).ok === true ? { kind: "ok" } : { kind: "failed", code: "SITE_BODY_INVALID" };
    }
    if (response.status === 404) return { kind: "unavailable" };
    if (response.status === 403 && word === "TRIP_MISMATCH") return { kind: "failed", code: "SITE_TRIP_MISMATCH" };
    if (response.status === 503 && word === "RUNTIME_IDENTITY_NOT_CONFIGURED") return { kind: "failed", code: "SITE_NO_IDENTITY" };
    return { kind: "failed", code: `SITE_HTTP_${response.status}` };
  }

  async function pushTrip(tripId: string): Promise<"pushed" | "failed" | "unavailable"> {
    const t = now();
    const state = states.get(tripId);
    const failed = (code: string) => {
      if (state?.failCode !== code) log(structuredLog("warn", "feature_push.failed", { trip_id: tripId, safe_error_code: code }));
      const next: TripState = { digest: state?.digest ?? "", okAt: 0, parkedUntil: 0, failCode: code };
      states.set(tripId, next);
      return "failed" as const;
    };
    const ready = await runtimeUpstreamFor(deps.db, tripId, deps.upstreamHostSuffixes, deps.upstreamAllowedHosts);
    if (!ready.ok) return failed(ready.error);

    let map: Record<string, boolean>;
    try {
      map = await resolve(tripId);
    } catch (error) {
      // Nothing is sent: an error is not an off.
      log(structuredLog("warn", "feature_push.read_failed", { trip_id: tripId, sqlstate: sqlstate(error) }));
      return "failed";
    }
    const digest = JSON.stringify(Object.keys(map).sort().map((name) => [name, map[name] === true]));
    if (state && state.digest === digest) {
      if (state.parkedUntil > t) return "unavailable";
    }
    // An older site that refused the whole map once is sent only the names it accepted (one request a pass), and the full map is tried
    // again every repushMs, so a rollout of that site is noticed without a request per switch on every pass.
    const known = state?.known && t - state.known.probedAt < repushMs ? state.known : undefined;
    const toSend = known ? Object.fromEntries(known.names.filter((name) => name in map).map((name) => [name, map[name] === true])) : map;
    let outcome = await send(tripId, toSend);
    // REGISTRY SKEW. The site refuses a whole push (400) when one name is not in ITS registry, and the control plane is upgraded before
    // a site is rolled out, so the first switch added to the registry would otherwise fail every push to every older site, `web_chat`
    // included. On a 400 the map is sent one switch at a time: the ones the site knows land, the ones it refuses are only counted.
    if (outcome.kind === "failed" && outcome.code === "SITE_HTTP_400" && Object.keys(map).length > 1) {
      let accepted = 0;
      let refused = 0;
      const acceptedNames: string[] = [];
      let broken: Outcome | null = null;
      for (const name of Object.keys(map).sort()) {
        const single = await send(tripId, { [name]: map[name] === true });
        if (single.kind === "ok") { accepted += 1; acceptedNames.push(name); }
        else if (single.kind === "failed" && single.code === "SITE_HTTP_400") refused += 1;
        else { broken = single; break; }
      }
      if (broken) outcome = broken;
      else if (accepted > 0) {
        if (state?.failCode !== "SITE_PARTIAL") log(structuredLog("warn", "feature_push.partial", { trip_id: tripId, accepted, refused, effect: "the site does not know some switches the control plane does; they take effect after its rollout" }));
        states.set(tripId, { digest, okAt: t, parkedUntil: 0, failCode: "SITE_PARTIAL", known: { names: acceptedNames, probedAt: t } });
        return "pushed";
      }
    }
    if (outcome.kind === "ok") {
      states.set(tripId, { digest, okAt: t, parkedUntil: 0, failCode: known ? "SITE_PARTIAL" : null, ...(known ? { known } : {}) });
      if (state?.digest !== digest) changedInTick += 1;
      return "pushed";
    }
    if (outcome.kind === "unavailable") {
      if (!state || state.parkedUntil === 0) log(structuredLog("warn", "feature_push.unavailable", { trip_id: tripId, effect: "the site is older than the route; the change waits for its rollout" }));
      states.set(tripId, { digest, okAt: 0, parkedUntil: t + repushMs, failCode: null });
      return "unavailable";
    }
    return failed(outcome.code);
  }

  let changedInTick = 0;
  async function runTick(only?: string): Promise<FeaturePushSummary> {
    changedInTick = 0;
    const summary: FeaturePushSummary = { trips: 0, pushed: 0, failed: 0, unavailable: 0 };
    let ids: string[];
    try {
      const candidates = only === undefined
        // A retired trip keeps a ready route but its site is gone: it is not pushed to (it answered 503 every pass, 34 trips, a log line each).
        ? await deps.db.query<{ trip_id: string }>(`SELECT r.trip_id FROM control_plane.runtime_routes r JOIN control_plane.trips t ON t.id = r.trip_id AND ${NOT_RETIRED_SQL} WHERE r.state = 'ready' ORDER BY r.trip_id`)
        : await deps.db.query<{ trip_id: string }>(`SELECT r.trip_id FROM control_plane.runtime_routes r JOIN control_plane.trips t ON t.id = r.trip_id AND ${NOT_RETIRED_SQL} WHERE r.state = 'ready' AND r.trip_id = $1`, [only]);
      ids = candidates.rows.map((row) => row.trip_id);
    } catch (error) {
      log(structuredLog("error", "feature_push.tick_failed", { sqlstate: sqlstate(error) }));
      summary.failed = 1;
      return summary;
    }
    summary.trips = ids.length;
    let next = 0;
    const worker = async () => {
      for (;;) {
        const tripId = ids[next++];
        if (tripId === undefined) return;
        let outcome: "pushed" | "failed" | "unavailable";
        try { outcome = await pushTrip(tripId); }
        catch (error) {
          log(structuredLog("warn", "feature_push.failed", { trip_id: tripId, safe_error_code: error instanceof Error ? error.name.slice(0, 40).replace(/[^A-Za-z0-9_]/g, "_").toUpperCase() || "UNKNOWN" : "UNKNOWN" }));
          outcome = "failed";
        }
        summary[outcome] += 1;
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ids.length) }, worker));
    // Quiet when nothing moved: every pass re-sends every map, so a steady fleet is no log line at all; a changed map, a failure and an
    // older site are counted.
    if (changedInTick + summary.failed + summary.unavailable > 0) log(structuredLog("info", "feature_push.tick", { ...summary, changed: changedInTick }));
    return summary;
  }

  let chain: Promise<unknown> = Promise.resolve();
  const tick = (only?: string): Promise<FeaturePushSummary> => {
    const run = chain.then(() => runTick(only), () => runTick(only));
    chain = run.catch(() => {});
    return run;
  };

  let wantAll = false;
  const wantTrips = new Set<string>();
  let draining: Promise<void> | null = null;
  async function drain(): Promise<void> {
    await Promise.resolve(); // kicks made in the same turn are merged into one pass
    while (wantAll || wantTrips.size > 0) {
      const all = wantAll;
      const ids = [...wantTrips];
      wantAll = false;
      wantTrips.clear();
      try {
        if (all) await tick();
        else for (const id of ids) await tick(id);
      } catch { /* tick never throws; this is the loop's last line of defence */ }
    }
  }
  const kick = (tripId: string | null): void => {
    if (tripId === null) wantAll = true;
    else wantTrips.add(tripId);
    if (!draining) draining = drain().finally(() => { draining = null; });
  };
  const idle = async (): Promise<void> => {
    while (draining) await draining;
  };
  const start = (intervalMs = PUSH_INTERVAL_MS): (() => void) => {
    kick(null);
    const timer = setInterval(() => kick(null), intervalMs);
    timer.unref();
    return () => clearInterval(timer);
  };
  return { tick, kick, idle, start };
}
