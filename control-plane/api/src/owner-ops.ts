/**
 * Owner dashboard F7, the operations routes (docs/specs/sprint-10/x-owner-f7-operations.md, sections 3 to 5; answers: "Built as: routes").
 * Nine routes under `/v1/owner/ops/*`, registered on the owner plugin's own host gate and `guard` (owner-routes.ts), and only when
 * `OWNER_OPERATIONS_ENABLED` is exactly "1" (`ownerOperationsSetting`): with the switch unset NOTHING here is registered, so every one of
 * them answers as any other unknown owner path does, whoever asks (AC-F7-1).
 *
 * EVERY ACTION IS A WRAPPER (F7-1, AC-27). Retry, suspend, resume and the switch call the function the admin route calls
 * (`retryTripViaAdmin`, `suspendTrip`, `resumeTrip`, `setFeatureSwitch`), and the sign-up decision calls `decideSignupRequest`, which the
 * Telegram tap calls too. The refusal codes are those functions' own; the HTTP statuses come from the maps below, which app.ts's admin routes
 * import as well, so the two doors cannot disagree about what a code means.
 *
 * WHO MAY DO WHAT (F7-2, AC-28). Reads: a session or any owner key (`guard(..., "read", false)`). Actions: a session or an `act` key
 * (`guard(..., "act", true)`), with CSRF and our origin for a session. A read key on an action is refused by the guard before anything here runs.
 *
 * ONE TRIP, NEVER MORE (F7-3, AC-29). The switch route builds its input itself: scope is the literal "trip", the trip is the one in the URL.
 * The body may carry `switch`, `on` and `live` and nothing else; a key naming a scope, a trip or "all" is refused with 400 SCOPE_NOT_ALLOWED
 * and any other key with 400 INVALID_REQUEST, before the database is touched. A trip in use needs `live: true` (the wrapped function's rule).
 *
 * AUDIT. One owner audit row (`recordOwnerAudit`, actor `owner:<id>`) per action that reaches the wrapped function, whatever it answered: the
 * outcome code is in the evidence. A request refused by the guard or by body validation writes none here. Reads write `owner.read.ops`. The
 * wrapped functions write their own rows too, under their own actor ("admin:api-key": they were written for that door), where they always did.
 *
 * NO DRIVER TEXT. A failure is a fixed `{"error":"unavailable"}` 500 and a log line with the error code only.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { getFunnelSummary, listRedactedFailures, listReleasesForAdmin, type JobsByTypeAndState } from "./admin-dashboard.js";
import { resumeTrip, retryTripViaAdmin, suspendTrip, validateSuspendReason } from "./admin-mutations.js";
import { readCompanionStatus } from "./companion-status.js";
import { describeFeatureSwitches, listFeatureSwitches, setFeatureSwitch, type SetFeatureSwitchFailure } from "./feature-switches.js";
import type { OwnerAuditAction } from "./owner-auth.js";
import type { Guard, Who } from "./owner-models.js";
import { structuredLog } from "./redaction.js";
import { decideSignupRequest } from "./signup.js";
import { RETIRED_SLUG_PREFIX } from "./trip-retirement.js";

// ── The switch ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** `OWNER_OPERATIONS_ENABLED` is exactly "1". "true", "yes", " 1" and the unset variable are all off: a switch nobody recognises is off. */
export const ownerOperationsSetting = (env: Record<string, string | undefined>): { enabled: boolean; raw: string | null } => ({
  enabled: env.OWNER_OPERATIONS_ENABLED === "1",
  raw: env.OWNER_OPERATIONS_ENABLED ?? null,
});

