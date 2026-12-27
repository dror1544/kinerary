import type pg from "pg";

/**
 * Retry backoff for a job whose attempt failed (failJob) or whose worker
 * vanished (recoverStaleLeases). Mirrored by RETRY_BACKOFF_* in the worker's
 * provisioner.py; change both or neither.
 *
 * Why it exists: a requeued job used to be claimable on the very next poll, so
 * max_attempts=3 was spent in about three seconds. On 2026-11-08 a few-second
 * outage of the reverse proxy's admin API ("Connection refused") exhausted all
 * three attempts inside that window and failed a trip's build for good - a
 * blip no human would have noticed. The delay after the Nth failed attempt is
 * BASE * FACTOR^(N-1), capped: 30s after the first, 120s after the second.
 * That rides out an outage of a couple of minutes without making a genuinely
 * broken deploy keep the organizer waiting long (the whole ladder is under
 * 3 minutes at max_attempts=3). The cap only matters if max_attempts is raised.
 *
 * Stored in the existing `lease_expires_at` column, which is NULL on every
 * queued job otherwise: on a 'queued' row it means "not claimable before".
 * No migration, and nothing that writes `attempt` directly (tests, operators)
 * is put into backoff by accident, which an `updated_at` rule would do.
 */
export const RETRY_BACKOFF_BASE_SECONDS = 30;
export const RETRY_BACKOFF_FACTOR = 4;
export const RETRY_BACKOFF_MAX_SECONDS = 600;

/** Seconds a job that just failed its Nth attempt waits before it may be claimed again. */
export function retryBackoffSeconds(attempt: number): number {
  return Math.min(RETRY_BACKOFF_MAX_SECONDS, RETRY_BACKOFF_BASE_SECONDS * RETRY_BACKOFF_FACTOR ** Math.max(0, attempt - 1));
}

// SQL twin of retryBackoffSeconds for the UPDATEs that requeue. In them
// `attempt` is the pre-update value: the count including the attempt that
// just failed. NULL for a job that is about to go terminal.
const requeueNotBeforeSql = (base: string, factor: string, cap: string) =>
  `CASE WHEN attempt >= max_attempts THEN NULL
             ELSE now() + make_interval(secs => LEAST(${cap}::float8, ${base}::float8 * power(${factor}::float8, GREATEST(attempt - 1, 0)))) END`;

export interface JobClaim {
  jobId: string;
  tripId: string;
  planId: string;
  planDigest: string;
  jobType: string;
  attempt: number;
  leaseExpiresAt: Date;
}

export type ClaimJobResult =
  | { ok: true; claim: JobClaim }
  | { ok: false; reason: "NO_CLAIMABLE_JOB" };

/**
 * Atomically claims one queued job whose plan has a valid (non-expired,
 * non-used) approval whose digest matches the plan. Uses SKIP LOCKED so
 * concurrent workers never block each other and each job is claimed at
 * most once.
 *
 * Also excludes any job whose trip is suspended (`trips.suspended_at`,
 * migration 20261003060350, Sprint 6 slice 2) — the one place this file
 * makes a suspended trip's jobs actually unclaimable, rather than suspend
 * being a flag nothing reads. `t` is named in `FOR UPDATE OF` alongside `j`
 * and `pa` specifically so `SKIP LOCKED` also applies to it: `suspendTrip`
 * takes its own `SELECT ... FOR UPDATE` on the trips row while its
 * transaction is open, and without `t` here a concurrent claim could read
 * "not suspended" in the instant before that transaction commits, then
 * lease the job anyway — reproduced live (#review 2026-10-03): a claim
 * completed in 0.05s while a held suspend transaction was still 4s from
 * committing, and the job was leased despite the suspend succeeding right
 * after. With `t` locked too, that same claim now SKIPs the row instead
 * (not an error, not a block — the next claim tick sees the committed
 * `suspended_at` and correctly excludes the job via the WHERE clause, or
 * sees the suspend rolled back and claims normally).
 *
 * `trips.deletion_requested_at` (trip-deletion-request.ts) is excluded the same way: a trip its owner asked to delete is never built.
 *
 * A requeued job is not claimable until its retry backoff has passed (see
 * RETRY_BACKOFF_BASE_SECONDS): `lease_expires_at` on a queued row is "not
 * before". Mirrored by provisioner.py's `_claim`.
 */
