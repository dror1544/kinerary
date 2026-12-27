/**
 * Cancelled and postponed trips, slice S1 (docs/specs/sprint-10/x-trip-delete.md, "Cancelled and postponed trips").
 *
 * Neither is a trip STATE: `trips.lifecycle_state` has twelve values and a thirteenth would touch every reader of it (spec F5). It is one
 * orthogonal column, `trips.disposition`, with its time and author, set and undone by the trip's owner and by nobody else (owner's decision, 2026-12-26).
 * A dated change to a postponed trip clears the mark IN THE DATABASE (a trigger, 20261225100000_trip_delete.sql), so no writer of the dates
 * can forget it. The mark stops the trip's companion on the worker's next sweep (gateway_reconcile.py, reason DISPOSITION).
 *
 * Setting a mark is NOT a full-session matter: it is reversible and deletes nothing. Who may: the active owner membership with
 * dashboard access, on a trip that is not retired. A co-organizer, a member, a stranger and the owner of another trip are all "no such trip".
 */
import { randomBytes } from "node:crypto";
import type pg from "pg";
import { boundLockWait, everBuilt, isLockTimeout, RUNNING_DATES_SQL, runsNow, type RunningDates } from "./trip-deletion.js";
import { NOT_RETIRED_SQL } from "./trip-retirement.js";

export type Disposition = "cancelled" | "postponed";

export type SetDispositionResult =
  | { ok: true; disposition: Disposition | null; at: Date | null; changed: boolean }
  | { ok: false; reason: "NOT_FOUND" | "DELETION_REQUESTED" | "TRIP_RUNNING_CONFIRM_REQUIRED" | "TRIP_BUSY" };

/**
 * Sets, changes or clears (`null`) the mark, as `userId`. Repeating the mark a trip already has changes nothing: its time and author stand.
 * One transaction: the trip row is locked FOR UPDATE (the trips row is the last lock in the codebase's order, and nothing else is taken),
 * the mark is written, and the change is recorded in the audit trail with ids only.
 *
 * Marking a built trip that is RUNNING NOW stops its companion for people who are travelling, so it is refused until the caller says the
 * owner confirmed it (`confirmRunning`; owner's decision, 2026-12-26). Asked only when the mark goes from none to one: a marked trip's
 * companion is already stopped, so changing or undoing the mark asks nothing.
 */
export async function setDisposition(
  db: pg.Pool,
  input: { tripId: string; userId: string; disposition: Disposition | null; confirmRunning: boolean; now: Date },
): Promise<SetDispositionResult> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await boundLockWait(client);
    const found = await client.query<RunningDates & { disposition: Disposition | null; disposition_at: Date | null; deletion_requested_at: Date | null }>(
      `SELECT t.disposition, t.disposition_at, t.deletion_requested_at, ${RUNNING_DATES_SQL}
         FROM control_plane.trips t
         JOIN control_plane.trip_memberships m ON m.trip_id = t.id AND m.user_id = $2 AND m.status = 'active'
              AND m.role = 'owner' AND m.dashboard_access = true
        WHERE t.id = $1 AND ${NOT_RETIRED_SQL}
        FOR UPDATE OF t`,
      [input.tripId, input.userId]);
    const trip = found.rows[0];
    if (!trip) { await client.query("ROLLBACK"); return { ok: false, reason: "NOT_FOUND" }; }
    // A trip that is being removed has nothing left to mark.
    if (trip.deletion_requested_at !== null) { await client.query("ROLLBACK"); return { ok: false, reason: "DELETION_REQUESTED" }; }
    if (trip.disposition === input.disposition) {
      await client.query("COMMIT");
      return { ok: true, disposition: trip.disposition, at: trip.disposition_at, changed: false };
    }
    if (trip.disposition === null && !input.confirmRunning && runsNow(trip, input.now) && await everBuilt(client, input.tripId)) {
      await client.query("ROLLBACK");
      return { ok: false, reason: "TRIP_RUNNING_CONFIRM_REQUIRED" };
    }
    const written = await client.query<{ disposition_at: Date | null }>(
      `UPDATE control_plane.trips
          SET disposition = $2::text,
              disposition_at = CASE WHEN $2::text IS NULL THEN NULL ELSE now() END,
              disposition_by = CASE WHEN $2::text IS NULL THEN NULL ELSE $3::text END,
              updated_at = now()
        WHERE id = $1
        RETURNING disposition_at`,
      [input.tripId, input.disposition, input.userId]);
    await client.query(
      `INSERT INTO control_plane.audit_events (id, actor_ref, action, target_ref, correlation_id, evidence, occurred_at)
       VALUES ($1, $2, 'trip.disposition_set', $3, $4, $5::jsonb, now())`,
      [`audit_${randomBytes(12).toString("hex")}`, input.userId, input.tripId, `corr_${randomBytes(8).toString("hex")}`,
        JSON.stringify({ from: trip.disposition, to: input.disposition })]);
    await client.query("COMMIT");
    return { ok: true, disposition: input.disposition, at: written.rows[0]?.disposition_at ?? null, changed: true };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    if (isLockTimeout(error)) return { ok: false, reason: "TRIP_BUSY" };
    throw error;
  } finally {
    client.release();
  }
}
