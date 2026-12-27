/**
 * Asking for a trip to be deleted, slice S2 (docs/specs/sprint-10/x-trip-delete.md): the one transaction behind
 * `POST /v1/trips/:id/remove`. It writes ONE row in `trip_deletion_requests` (the worker's queue) and sets
 * `trips.deletion_requested_at`. It tears nothing down: the worker does, through the host's forced command.
 *
 * NEVER RACING A BUILD (AC-7, AC-8; #390). Every path that could start a build reads `deletion_requested_at` under its own `trips` lock:
 * `generatePlan`, `retryProvision`, `issueApproval`, and both claims (`claimJob` and the worker's `_claim`, which lock `t` with SKIP
 * LOCKED). This reads the trip's jobs under the same lock. So one of the two wins: either the job is there and this refuses TRIP_BUSY, or
 * the mark is there and the build is refused. A job that finished cannot come back to life without that lock either.
 *
 * `trips` IS THE ONLY LOCK TAKEN, AND NEVER WAITED FOR LONG. On a first build the worker holds the `trips` row for the WHOLE deploy (it
 * promotes the draft slug and commits at the end), and then wants its job row. Locking the jobs first, as other callers do, therefore
 * deadlocked against it, and the worker lost a finished build. So the jobs are only read, once before the lock (a build in flight is
 * answered at once) and once under it, and the wait is bounded: a trip somebody else holds is a busy trip, not a hung API connection.
 *
 * IF THE WORKER EVER COMMITS EARLIER: today its job reads as `leased` to everybody else until the companion is attached, because all of it is
 * one transaction. A worker that marked the job `succeeded` before attaching the companion would reopen #390 here.
 *
 * EVERYTHING IS DECIDED UNDER THE LOCK: that the caller is still the owner, the trip's name, whether it runs now, whether it was ever
 * built. The preview the panel drew is not trusted, because the trip may have changed since.
 */
import { randomBytes } from "node:crypto";
import type pg from "pg";
import type { SignInMethod } from "./sign-in-method.js";
import { BUSY_JOB_STATES, checkDeletionConfirmation, everBuilt, RUNNING_DATES_SQL, type RunningDates, runsNow, shownTripName } from "./trip-deletion.js";
import { NOT_RETIRED_SQL } from "./trip-retirement.js";

export type RequestDeletionResult =
  | { ok: true; requestId: string; choice: "remove_all" | "delete_draft" }
  | { ok: false; reason: "NOT_FOUND" | "DELETION_REQUESTED" | "TRIP_BUSY" | "NAME_MISMATCH" | "SAFE_WORD_MISMATCH" };

/** How long to wait for the trip's row. Below Postgres' 1 s deadlock check, so this side always gives way first. */
const LOCK_WAIT_MS = 500;
const LOCK_NOT_AVAILABLE = "55P03";

/**
 * Records the owner's request to remove the trip: `remove_all` for a trip that was ever built, `delete_draft` for one that was not. The
 * caller has already required a full session; its method is recorded with the request, and the table refuses any other.
 */
export async function requestDeletion(
  db: pg.Pool,
  input: { tripId: string; userId: string; signInMethod: SignInMethod; typedName: unknown; typedSafeWord: unknown; now: Date; lockWaitMs?: number },
): Promise<RequestDeletionResult> {
  const client = await db.connect();
  const refuse = async (reason: Exclude<RequestDeletionResult, { ok: true }>["reason"]): Promise<RequestDeletionResult> => {
    await client.query("ROLLBACK");
    return { ok: false, reason };
  };
  try {
    const busy = async () => ((await client.query(
      "SELECT 1 FROM control_plane.jobs WHERE trip_id = $1 AND state = ANY($2::text[]) LIMIT 1", [input.tripId, [...BUSY_JOB_STATES]])).rowCount ?? 0) > 0;
    await client.query("BEGIN");
    await client.query("SELECT set_config('lock_timeout', $1, true)", [`${input.lockWaitMs ?? LOCK_WAIT_MS}ms`]);
    if (await busy()) return await refuse("TRIP_BUSY");

    const found = await client.query<RunningDates & {
      title: string | null; destination_label: string | null; deletion_requested_at: Date | null; archived_at: Date | null;
    }>(
      `SELECT t.title, t.destination_label, t.deletion_requested_at, t.archived_at, ${RUNNING_DATES_SQL}
         FROM control_plane.trips t
        WHERE t.id = $1 AND ${NOT_RETIRED_SQL}
        FOR UPDATE OF t`,
      [input.tripId]);
    const trip = found.rows[0];
    // Its own statement, after the lock: a join in the locking read is not evaluated again when that read had to wait.
    const owner = await client.query(
      `SELECT 1 FROM control_plane.trip_memberships
        WHERE trip_id = $1 AND user_id = $2 AND status = 'active' AND role = 'owner' AND dashboard_access = true`, [input.tripId, input.userId]);
    if (!trip || !owner.rowCount) return await refuse("NOT_FOUND");
    if (trip.deletion_requested_at !== null || trip.archived_at !== null) return await refuse("DELETION_REQUESTED");

    if (await busy()) return await refuse("TRIP_BUSY");

    const built = await everBuilt(client, input.tripId);
    const runningNow = built && runsNow(trip, input.now);
    const confirmation = checkDeletionConfirmation({
      typedName: input.typedName, tripName: shownTripName(trip), typedSafeWord: input.typedSafeWord, safeWordRequired: runningNow,
    });
    if (!confirmation.ok) return await refuse(confirmation.reason);

    const requestId = `tdr_${randomBytes(12).toString("hex")}`;
    const choice = built ? "remove_all" : "delete_draft";
    await client.query(
      `INSERT INTO control_plane.trip_deletion_requests (id, trip_id, choice, requested_by, sign_in_method, running_now, safe_word_confirmed)
       VALUES ($1, $2, $3, $4, $5, $6, $6)`,
      [requestId, input.tripId, choice, input.userId, input.signInMethod, runningNow]);
    await client.query("UPDATE control_plane.trips SET deletion_requested_at = now(), updated_at = now() WHERE id = $1", [input.tripId]);
    await client.query(
      `INSERT INTO control_plane.audit_events (id, actor_ref, action, target_ref, correlation_id, evidence, occurred_at)
       VALUES ($1, $2, 'trip.deletion_requested', $3, $4, $5::jsonb, now())`,
      [`audit_${randomBytes(12).toString("hex")}`, input.userId, input.tripId, `corr_${randomBytes(8).toString("hex")}`,
        JSON.stringify({ request: requestId, choice, running_now: runningNow })]);
    await client.query("COMMIT");
    return { ok: true, requestId, choice };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    if ((error as { code?: unknown }).code === LOCK_NOT_AVAILABLE) return { ok: false, reason: "TRIP_BUSY" };
    throw error;
  } finally {
    client.release();
  }
}