export async function claimJob(
  db: pg.Pool,
  workerId: string,
  leaseSeconds: number,
): Promise<ClaimJobResult> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");

    // Select a queued job that has a valid approval. The plan_digest join
    // ensures the approval was bound to the exact plan currently attached.
    const row = await client.query<{
      job_id: string; trip_id: string; plan_id: string; plan_digest: string;
      job_type: string; attempt: number;
    }>(
      `SELECT j.id AS job_id, j.trip_id, j.plan_id, p.digest AS plan_digest,
              j.job_type, j.attempt
       FROM control_plane.jobs j
       JOIN control_plane.plans p ON p.id = j.plan_id
       JOIN control_plane.plan_approvals pa ON pa.plan_id = j.plan_id
       JOIN control_plane.trips t ON t.id = j.trip_id
       WHERE j.state = 'queued'
         AND pa.used_at IS NULL
         AND pa.expires_at > now()
         AND pa.plan_digest = p.digest
         AND t.suspended_at IS NULL
         AND t.deletion_requested_at IS NULL
         AND (j.lease_expires_at IS NULL OR j.lease_expires_at <= now())
       ORDER BY j.created_at
       LIMIT 1
       FOR UPDATE OF j, pa, t SKIP LOCKED`,
    );

    const job = row.rows[0];
    if (!job) {
      await client.query("ROLLBACK");
      return { ok: false, reason: "NO_CLAIMABLE_JOB" };
    }

    const leaseExpiresAt = new Date(Date.now() + leaseSeconds * 1000);

    await client.query(
      `UPDATE control_plane.jobs
       SET state = 'leased',
           lease_owner = $1,
           lease_expires_at = $2,
           last_heartbeat_at = now(),
           attempt = attempt + 1,
           updated_at = now()
       WHERE id = $3`,
      [workerId, leaseExpiresAt, job.job_id],
    );
    // Approval is NOT consumed here — it stays valid across retries so the
    // organizer does not need to re-approve a transient failure. It is
    // consumed only at terminal success (completeJob) or failure (failJob /
    // recoverStaleLeases when attempt >= max_attempts).

    await client.query("COMMIT");

    return {
      ok: true,
      claim: {
        jobId: job.job_id,
        tripId: job.trip_id,
        planId: job.plan_id,
        planDigest: job.plan_digest,
        jobType: job.job_type,
        attempt: job.attempt + 1,
        leaseExpiresAt,
      },
    };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Extends the lease and records a heartbeat. The worker calls this
 * periodically while running a job so stale-lease recovery does not
 * re-queue an active job.
 */
