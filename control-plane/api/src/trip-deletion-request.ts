/**
 * Asking for a trip to be deleted, slice S2 (docs/specs/sprint-10/x-trip-delete.md): the one transaction behind
 * `POST /v1/trips/:id/remove`. It writes ONE row in `trip_deletion_requests` (the worker's queue) and sets
 * `trips.deletion_requested_at`. It tears nothing down: the worker does, through the host's forced command.
 *
 * NEVER RACING A BUILD (AC-7, AC-8; #390). The trip's provision jobs are locked first and `trips` last, the codebase's lock order
 * (trip-clear.ts, LOCK ORDER), then the jobs are re-read plainly under the `trips` lock. Every path that could start a build reads
 * `deletion_requested_at` under its own `trips` lock: `generatePlan`, `retryProvision`, `issueApproval`, and both claims (`claimJob` and
 * the worker's `_claim`, which lock `t` with SKIP LOCKED). So one of the two wins: either the job is there and this refuses TRIP_BUSY, or
 * the mark is there and the build is refused.
 *
 * EVERYTHING IS DECIDED UNDER THE LOCK: that the caller is still the owner, the trip's name, whether it runs now, whether it was ever
 * built. The preview the panel drew is not trusted, because the trip may have changed since.
 */
import { randomBytes } from "node:crypto";
import type pg from "pg";
import type { SignInMethod } from "./sign-in-method.js";
import { everProvisioned } from "./trip-clear.js";
import { BUSY_JOB_STATES, checkDeletionConfirmation, RUNNING_DATES_SQL, type RunningDates, runsNow, shownTripName } from "./trip-deletion.js";
import { NOT_RETIRED_SQL } from "./trip-retirement.js";

export type RequestDeletionResult =
  | { ok: true; requestId: string; choice: "remove_all" | "delete_draft" }
  | { ok: false; reason: "NOT_FOUND" | "DELETION_REQUESTED" | "TRIP_BUSY" | "NAME_MISMATCH" | "SAFE_WORD_MISMATCH" };

/**
 * Records the owner's request to remove the trip: `remove_all` for a trip that was ever built, `delete_draft` for one that was not. The
 * caller has already required a full session; its method is recorded with the request, and the table refuses any other.
 */
export async function requestDeletion(
  db: pg.Pool,
  input: { tripId: string; userId: string; signInMethod: SignInMethod; typedName: unknown; typedSafeWord: unknown; now: Date },
): Promise<RequestDeletionResult> {
  const client = await db.connect();
  const refuse = async (reason: Exclude<RequestDeletionResult, { ok: true }>["reason"]): Promise<RequestDeletionResult> => {
    await client.query("ROLLBACK");
    return { ok: false, reason };
  };
  try {
    await client.query("BEGIN");
    // 1. `jobs` first. A worker finishing a build holds its job row and then takes `trips`, so waiting here cannot deadlock against it.
    await client.query(
      "SELECT id FROM control_plane.jobs WHERE trip_id = $1 AND state = ANY($2::text[]) ORDER BY id FOR UPDATE",
      [input.tripId, [...BUSY_JOB_STATES]]);

    // 2. `trips` last.
    const found = await client.query<RunningDates & {
      title: string | null; destination_label: string | null; deletion_requested_at: Date | null; archived_at: Date | null;
    }>(
      `SELECT t.title, t.destination_label, t.deletion_requested_at, t.archived_at, ${RUNNING_DATES_SQL}
         FROM control_plane.trips t
         JOIN control_plane.trip_memberships m ON m.trip_id = t.id AND m.user_id = $2 AND m.status = 'active'
              AND m.role = 'owner' AND m.dashboard_access = true
        WHERE t.id = $1 AND ${NOT_RETIRED_SQL}
        FOR UPDATE OF t`,
      [input.tripId, input.userId]);
    const trip = found.rows[0];
    if (!trip) return await refuse("NOT_FOUND");
    if (trip.deletion_requested_at !== null || trip.archived_at !== null) return await refuse("DELETION_REQUESTED");

    // 3. The jobs again, plainly: a job created between step 1 and step 2 was committed by a transaction that held `trips`.
    const busy = await client.query(
      "SELECT 1 FROM control_plane.jobs WHERE trip_id = $1 AND state = ANY($2::text[]) LIMIT 1", [input.tripId, [...BUSY_JOB_STATES]]);
    if (busy.rowCount) return await refuse("TRIP_BUSY");

    const built = await everProvisioned(client, input.tripId);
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
    throw error;
  } finally {
    client.release();
  }
}