/** Said once at boot, either way, so a deployment that set the variable to something else is told that it is off. */
export function announceOwnerOperations(env: Record<string, string | undefined>, write: (line: string) => void, hasOwnerSurface: boolean): boolean {
  const { enabled, raw } = ownerOperationsSetting(env);
  if (enabled && !hasOwnerSurface) {
    write(structuredLog("warn", "owner_ops.no_owner_block", { effect: "OWNER_OPERATIONS_ENABLED is 1 but the profile has no valid owner block: there is no owner surface to mount the operations routes on" }));
    return false;
  }
  if (enabled) write(structuredLog("info", "owner_ops.enabled", {}));
  else if (raw !== null && raw !== "") write(structuredLog("warn", "owner_ops.not_enabled", { effect: "OWNER_OPERATIONS_ENABLED is set but is not exactly 1: the operations routes are not mounted" }));
  return enabled;
}

export interface OwnerOpsDeps {
  /** What a retry needs (the admin route's own): absent, retry answers 503 PLANNER_NOT_CONFIGURED, as the admin route does. */
  planner?: { approvalTtlSeconds: number; operatorChatId?: string | undefined };
  /** Tells a running site its switches changed, after the row is committed. Best effort, never awaited, never changes the answer. */
  kick?: (tripId: string | null) => void;
  /** The control plane's own build revision (KINERARY_REV). Anything that is not a plain hex revision is shown as unknown. */
  revision?: string | undefined;
}

// ── The statuses (shared with the admin routes in app.ts) ───────────────────────────────────────────────────────────────────────

/** The admin retry route's mapping of a refusal to a status; the owner route uses the same function. */
export const retryRefusalStatus = (reason: string): number =>
  reason === "TRIP_NOT_FOUND" ? 404 : reason === "NO_COMPATIBLE_RELEASE" || reason === "ORGANIZER_NOT_ON_ROSTER" ? 422 : 409;
/** Suspend and resume refuse with 404 for an unknown trip and 409 for everything else. */
export const suspendRefusalStatus = (reason: string): number => (reason === "TRIP_NOT_FOUND" ? 404 : 409);
export const resumeRefusalStatus = suspendRefusalStatus;
export const FEATURE_SWITCH_STATUS: Record<SetFeatureSwitchFailure, number> = {
  UNKNOWN_SWITCH: 422,
  INVALID_REQUEST: 400,
  TRIP_REQUIRED: 400,
  TRIP_NOT_FOUND: 404,
  TRIP_IN_USE: 409,
  LIVE_REQUIRED: 409,
};
export interface RetrySuccess { planId: string; planDigest: string; releaseId: string; jobId: string; supersededPlanId: string | null }
/** The 201 body of a retry, whichever door. */
export const retrySuccessBody = (r: RetrySuccess): RetrySuccess => ({
  planId: r.planId, planDigest: r.planDigest, releaseId: r.releaseId, jobId: r.jobId, supersededPlanId: r.supersededPlanId,
});

// ── Pure helpers ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const TRIP_ID_SHAPE = /^[a-z]{2,12}_[A-Za-z0-9]{8,64}$/;
const SIGNUP_ID_SHAPE = /^[a-z]{2,12}_[A-Za-z0-9]{8,64}$/;
/** The lifecycle states `retryProvision` accepts (planner.ts `RETRYABLE_STATES`, not exported). Advice for the page only: the wrapped function decides again, and a test pins this list to it. */
export const RETRY_ADVICE_STATES: readonly string[] = ["intake_confirmed", "planned", "provisioning_approved", "provisioning", "ready_private"];
/** Body keys that name a scope, a trip or "everything": refused outright on the switch route. */
const SCOPE_KEYS = new Set(["scope", "all", "allTrips", "all_trips", "alltrips", "newTrips", "new_trips", "newtrips", "trip", "tripId", "trip_id", "trips", "slug"]);
const SWITCH_BODY_KEYS = new Set(["switch", "on", "live"]);

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
/** True when the body is absent or an object whose keys are all in `allowed` (a body with nothing to say may be `{}`). */
const bodyHasOnly = (body: unknown, allowed: ReadonlySet<string>): boolean =>
  body === undefined || body === null || (isPlainObject(body) && Object.keys(body).every((k) => allowed.has(k)));