export async function heartbeat(
  db: pg.Pool,
  jobId: string,
  workerId: string,
  leaseSeconds: number,
): Promise<boolean> {
  const result = await db.query(
    `UPDATE control_plane.jobs
     SET lease_expires_at = now() + make_interval(secs => $1::float8),
         last_heartbeat_at = now(),
         updated_at = now()
     WHERE id = $2 AND lease_owner = $3 AND state = 'leased'`,
    [leaseSeconds, jobId, workerId],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Re-queues jobs whose leases expired without a successful completion.
 * Jobs with remaining attempts go back to 'queued' — the existing approval
 * covers the retry so the organizer does not need to re-approve a transient
 * failure. Jobs that have exhausted max_attempts are moved to 'failed' and
 * their approval is consumed so it cannot authorize a future attempt.
 * A requeued job gets the same retry backoff as failJob's: a worker that dies
 * on every attempt must not burn max_attempts in a few polls either.
 * Returns the number of jobs recovered.
 */
export async function recoverStaleLeases(db: pg.Pool): Promise<number> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");

    const result = await client.query<{
      plan_id: string; attempt: number; max_attempts: number;
    }>(
      `UPDATE control_plane.jobs
       SET state = CASE
             WHEN attempt >= max_attempts THEN 'failed'
             ELSE 'queued'
           END,
           safe_error_code = CASE
             WHEN attempt >= max_attempts THEN 'LEASE_EXHAUSTED'
             ELSE NULL
           END,
           lease_owner = NULL,
           lease_expires_at = ${requeueNotBeforeSql("$1", "$2", "$3")},
           updated_at = now()
       WHERE state = 'leased'
         AND lease_expires_at < now()
       RETURNING plan_id, attempt, max_attempts`,
      [RETRY_BACKOFF_BASE_SECONDS, RETRY_BACKOFF_FACTOR, RETRY_BACKOFF_MAX_SECONDS],
    );

    // Terminal jobs only: consume the approval so it cannot authorize a new run.
    // Retriable jobs leave the approval intact; claimJob will re-use it.
    const terminal = result.rows.filter((r) => r.attempt >= r.max_attempts);
    if (terminal.length > 0) {
      const planIds = [...new Set(terminal.map((r) => r.plan_id))];
      await client.query(
        "UPDATE control_plane.plan_approvals SET used_at = now() WHERE plan_id = ANY($1) AND used_at IS NULL",
        [planIds],
      );
    }

    await client.query("COMMIT");
    return result.rowCount ?? 0;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Re-queues jobs in waiting_for_user_action whose approval has expired.
 * The plan reverts to pending_approval so a fresh approval can be issued.
 * Both updates execute as a single CTE statement so they share one snapshot —
 * a concurrent fresh approval INSERT cannot slip between the plan revert and
 * the job revert the way it could with two sequential UPDATE statements.
 */
export async function recoverExpiredApprovals(db: pg.Pool): Promise<number> {
  const result = await db.query(
    `WITH reverted_plans AS (
       UPDATE control_plane.plans p
       SET status = 'pending_approval', updated_at = now()
       FROM control_plane.plan_approvals pa
       WHERE pa.plan_id = p.id
         AND p.status = 'approved'
         AND pa.used_at IS NULL
         AND pa.expires_at < now()
         AND NOT EXISTS (
           SELECT 1 FROM control_plane.plan_approvals pa2
           WHERE pa2.plan_id = p.id AND pa2.used_at IS NULL AND pa2.expires_at >= now()
         )
       RETURNING p.id AS plan_id
     )
     UPDATE control_plane.jobs j
     SET state = 'waiting_for_user_action', updated_at = now()
     FROM reverted_plans
     WHERE j.plan_id = reverted_plans.plan_id
       AND j.state = 'queued'`,
  );
  return result.rowCount ?? 0;
}

/**
 * Marks a job as succeeded and records the result. Atomically consumes the
 * plan approval so it cannot authorize a future run after terminal success.
 */
export async function completeJob(
  db: pg.Pool,
  jobId: string,
  workerId: string,
  result: unknown,
): Promise<boolean> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const updateResult = await client.query<{ plan_id: string }>(
      `UPDATE control_plane.jobs
       SET state = 'succeeded',
           result = $1::jsonb,
           lease_owner = NULL,
           lease_expires_at = NULL,
           updated_at = now()
       WHERE id = $2 AND lease_owner = $3 AND state = 'leased'
       RETURNING plan_id`,
      [JSON.stringify(result), jobId, workerId],
    );
    if ((updateResult.rowCount ?? 0) === 0) {
      await client.query("ROLLBACK");
      return false;
    }
    await client.query(
      "UPDATE control_plane.plan_approvals SET used_at = now() WHERE plan_id = $1 AND used_at IS NULL",
      [updateResult.rows[0]!.plan_id],
    );
    // Retire the plan out of 'approved'. plans_trip_active_idx is a partial
    // unique index over (pending_approval, approved), so a plan left in
    // 'approved' after its job reached a terminal state permanently blocks
    // re-planning and correction for the trip.
    await client.query(
      "UPDATE control_plane.plans SET status = 'executed', updated_at = now() WHERE id = $1 AND status = 'approved'",
      [updateResult.rows[0]!.plan_id],
    );
    await client.query("COMMIT");
    return true;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Fails a job step with a safe error code. If the job has remaining attempts
 * it moves back to 'queued' so the existing approval can authorize the next
 * claim — the organizer does not need to re-approve a transient failure. If
 * attempts are exhausted the job is marked failed and the approval is consumed.
 * The requeued job waits out a backoff (retryBackoffSeconds) before claimJob
 * may take it: 30s after the first failure, 120s after the second.
 */
export async function failJob(
  db: pg.Pool,
  jobId: string,
  workerId: string,
  safeErrorCode: string,
): Promise<boolean> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");

    const result = await client.query<{
      plan_id: string; attempt: number; max_attempts: number;
    }>(
      `UPDATE control_plane.jobs
       SET state = CASE
             WHEN attempt >= max_attempts THEN 'failed'
             ELSE 'queued'
           END,
           safe_error_code = CASE
             WHEN attempt >= max_attempts THEN $1
             ELSE NULL
           END,
           lease_owner = NULL,
           lease_expires_at = ${requeueNotBeforeSql("$4", "$5", "$6")},
           updated_at = now()
       WHERE id = $2 AND lease_owner = $3 AND state = 'leased'
       RETURNING plan_id, attempt, max_attempts`,
      [safeErrorCode, jobId, workerId, RETRY_BACKOFF_BASE_SECONDS, RETRY_BACKOFF_FACTOR, RETRY_BACKOFF_MAX_SECONDS],
    );

    if ((result.rowCount ?? 0) === 0) {
      await client.query("ROLLBACK");
      return false;
    }

    const row = result.rows[0]!;
    if (row.attempt >= row.max_attempts) {
      // Terminal: consume the approval so it cannot authorize a future run.
      await client.query(
        "UPDATE control_plane.plan_approvals SET used_at = now() WHERE plan_id = $1 AND used_at IS NULL",
        [row.plan_id],
      );
      // ...and retire the plan, for the same reason completeJob does. Without
      // this the trip is left with a spent approval, an unclaimable job and a
      // plan still occupying plans_trip_active_idx — no re-plan, no
      // correction, no way forward short of manual database surgery.
      await client.query(
        "UPDATE control_plane.plans SET status = 'superseded', updated_at = now() WHERE id = $1 AND status = 'approved'",
        [row.plan_id],
      );
    }
    // Retriable: approval stays valid; claimJob will re-use it once the retry backoff has passed.

    await client.query("COMMIT");
    return true;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
