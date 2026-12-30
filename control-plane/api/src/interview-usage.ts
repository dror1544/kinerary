/**
 * The interview sidecar's cost report (interview-mcp.ts runs the document extraction on its own host and has no database). The route
 * `POST /v1/interview/:sessionId/model-usage` takes ONE event from it, authenticated the way its sibling routes are (the interview
 * session's bearer token), and writes it to the usage ledger under the trip and the person THAT SESSION belongs to. Nothing in the
 * body names a trip or a person: a report cannot point at anyone else's, and the sidecar cannot guess.
 *
 * WHO CAN CALL IT is anyone holding an organizer's session token, which an organizer has for their own trip. So the route assumes a
 * caller who wants to falsify or flood the ledger, and bounds what it will take:
 *   - a LIVE session only: the token's session is not confirmed and not expired, and the `:sessionId` in the path is that session
 *     (a mismatch is the answer of an unknown session, 404);
 *   - a report is a closed shape with every count bounded (`parseReportedUsage`: over the bound is a 400, not a clamp);
 *   - a per-session BUDGET (`SessionReportBudget`): at most REPORT_BUDGET_MAX reports per REPORT_BUDGET_WINDOW_MS, then 429;
 *   - its own small write queue, so what is left over never crowds out the relay's, plan review's or the companions' rows
 *     (server.ts builds it with `databaseUsageLedger(..., { concurrency, maxPending })`).
 * The answer says `accepted`, not `recorded`: the write is queued and may still be refused by the database or dropped when full.
 */
import type pg from "pg";
import { sessionTokenDigest } from "./interview.js";
import { tripNotRemovedSql } from "./trip-retirement.js";
import { parseReportedUsage, type UsageLedger } from "./usage-ledger.js";

export const REPORT_BUDGET_MAX = 20;
export const REPORT_BUDGET_WINDOW_MS = 10 * 60_000;
const REPORT_BUDGET_MAX_SESSIONS = 2048;

/** At most `max` reports per session per window, counted per token digest, in memory (a restart forgets: the bound is on a burst, not an audit). */
export class SessionReportBudget {
  private readonly windows = new Map<string, { start: number; count: number }>();
  constructor(private readonly now: () => number = Date.now, private readonly max = REPORT_BUDGET_MAX, private readonly windowMs = REPORT_BUDGET_WINDOW_MS) {}

  /** True and counted, or false when this session has used its budget for the window. */
  take(key: string): boolean {
    const t = this.now();
    for (const [k, w] of this.windows) if (t - w.start >= this.windowMs) this.windows.delete(k);
    const w = this.windows.get(key);
    if (!w) {
      // Full: drop the oldest session rather than grow without bound (a flood of distinct tokens cannot all be live sessions).
      if (this.windows.size >= REPORT_BUDGET_MAX_SESSIONS) this.windows.delete(this.windows.keys().next().value as string);
      this.windows.set(key, { start: t, count: 1 });
      return true;
    }
    if (w.count >= this.max) return false;
    w.count += 1;
    return true;
  }
}

export type ReportInterviewUsageResult =
  | { ok: true; accepted: boolean }
  | { ok: false; reason: "NOT_FOUND" | "INVALID_REQUEST" | "RATE_LIMITED" };

export async function reportInterviewUsage(
  db: Pick<pg.Pool, "query">, ledger: UsageLedger | undefined, rawSessionToken: string, sessionId: string, body: unknown,
  budget: SessionReportBudget = defaultBudget,
): Promise<ReportInterviewUsageResult> {
  const parsed = parseReportedUsage(body);
  if (!parsed.ok) return { ok: false, reason: "INVALID_REQUEST" };
  const digest = sessionTokenDigest(rawSessionToken);
  const { rows } = await db.query<{ trip_id: string; user_id: string }>(
    `SELECT trip_id, user_id FROM control_plane.intake_sessions
      WHERE session_token_digest = $1 AND id = $2 AND state <> 'confirmed' AND expired_at IS NULL
        AND ${tripNotRemovedSql("intake_sessions.trip_id")}`,
    [digest, sessionId],
  );
  const session = rows[0];
  if (!session) return { ok: false, reason: "NOT_FOUND" };
  if (!budget.take(digest)) return { ok: false, reason: "RATE_LIMITED" };
  if (!ledger) return { ok: true, accepted: false };
  ledger.record({ ...parsed.event, tripId: session.trip_id, userId: session.user_id });
  return { ok: true, accepted: true };
}

const defaultBudget = new SessionReportBudget();

/**
 * Who an interview session is FOR, for the ledger of a relay call made inside it: the trip and the user the session row itself names
 * (`intake_sessions.user_id`, set when the organizer enrolled). Best effort and never throws: a lookup that fails leaves the call
 * unattributed, which the owner's page shows as such, rather than costing the call or guessing a person.
 */
export async function interviewSessionIdentity(
  db: Pick<pg.Pool, "query">, sessionId: string,
): Promise<{ tripId?: string; userId?: string }> {
  try {
    const { rows } = await db.query<{ trip_id: string; user_id: string }>(
      "SELECT trip_id, user_id FROM control_plane.intake_sessions WHERE id = $1", [sessionId],
    );
    const row = rows[0];
    return row ? { tripId: row.trip_id, userId: row.user_id } : {};
  } catch {
    return {};
  }
}
