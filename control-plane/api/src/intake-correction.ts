import { randomBytes } from "node:crypto";
import type pg from "pg";
import { assertCanonicalRecordSafe, UnsafeCanonicalRecordError } from "./canonical.js";
import {
  INTAKE_QUESTIONS,
  INTAKE_SCHEMA_VERSION,
  RETIRED_QUESTION_IDS,
  computeIntakeDigest,
  organizerMatch,
  validateAnswer,
  type AnswerStore,
} from "./interview.js";

function generateId(prefix: string): string {
  return `${prefix}_${randomBytes(16).toString("hex")}`;
}

export type CorrectIntakeResult =
  | { ok: true; versionId: string; version: number; digest: string }
  | { ok: false; reason: "UNSAFE_ANSWER_CONTENT"; unsafePath: string }
  | {
      ok: false;
      reason:
        | "TRIP_NOT_FOUND"
        | "NOT_AUTHORIZED"
        | "NO_INTAKE_TO_CORRECT"
        | "INVALID_STATE"
        | "INVALID_ANSWERS"
        | "ORGANIZER_NOT_ON_ROSTER";
    };

const CORRECTABLE_STATES = new Set([
  "intake_confirmed",
  "planned",
  "provisioning_approved",
  // A live private trip: the organizer can still fix an answer and re-provision.
  // correctIntake supersedes the executed plan and reverts to intake_confirmed;
  // the next plan comes out first_provision=false, so seeded users survive.
  "ready_private",
]);

