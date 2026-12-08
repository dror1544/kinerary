import type pg from "pg";

/**
 * The owner dashboard's view of the shared flight status service (docs/specs/sprint-9/x-flight-status-service.md). COUNTS AND STATES ONLY:
 * whether the feed started (and why not), whether the provider accepted the key, this month's calls against the cap and each trip's against its
 * share, and when the provider last answered. No key, no flight number, no passenger, no provider text: the only strings that leave are
 * closed words and a trip's slug (which `/v1/owner/trips` already shows the owner).
 */

export interface FlightServiceSetup {
  /** The feed's poller was started in this process. */
  started: boolean;
  /** Why not, as a closed word. */
  reason: "no_key" | "no_web_profile" | "no_notifications" | null;
  monthlyCalls: number;
  tripCalls: number;
}

export interface FlightServiceReport {
  feed: { state: "running" | "disabled"; reason: FlightServiceSetup["reason"] };
  /** `accepted`: the provider's latest answer to a call was a success; `refused`: it refused the key and nothing has succeeded since; `unknown`: no call yet. */
  key: "accepted" | "refused" | "unknown";
  lastSuccessAt: string | null;
  lastKeyRefusedAt: string | null;
  lastFailureAt: string | null;
  lastFailureCode: string | null;
  month: string;
  used: number;
  cap: number;
  remaining: number;
  /** Used 80% or more of the month. */
  nearlySpent: boolean;
  spent: boolean;
  tripCap: number;
  trips: Array<{ slug: string; calls: number; cap: number; spent: boolean }>;
}

/** Only the codes the provider client writes: anything else (a future writer's slip) reads as a generic one, never as its own text. */
const closedCode = (code: string | null | undefined): string | null => (code ? (/^PROVIDER_(UNREACHABLE|BODY_INVALID|HTTP_[1-5][0-9]{2})$/.test(code) ? code : "PROVIDER_ERROR") : null);
const iso = (value: Date | string | null | undefined): string | null => (value ? new Date(value).toISOString() : null);

export async function flightServiceReport(db: pg.Pool, setup: FlightServiceSetup, now: Date): Promise<FlightServiceReport> {
  const month = now.toISOString().slice(0, 7);
  const usage = await db.query<{ slug: string | null; calls: number }>(
    `SELECT t.slug, u.calls FROM control_plane.flight_provider_usage u LEFT JOIN control_plane.trips t ON t.id = u.trip_id
      WHERE u.month = $1 AND u.calls > 0 ORDER BY u.calls DESC, t.slug LIMIT 200`,
    [month],
  );
  const total = await db.query<{ used: string }>("SELECT COALESCE(SUM(calls), 0) AS used FROM control_plane.flight_provider_usage WHERE month = $1", [month]);
  const status = await db.query<{ last_success_at: Date | null; last_key_refused_at: Date | null; last_failure_at: Date | null; last_failure_code: string | null }>(
    "SELECT last_success_at, last_key_refused_at, last_failure_at, last_failure_code FROM control_plane.flight_provider_status WHERE id = 1",
  );
  const row = status.rows[0];
  const success = row?.last_success_at ? new Date(row.last_success_at).getTime() : 0;
  const refused = row?.last_key_refused_at ? new Date(row.last_key_refused_at).getTime() : 0;
  const key: FlightServiceReport["key"] = refused > success ? "refused" : success > 0 ? "accepted" : "unknown";
  const used = Number(total.rows[0]?.used ?? 0);
  const cap = setup.monthlyCalls;
  return {
    feed: { state: setup.started ? "running" : "disabled", reason: setup.started ? null : setup.reason },
    key,
    lastSuccessAt: iso(row?.last_success_at),
    lastKeyRefusedAt: iso(row?.last_key_refused_at),
    lastFailureAt: iso(row?.last_failure_at),
    lastFailureCode: closedCode(row?.last_failure_code),
    month,
    used,
    cap,
    remaining: Math.max(0, cap - used),
    nearlySpent: cap > 0 && used >= cap * 0.8,
    spent: used >= cap,
    tripCap: setup.tripCalls,
    trips: usage.rows.map((r) => ({ slug: r.slug ?? "(unknown trip)", calls: r.calls, cap: setup.tripCalls, spent: r.calls >= setup.tripCalls })),
  };
}
