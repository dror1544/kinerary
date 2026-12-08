import type pg from "pg";
import { PROVIDER_IDS, type ProviderId } from "./flight-provider.js";

/**
 * The owner dashboard's view of the shared flight status service (docs/specs/sprint-9/x-flight-status-service.md). COUNTS AND STATES ONLY:
 * whether the feed started (and why not), and for EACH provider whether it has a key, whether it accepted it, this month's calls against its cap
 * and each trip's against its share, and when it last answered. No key, no flight number, no passenger, no provider text: the only strings that
 * leave are closed words and a trip's slug (which `/v1/owner/trips` already shows the owner).
 */

export interface FlightServiceSetup {
  /** The feed's poller was started in this process. */
  started: boolean;
  /** Why not, as a closed word. */
  reason: "no_key" | "no_web_profile" | "no_notifications" | null;
  /** The order providers are tried in: the first is the primary. */
  order: readonly ProviderId[];
  providers: ReadonlyArray<{ id: ProviderId; configured: boolean; available: boolean; insecureBase?: boolean; monthlyCalls: number; tripCalls: number }>;
}

export interface ProviderReport {
  id: ProviderId;
  /** `ready`: a key is set and this build can use it; `no_key`; `no_adapter`: a key is set but this build has no adapter for it; `insecure_url`: its base URL is not https, so it is not used. */
  setup: "ready" | "no_key" | "no_adapter" | "insecure_url";
  /** `accepted`: the provider's latest answer to a call was a success; `refused`: it refused the key and nothing has succeeded since; `unknown`: no call yet. */
  key: "accepted" | "refused" | "unknown";
  lastSuccessAt: string | null;
  lastKeyRefusedAt: string | null;
  lastFailureAt: string | null;
  lastFailureCode: string | null;
  used: number;
  cap: number;
  remaining: number;
  /** Used 80% or more of the month. */
  nearlySpent: boolean;
  spent: boolean;
  tripCap: number;
  trips: Array<{ slug: string; calls: number; cap: number; spent: boolean }>;
}

export interface FlightServiceReport {
  feed: { state: "running" | "disabled"; reason: FlightServiceSetup["reason"] };
  order: ProviderId[];
  month: string;
  providers: ProviderReport[];
}

/** Only the codes the provider client writes: anything else (a future writer's slip) reads as a generic one, never as its own text. */
const closedCode = (code: string | null | undefined): string | null => (code ? (/^PROVIDER_(UNREACHABLE|BODY_INVALID|HTTP_[1-5][0-9]{2})$/.test(code) ? code : "PROVIDER_ERROR") : null);
const iso = (value: Date | string | null | undefined): string | null => (value ? new Date(value).toISOString() : null);

export async function flightServiceReport(db: pg.Pool, setup: FlightServiceSetup, now: Date): Promise<FlightServiceReport> {
  const month = now.toISOString().slice(0, 7);
  const usage = await db.query<{ provider: ProviderId; slug: string | null; calls: number }>(
    `SELECT u.provider, t.slug, u.calls FROM control_plane.flight_provider_calls u LEFT JOIN control_plane.trips t ON t.id = u.trip_id
      WHERE u.month = $1 AND u.calls > 0 ORDER BY u.calls DESC, t.slug LIMIT 400`,
    [month],
  );
  const totals = await db.query<{ provider: ProviderId; used: string }>(
    "SELECT provider, COALESCE(SUM(calls), 0) AS used FROM control_plane.flight_provider_calls WHERE month = $1 GROUP BY provider",
    [month],
  );
  const status = await db.query<{ provider: ProviderId; last_success_at: Date | null; last_key_refused_at: Date | null; last_failure_at: Date | null; last_failure_code: string | null }>(
    "SELECT provider, last_success_at, last_key_refused_at, last_failure_at, last_failure_code FROM control_plane.flight_provider_state",
  );
  const known = new Set<string>(PROVIDER_IDS);
  const providers: ProviderReport[] = setup.order.filter((id) => known.has(id)).map((id) => {
    const cfg = setup.providers.find((p) => p.id === id);
    const row = status.rows.find((r) => r.provider === id);
    const success = row?.last_success_at ? new Date(row.last_success_at).getTime() : 0;
    const refused = row?.last_key_refused_at ? new Date(row.last_key_refused_at).getTime() : 0;
    const used = Number(totals.rows.find((r) => r.provider === id)?.used ?? 0);
    const cap = cfg?.monthlyCalls ?? 0;
    const tripCap = cfg?.tripCalls ?? 0;
    return {
      id,
      setup: !cfg?.configured ? "no_key" : !cfg.available ? "no_adapter" : cfg.insecureBase ? "insecure_url" : "ready",
      key: refused > success ? "refused" : success > 0 ? "accepted" : "unknown",
      lastSuccessAt: iso(row?.last_success_at),
      lastKeyRefusedAt: iso(row?.last_key_refused_at),
      lastFailureAt: iso(row?.last_failure_at),
      lastFailureCode: closedCode(row?.last_failure_code),
      used,
      cap,
      remaining: Math.max(0, cap - used),
      nearlySpent: cap > 0 && used >= cap * 0.8,
      spent: cap > 0 && used >= cap,
      tripCap,
      trips: usage.rows.filter((r) => r.provider === id).map((r) => ({ slug: r.slug ?? "(unknown trip)", calls: r.calls, cap: tripCap, spent: tripCap > 0 && r.calls >= tripCap })),
    };
  });
  return { feed: { state: setup.started ? "running" : "disabled", reason: setup.started ? null : setup.reason }, order: providers.map((p) => p.id), month, providers };
}