const parseTime = (raw: unknown): Date | undefined | "bad" => {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || raw.length === 0) return "bad";
  const d = new Date(raw);
  // A year Postgres would refuse (JavaScript accepts -100000) is a bad request, not a failure.
  return Number.isNaN(d.getTime()) || d.getUTCFullYear() < 2000 || d.getUTCFullYear() > 2100 ? "bad" : d;
};
const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);
const revisionOf = (raw: string | undefined): string | null => (/^[0-9a-f]{7,40}$/.test(raw ?? "") ? raw! : null);

export interface LastRollout { id: string; fromReleaseId: string | null; toReleaseId: string; result: string; failedStep: string | null; startedAt: string; finishedAt: string | null }

// ── Routes ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface OwnerOpsContext {
  scope: FastifyInstance;
  db: pg.Pool;
  deps: OwnerOpsDeps;
  guard: Guard;
  audit: (action: OwnerAuditAction, ownerId: string | null, target: string, evidence?: Record<string, string | boolean | number>) => Promise<void>;
  now: () => number;
  log: (line: string) => void;
}

export function registerOwnerOpsRoutes(ctx: OwnerOpsContext): void {
  const { scope, db, deps, guard, audit, now, log } = ctx;
  const via = (who: Who) => ({ via: who.via, ...(who.keyId ? { keyRef: who.keyId } : {}) });
  const unavailable = (reply: FastifyReply, error: unknown) => {
    log(structuredLog("error", "owner.ops_failed", { code: typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : "unknown" }));
    return reply.code(500).send({ error: "unavailable" });
  };
  const tripParam = (request: FastifyRequest): string => String((request.params as { id?: unknown } | undefined)?.id ?? "");
  // The audit trail cannot be edited, so an id is written only when it named something real: a caller-chosen string that matched no
  // trip is recorded as `not_found`, never as itself (boundary review 2026-12-26).
  const auditTarget = (id: string, outcome?: string): string => (outcome === "TRIP_NOT_FOUND" ? "not_found" : TRIP_ID_SHAPE.test(id) ? id : "invalid_id");

  // ── Reads ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  scope.get("/v1/owner/ops/signups", async (request, reply) => {
    const who = await guard(request, reply, "read", false);
    if (!who) return reply;
    const q = (request.query ?? {}) as Record<string, unknown>;
    const since = parseTime(q.since); const until = parseTime(q.until);
    if (since === "bad" || until === "bad") return reply.code(400).send({ error: "INVALID_REQUEST" });
    try {
      const at = now();
      const [pending, decided, funnel] = await Promise.all([
        // What the Telegram approval message shows (adapters/telegram.ts `sendApprovalRequest`): the applicant's name, the trip name they asked
        // for, and when the buttons expire. The trip name asked for is not stored anywhere (it is only in that message), so it is not here.
        db.query<{ id: string; created_at: Date; action_expires_at: Date | null; display_name: string }>(
          `SELECT r.id, r.created_at, r.action_expires_at, u.display_name
             FROM control_plane.signup_approval_requests r JOIN control_plane.users u ON u.id = r.user_id
            WHERE r.state = 'pending' ORDER BY r.created_at, r.id LIMIT 100`,
        ),
        db.query<{ id: string; state: string; decided_at: Date | null; by_owner: boolean }>(
          `SELECT r.id, r.state, r.decided_at,
                  EXISTS (SELECT 1 FROM control_plane.audit_events a
                           WHERE a.action = 'owner.ops.signup_decide' AND a.target_ref = r.id AND a.evidence->>'outcome' IN ('approved', 'rejected')) AS by_owner
             FROM control_plane.signup_approval_requests r
            WHERE r.state <> 'pending' ORDER BY r.decided_at DESC NULLS LAST, r.id LIMIT 20`,
        ),
        getFunnelSummary(db, { ...(since ? { since } : {}), ...(until ? { until } : {}) }),
      ]);
      await audit("owner.read.ops", who.owner.id, "signups", via(who));
      return {
        pending: pending.rows.map((r) => ({
          id: r.id, requestedAt: r.created_at.toISOString(), displayName: r.display_name,
          expiresAt: iso(r.action_expires_at), expired: r.action_expires_at !== null && r.action_expires_at.getTime() < at,
        })),
        funnel,
        decided: decided.rows.map((r) => ({ id: r.id, state: r.state, decidedAt: iso(r.decided_at), by: r.by_owner ? "owner" : null })),
      };
    } catch (error) { return unavailable(reply, error); }
  });

  scope.get("/v1/owner/ops/failures", async (request, reply) => {
    const who = await guard(request, reply, "read", false);
    if (!who) return reply;
    const since = parseTime(((request.query ?? {}) as Record<string, unknown>).since);
    if (since === "bad") return reply.code(400).send({ error: "INVALID_REQUEST" });
    try {
      const [failures, jobs] = await Promise.all([
        listRedactedFailures(db, since ? { since } : {}),
        // No function does this for the owner: the same grouping `getDailyReport` makes, over jobs last changed since `since` (all jobs without it).
        db.query<{ job_type: string; state: string; n: string }>(
          `SELECT job_type, state, count(*)::text AS n FROM control_plane.jobs
            WHERE ($1::timestamptz IS NULL OR updated_at >= $1) GROUP BY job_type, state ORDER BY job_type, state`,
          [since ?? null],
        ),
      ]);
      await audit("owner.read.ops", who.owner.id, "failures", via(who));
      const byTypeAndState: JobsByTypeAndState[] = jobs.rows.map((r) => ({ jobType: r.job_type, state: r.state, count: Number(r.n) }));
      return { failures, jobs: { byTypeAndState } };
    } catch (error) { return unavailable(reply, error); }
  });

  scope.get("/v1/owner/ops/releases", async (request, reply) => {
    const who = await guard(request, reply, "read", false);
    if (!who) return reply;
    try {
      const [releases, trips] = await Promise.all([
        listReleasesForAdmin(db),
        db.query<RolloutJoin & { id: string; slug: string; current_release_id: string | null; previous_release_id: string | null }>(
          `SELECT t.id, t.slug, t.current_release_id, t.previous_release_id,
                  x.id AS rollout_id, x.from_release_id, x.to_release_id, x.result, x.failed_step, x.started_at, x.finished_at
             FROM control_plane.trips t
             LEFT JOIN LATERAL (SELECT * FROM control_plane.trip_rollouts r WHERE r.trip_id = t.id ORDER BY r.started_at DESC, r.id DESC LIMIT 1) x ON true
            WHERE t.slug NOT LIKE $1 AND (t.current_release_id IS NOT NULL OR t.previous_release_id IS NOT NULL OR x.id IS NOT NULL)
            ORDER BY t.slug LIMIT 500`,
          [`${RETIRED_SLUG_PREFIX}%`],
        ),
      ]);
      await audit("owner.read.ops", who.owner.id, "releases", via(who));
      return {
        controlPlane: { commit: revisionOf(deps.revision) },
        releases,
        trips: trips.rows.map((r) => ({ tripId: r.id, slug: r.slug, releaseId: r.current_release_id, previousReleaseId: r.previous_release_id, lastRollout: rolloutOf(r) })),
      };
    } catch (error) { return unavailable(reply, error); }
  });

  scope.get("/v1/owner/ops/trips/:id", async (request, reply) => {
    const who = await guard(request, reply, "read", false);
    if (!who) return reply;
    const tripId = tripParam(request);
    if (!TRIP_ID_SHAPE.test(tripId)) return reply.code(404).send({ error: "TRIP_NOT_FOUND" });
    try {
      const trip = await db.query<RolloutJoin & {
        id: string; slug: string; lifecycle_state: string; suspended_at: Date | null; suspended_reason: string | null;
        current_release_id: string | null; previous_release_id: string | null;
      }>(
        `SELECT t.id, t.slug, t.lifecycle_state, t.suspended_at, t.suspended_reason, t.current_release_id, t.previous_release_id,
                x.id AS rollout_id, x.from_release_id, x.to_release_id, x.result, x.failed_step, x.started_at, x.finished_at
           FROM control_plane.trips t
           LEFT JOIN LATERAL (SELECT * FROM control_plane.trip_rollouts r WHERE r.trip_id = t.id ORDER BY r.started_at DESC, r.id DESC LIMIT 1) x ON true
          WHERE t.id = $1`,
        [tripId],
      );
      const t = trip.rows[0];
      if (!t) return reply.code(404).send({ error: "TRIP_NOT_FOUND" });
      const [companion, switches] = await Promise.all([readCompanionStatus(db, tripId, new Date(now())), describeFeatureSwitches(db, tripId)]);
      await audit("owner.read.ops", who.owner.id, `trip:${tripId}`, via(who));
      const suspended = t.suspended_at !== null;
      return {
        tripId, slug: t.slug, state: t.lifecycle_state, suspended,
        // `suspended_reason` outlives a resume (migration 20261003060350): it is shown only while the trip is suspended.
        suspension: suspended ? { reason: t.suspended_reason, at: t.suspended_at!.toISOString() } : null,
        release: { currentReleaseId: t.current_release_id, previousReleaseId: t.previous_release_id, lastRollout: rolloutOf(t) },
        companion,
        can: {
          // A suspended trip is resumed first: building a site for it would only produce one nobody may use.
          retry: deps.planner !== undefined && !suspended && !t.slug.startsWith(RETIRED_SLUG_PREFIX) && RETRY_ADVICE_STATES.includes(t.lifecycle_state),
          suspend: !suspended,
          resume: suspended,
        },
        switches,
      };
    } catch (error) { return unavailable(reply, error); }
  });

  // ── Actions ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  scope.post("/v1/owner/ops/signups/:id/decide", async (request, reply) => {
    const who = await guard(request, reply, "act", true);
    if (!who) return reply;
    const requestId = String((request.params as { id?: unknown } | undefined)?.id ?? "");
    if (!bodyHasOnly(request.body, new Set(["decision"]))) return reply.code(400).send({ error: "INVALID_REQUEST" });
    const decision = (request.body as { decision?: unknown } | null | undefined)?.decision;
    if (decision !== "approve" && decision !== "reject") return reply.code(400).send({ error: "INVALID_DECISION" });
    let target = SIGNUP_ID_SHAPE.test(requestId) ? requestId : "invalid_id";
    let result: Awaited<ReturnType<typeof decideSignupRequest>>;
    try {
      // The page approves only what the Telegram buttons could still approve: a request whose time has run out, or whose person's
      // account is deleted or suspended, may be rejected (which clears it) and never approved. Approving one would hand a trip to
      // someone who has since asked again, or who is gone (boundary review 2026-12-26).
      if (decision === "approve" && SIGNUP_ID_SHAPE.test(requestId)) {
        const stale = await db.query<{ expired: boolean; gone: boolean }>(
          `SELECT (r.action_expires_at IS NOT NULL AND r.action_expires_at < now()) AS expired, (u.status IN ('deleted', 'suspended')) AS gone
             FROM control_plane.signup_approval_requests r JOIN control_plane.users u ON u.id = r.user_id
            WHERE r.id = $1 AND r.state = 'pending'`, [requestId]);
        const row = stale.rows[0];
        if (row && (row.expired || row.gone)) {
          const code = row.gone ? "ACCOUNT_NOT_ACTIVE" : "REQUEST_EXPIRED";
          await audit("owner.ops.signup_decide", who.owner.id, target, { ...via(who), decision, outcome: code.toLowerCase() });
          return reply.code(409).send({ error: code });
        }
      }
      result = SIGNUP_ID_SHAPE.test(requestId) ? await decideSignupRequest(db, requestId, decision) : { outcome: "error", reason: "REQUEST_NOT_FOUND" };
    } catch (error) {
      await audit("owner.ops.signup_decide", who.owner.id, target, { ...via(who), decision, outcome: "unavailable" });
      return unavailable(reply, error);
    }
    const outcome = result.outcome === "error" ? "request_not_found" : result.outcome;
    if (result.outcome === "error") target = "not_found";
    await audit("owner.ops.signup_decide", who.owner.id, target, { ...via(who), decision, outcome });
    if (result.outcome === "error") return reply.code(404).send({ error: "REQUEST_NOT_FOUND" });
    if (result.outcome === "already_decided") return reply.code(409).send({ error: "ALREADY_DECIDED" });
    if (result.outcome === "approved") return { id: requestId, state: "approved", tripId: result.tripId };
    return { id: requestId, state: "rejected" };
  });

  scope.post("/v1/owner/ops/trips/:id/retry", async (request, reply) => {
    const who = await guard(request, reply, "act", true);
    if (!who) return reply;
    if (!bodyHasOnly(request.body, new Set())) return reply.code(400).send({ error: "INVALID_REQUEST" });
    if (!deps.planner) return reply.code(503).send({ error: "PLANNER_NOT_CONFIGURED" });
    const tripId = tripParam(request);
    try {
      const result = await retryTripViaAdmin(db, tripId, deps.planner.approvalTtlSeconds, deps.planner.operatorChatId);
      await audit("owner.ops.retry", who.owner.id, auditTarget(tripId, result.ok ? "ok" : result.reason), { ...via(who), outcome: result.ok ? "ok" : result.reason });
      if (!result.ok) return reply.code(retryRefusalStatus(result.reason)).send({ error: result.reason });
      return reply.code(201).send(retrySuccessBody(result));
    } catch (error) {
      await audit("owner.ops.retry", who.owner.id, auditTarget(tripId), { ...via(who), outcome: "unavailable" });
      return unavailable(reply, error);
    }
  });

  scope.post("/v1/owner/ops/trips/:id/suspend", async (request, reply) => {
    const who = await guard(request, reply, "act", true);
    if (!who) return reply;
    if (!bodyHasOnly(request.body, new Set(["reason"]))) return reply.code(400).send({ error: "INVALID_REQUEST" });
    // The admin route's own rule, before the database is touched: the reason is the authorisation story of this action.
    const validated = validateSuspendReason((request.body as { reason?: unknown } | null | undefined)?.reason);
    if (!validated.ok) return reply.code(400).send({ error: validated.error });
    const tripId = tripParam(request);
    try {
      const result = await suspendTrip(db, tripId, validated.reason);
      await audit("owner.ops.suspend", who.owner.id, auditTarget(tripId, result.ok ? "ok" : result.reason), { ...via(who), outcome: result.ok ? "ok" : result.reason });
      if (!result.ok) return reply.code(suspendRefusalStatus(result.reason)).send({ error: result.reason });
      return { tripId: result.tripId, suspendedAt: result.suspendedAt };
    } catch (error) {
      await audit("owner.ops.suspend", who.owner.id, auditTarget(tripId), { ...via(who), outcome: "unavailable" });
      return unavailable(reply, error);
    }
  });

  scope.post("/v1/owner/ops/trips/:id/resume", async (request, reply) => {
    const who = await guard(request, reply, "act", true);
    if (!who) return reply;
    if (!bodyHasOnly(request.body, new Set())) return reply.code(400).send({ error: "INVALID_REQUEST" });
    const tripId = tripParam(request);
    try {
      const result = await resumeTrip(db, tripId);
      await audit("owner.ops.resume", who.owner.id, auditTarget(tripId, result.ok ? "ok" : result.reason), { ...via(who), outcome: result.ok ? "ok" : result.reason });
      if (!result.ok) return reply.code(resumeRefusalStatus(result.reason)).send({ error: result.reason });
      return { tripId: result.tripId, reapprovalNeeded: result.reapprovalNeeded };
    } catch (error) {
      await audit("owner.ops.resume", who.owner.id, auditTarget(tripId), { ...via(who), outcome: "unavailable" });
      return unavailable(reply, error);
    }
  });

  scope.post("/v1/owner/ops/trips/:id/switches", async (request, reply) => {
    const who = await guard(request, reply, "act", true);
    if (!who) return reply;
    const body = request.body;
    if (!isPlainObject(body)) return reply.code(400).send({ error: "INVALID_REQUEST" });
    // AC-29. Refused, never ignored: a body that names a scope, a trip or "all" is not a request this route can honour, and one that was
    // quietly cut down to "this trip" would hide that the caller meant something else.
    const keys = Object.keys(body);
    if (keys.some((k) => SCOPE_KEYS.has(k))) return reply.code(400).send({ error: "SCOPE_NOT_ALLOWED" });
    if (!keys.every((k) => SWITCH_BODY_KEYS.has(k))) return reply.code(400).send({ error: "INVALID_REQUEST" });
    const tripId = tripParam(request);
    // The trip is named by its id in the URL, never by a slug (`setFeatureSwitch` would resolve either): a shape that is not an id is no trip.
    if (!TRIP_ID_SHAPE.test(tripId)) return reply.code(404).send({ error: "TRIP_NOT_FOUND" });
    const name = typeof body.switch === "string" && listFeatureSwitches().some((s) => s.name === body.switch) ? (body.switch as string) : null;
    const evidenceOf = (outcome: string) => ({
      ...via(who), outcome, ...(name ? { switch: name } : {}), ...(typeof body.on === "boolean" ? { enabled: body.on } : {}), live: body.live === true,
    });
    try {
      const result = await setFeatureSwitch(db, {
        switch: body.switch as string,
        enabled: body.on as boolean,
        scope: "trip",
        trip: tripId,
        live: body.live as boolean | undefined,
        by: `owner:${who.owner.id}`,
      });
      await audit("owner.ops.switch", who.owner.id, auditTarget(tripId, result.ok ? "ok" : result.reason), evidenceOf(result.ok ? "ok" : result.reason));
      if (!result.ok) return reply.code(FEATURE_SWITCH_STATUS[result.reason]).send({ error: result.reason, message: result.message });
      // The row is committed: tell the running site now rather than at the next scheduled push. Never allowed to change this answer.
      try { deps.kick?.(result.tripId); } catch { /* the dashboard write stands */ }
      return { switch: result.switch, scope: result.scope, tripId: result.tripId, previous: result.previous, enabled: result.enabled, effectiveFrom: result.effectiveFrom };
    } catch (error) {
      await audit("owner.ops.switch", who.owner.id, auditTarget(tripId), evidenceOf("unavailable"));
      return unavailable(reply, error);
    }
  });
}

interface RolloutJoin {
  rollout_id: string | null; from_release_id: string | null; to_release_id: string | null; result: string | null;
  failed_step: string | null; started_at: Date | null; finished_at: Date | null;
}
/** The trip's newest rollout, without its actor or steps. */
function rolloutOf(r: RolloutJoin): LastRollout | null {
  if (!r.rollout_id || !r.to_release_id || !r.result || !r.started_at) return null;
  return {
    id: r.rollout_id, fromReleaseId: r.from_release_id, toReleaseId: r.to_release_id, result: r.result,
    failedStep: r.failed_step, startedAt: r.started_at.toISOString(), finishedAt: iso(r.finished_at),
  };
}