function normalizeCorrectionAnswers(input: Record<string, unknown>): AnswerStore | null {
  const known = new Set(INTAKE_QUESTIONS.map((q) => q.id));
  if (Object.keys(input).some((id) => !known.has(id) && !RETIRED_QUESTION_IDS.has(id))) return null;

  const normalized: AnswerStore = {};

  // A retired question's stored answer is carried through untouched. There is
  // no question definition left to validate it against, so it gets the one
  // check that does not need one — it must still be a plain object, so a
  // correction cannot smuggle an array or a scalar into the canonical record
  // through an id the validator no longer covers.
  for (const id of Object.keys(input)) {
    if (!RETIRED_QUESTION_IDS.has(id)) continue;
    const raw = input[id];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    normalized[id] = raw as AnswerStore[string];
  }
  for (const question of INTAKE_QUESTIONS) {
    const raw = input[question.id];
    if (raw === undefined) {
      if (question.required) return null;
      continue;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const answer = raw as Record<string, unknown>;

    let checked;
    if (question.type === "choice" && answer.kind === "choice") {
      if (typeof answer.option_id !== "string") return null;
      checked = validateAnswer(question.id, answer.option_id, null);
    } else if (question.type === "choice" && answer.kind === "choice_other") {
      if (typeof answer.other_text !== "string") return null;
      checked = validateAnswer(question.id, "other", answer.other_text);
    } else if (question.type === "text" && answer.kind === "text") {
      if (typeof answer.text !== "string") return null;
      checked = validateAnswer(question.id, answer.text, null);
    } else if (question.type === "structured" && answer.kind === "structured") {
      checked = validateAnswer(question.id, null, null, INTAKE_QUESTIONS, answer.data);
    } else if (question.type === "multi_choice" && answer.kind === "multi_choice") {
      if (!Array.isArray(answer.option_ids) || answer.option_ids.some((id) => typeof id !== "string")) return null;
      checked = validateAnswer(question.id, null, null, INTAKE_QUESTIONS, undefined, answer.option_ids as string[]);
    } else {
      return null;
    }
    if (!checked.ok) return null;
    normalized[question.id] = checked.answer;
  }
  return normalized;
}

const MAX_LOCK_ATTEMPTS = 3;

/**
 * Creates a new confirmed intake version from updated, schema-validated
 * answers, supersedes any active plan, cancels associated jobs, and reverts
 * the trip to 'intake_confirmed'. The previous confirmed version is immutable.
 *
 * LOCK ORDER (issue #387): every non-terminal `jobs` row of the trip
 * (FOR UPDATE), then `trips` (FOR UPDATE), then the writes — the intake
 * version insert, the `plans` supersede, the `jobs` cancel, the `trips`
 * revert — with a PLAIN re-read of `jobs` once `trips` is held. It must agree
 * with the worker's `_complete` / `_claim` (provisioner.py: jobs ->
 * plan_approvals -> plans -> trips, `trips` last), `retryProvision`
 * (planner.ts) and `executeClear` (trip-clear.ts), which use the same order.
 * It used to lock `trips` first: with the trip in `provisioning_approved`
 * (the worker's claim does not move it) a correction landing as the worker
 * committed a finished build held `trips` and waited for the plan row the
 * worker held, while the worker waited for `trips` — a 40P01 that could
 * record a built site as a failed job. Like `retryProvision`, it does not
 * lock `plans` before `trips` (`resumeTrip` takes trips -> plans).
 */
export async function correctIntake(
  db: pg.Pool,
  tripId: string,
  actorRef: string,
  newAnswers: Record<string, unknown>,
): Promise<CorrectIntakeResult> {
  const normalized = normalizeCorrectionAnswers(newAnswers);
  if (!normalized) return { ok: false, reason: "INVALID_ANSWERS" };

  // The same completion rule the interview enforces (`isAnswered`) and the planner
  // re-checks: a corrected intake names its organizer as exactly one traveller on
  // its own roster, recorded in the roster's own spelling — or it is refused here,
  // rather than recorded and discovered at build time as a trip with no companion.
  const organizer = organizerMatch(normalized);
  if (organizer.kind !== "matched") return { ok: false, reason: "ORGANIZER_NOT_ON_ROSTER" };
  normalized.organizer_identity = { kind: "text", schema_version: INTAKE_SCHEMA_VERSION, text: organizer.name };

  // Corrections write the same immutable intake_versions.data record as the
  // initial confirmation path. Reject unsafe content before opening a
  // transaction so callers receive a stable validation error instead of an
  // opaque PostgreSQL CHECK-constraint failure. Migration 0015 remains the
  // final backstop for every writer.
  try {
    assertCanonicalRecordSafe(normalized);
  } catch (error) {
    if (error instanceof UnsafeCanonicalRecordError) {
      return { ok: false, reason: "UNSAFE_ANSWER_CONTENT", unsafePath: error.path };
    }
    throw error;
  }

  // Lock order (issue #387): `jobs` FIRST, `trips` after, the writes last. See
  // this function's doc. The loop re-takes both locks, in the same order, in
  // the one case where a job we did not lock appeared in between.
  for (let attempt = 1; attempt <= MAX_LOCK_ATTEMPTS; attempt++) {
  const client = await db.connect();
  try {
    await client.query("BEGIN");

    // 1. Every non-terminal job of this trip, FOR UPDATE, before `trips`. A
    // worker finishing a build (`_complete`) holds its job row first and
    // `trips` last, so this statement queues behind it and the two never wait
    // on each other. Locks nothing when the trip has no live job.
    const lockedJobs = await client.query<{ id: string; live: boolean }>(
      `SELECT id, (state IN ('leased', 'running') AND lease_expires_at IS NOT NULL AND lease_expires_at > now()) AS live FROM control_plane.jobs
       WHERE trip_id = $1 AND state NOT IN ('succeeded', 'failed', 'cancelled')
       FOR UPDATE`,
      [tripId],
    );
    const lockedJobIds = new Set(lockedJobs.rows.map((j) => j.id));

    // A worker is building this trip right now. Cancelling its row would not stop it: it would go on and deploy a trip nothing shows as busy
    // any more, even one whose deletion was requested meanwhile. Answered as "mid-build", and BEFORE `trips` is asked for: on a first build the
    // worker holds that row for the whole deploy and then wants the job row held here, which is a deadlock the finished build could lose.
    if (lockedJobs.rows.some((j) => j.live)) {
      await client.query("ROLLBACK");
      return { ok: false, reason: "INVALID_STATE" };
    }

    // 2. `trips`, and the existence / state decision under it.
    const tripRow = await client.query<{ lifecycle_state: string; deletion_requested_at: Date | null }>(
      "SELECT lifecycle_state, deletion_requested_at FROM control_plane.trips WHERE id = $1 FOR UPDATE",
      [tripId],
    );
    const trip = tripRow.rows[0];
    if (!trip) {
      await client.query("ROLLBACK");
      return { ok: false, reason: "TRIP_NOT_FOUND" };
    }
    if (!CORRECTABLE_STATES.has(trip.lifecycle_state) || trip.deletion_requested_at !== null) {
      await client.query("ROLLBACK");
      return { ok: false, reason: "INVALID_STATE" };
    }

    // 3. PLAIN re-read of the non-terminal jobs now that `trips` is held (a
    // second FOR UPDATE would lock `jobs` after `trips` and reopen the
    // deadlock). A job committed by a concurrent generatePlan between the
    // locking read and the `trips` lock is one we do not hold: cancelling it
    // below could meet a worker claiming it (job held, `trips` wanted) while
    // we hold `trips` and want the job. Start over with it in the lock set —
    // `trips` is released by the ROLLBACK, so retrying cannot deadlock.
    const reread = await client.query<{ id: string }>(
      `SELECT id FROM control_plane.jobs
       WHERE trip_id = $1 AND state NOT IN ('succeeded', 'failed', 'cancelled')`,
      [tripId],
    );
    if (reread.rows.some((j) => !lockedJobIds.has(j.id))) {
      await client.query("ROLLBACK");
      continue;
    }

    const existingRow = await client.query<{ max_version: number | null }>(
      "SELECT MAX(version) AS max_version FROM control_plane.intake_versions WHERE trip_id = $1",
      [tripId],
    );
    const previousVersion = existingRow.rows[0]?.max_version;
    if (previousVersion == null) {
      await client.query("ROLLBACK");
      return { ok: false, reason: "NO_INTAKE_TO_CORRECT" };
    }

    const digest = computeIntakeDigest(tripId, normalized);
    const versionId = generateId("intk");
    const nextVersion = previousVersion + 1;
    const artifactRef = `intake:correction:${tripId}:v${nextVersion}:${actorRef}`;

    await client.query(
      `INSERT INTO control_plane.intake_versions
         (id, trip_id, version, artifact_ref, digest, confirmed_at, schema_version, data)
       VALUES ($1, $2, $3, $4, $5, now(), $6, $7::jsonb)`,
      [versionId, tripId, nextVersion, artifactRef, digest, INTAKE_SCHEMA_VERSION, JSON.stringify(normalized)],
    );

    const planRow = await client.query<{ id: string }>(
      `UPDATE control_plane.plans
       SET status = 'superseded', updated_at = now()
       WHERE trip_id = $1 AND status IN ('pending_approval', 'approved')
       RETURNING id`,
      [tripId],
    );
    if (planRow.rowCount && planRow.rowCount > 0) {
      const planIds = planRow.rows.map((row) => row.id);
      await client.query(
        `UPDATE control_plane.jobs
         SET state = 'cancelled', lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
         WHERE plan_id = ANY($1)
           AND state NOT IN ('succeeded', 'failed', 'cancelled')`,
        [planIds],
      );
    }

    await client.query(
      "UPDATE control_plane.trips SET lifecycle_state = 'intake_confirmed', updated_at = now() WHERE id = $1",
      [tripId],
    );

    await client.query("COMMIT");
    return { ok: true, versionId, version: nextVersion, digest };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  }
  // Every attempt found a job it had not locked. A job appearing three times in
  // a row is not a race, it is something creating jobs in a loop: fail loudly
  // rather than correct under a lock set we know is incomplete.
  throw new Error(`correctIntake: provision jobs kept appearing during ${MAX_LOCK_ATTEMPTS} lock attempts for ${tripId}`);
}
