import { randomBytes } from "node:crypto";
import Fastify from "fastify";
import type pg from "pg";
import type { ArchitectureProfile } from "./config.js";
import { resolveTelegramCallbackRef, answerTelegramCallbackQuery } from "./adapters/telegram.js";
import { issueEnrollment, verifyEnrollmentToken, type EnrollmentConfig } from "./enrollment.js";
import { tripNotRemovedSql } from "./trip-retirement.js";
import { digestTelegramId, verifyTelegramLogin, verifyTelegramWebhookSecret } from "./identity.js";
import {
  startSession, getSession, submitAnswer, confirmIntake, getSessionStatus,
  consularContactsFor, saveConsularContacts, saveSourceDocument,
  getSessionForAgent, submitAnswerForAgent, resolveChatFromOpenTurn,
  nominateQuestionForChat,
  sayForChat, setFinishRequestedForChat, setLanguageForChat, INTAKE_QUESTIONS,
} from "./interview.js";
import { isInterpretPath } from "./interpret.js";
import { saveDeferredVenueLinks } from "./venue-links.js";
import { correctIntake } from "./intake-correction.js";
import { issueApproval } from "./plan-approval.js";
import { inviteOrganizer, previewInvitation } from "./organizer-invite.js";
import { executeClear, previewClear } from "./trip-clear.js";
import {
  JOB_STATES,
  JOB_TYPES,
  getDailyReport,
  getFunnelSummary,
  isValidReportDate,
  listAuditEvents,
  listJobs,
  listRedactedFailures,
  listReleasesForAdmin,
  recordAdminRead,
  type JobState,
  type JobType,
} from "./admin-dashboard.js";
import { resumeTrip, retryTripViaAdmin, suspendTrip, validateSuspendReason } from "./admin-mutations.js";
import { createOrVerifyPasswordIdentity, verifyPasswordLogin, resolveWebAuth } from "./password-identity.js";
import { generatePlan, getPlan, listAvailableReleases, retryProvision } from "./planner.js";
import { structuredLog } from "./redaction.js";
import { registerPortalRoutes, type PortalDependencies } from "./portal.js";
import { registerOwnerRoutes, type OwnerDependencies } from "./owner-routes.js";
import { FEATURE_SWITCH_STATUS, resumeRefusalStatus, retryRefusalStatus, retrySuccessBody, suspendRefusalStatus } from "./owner-ops.js";
import { ingestHermesToolOutcomes } from "./hermes-ingest.js";
import { timingSafeKeyMatch } from "./secure-compare.js";
import { createKeyAttemptLimiter } from "./key-attempt-limiter.js";
import { reportInterviewUsage } from "./interview-usage.js";
import type { UsageLedger } from "./usage-ledger.js";
import { describeFeatureSwitches, findTrip, listFeatureSwitches, setFeatureSwitch } from "./feature-switches.js";
import {
  startSignup,
  processApprovalCallback,
  getSignupStatus,
  getTripForMember,
  type NotificationAdapter,
  type SignupConfig,
} from "./signup.js";

export interface SignupDependencies {
  db: pg.Pool;
  /** Resolved values from the architecture profile's signup block. */
  config: SignupConfig;
  /** Resolved bot token for Telegram login verification. */
  botToken: string;
  /** Resolved secret registered with Telegram's setWebhook secret_token param. */
  webhookSecret: string;
  notification: NotificationAdapter;
}

export interface InterviewDependencies {
  db: pg.Pool;
  config: EnrollmentConfig;
  /** The owner's cost ledger (usage-ledger.ts), when this process records one: what the interview sidecar's reports are written to. It is a ledger of its OWN (its own small queue), so sidecar traffic cannot crowd out any other writer. */
  usageLedger?: UsageLedger;
}

export interface PlannerDependencies {
  db: pg.Pool;
  config: {
    approvalTtlSeconds: number;
    /**
     * Raw Telegram chat id the operator's provisioning notifications are sent
     * to — the same chat as the signup super-admin DM. Optional: absent means
     * approvals still work and simply enqueue no operator notification.
     */
    operatorChatId?: string;
  };
}

export interface ProvisionerDependencies {
  db: pg.Pool;
}

export interface ChatRoutingDependencies {
  db: pg.Pool;
  /** Shared secret Hermes's gateway presents as X-API-Key. Same trust tier as INTERVIEW_MCP_KEY. */
  apiKey: string;
}

/**
 * The interviewer agent's entry into an interview the ROUTER started.
 *
 * Separate from `interview` because the credential is different in kind: the
 * interview routes take the organizer's own session token, while these take a
 * service key held by the MCP sidecar, and the interview they act on is named
 * by chat rather than carried by the token.
 */
export interface InterviewAgentDependencies {
  db: pg.Pool;
  /** Presented as X-API-Key. Same trust tier as INTERVIEW_MCP_KEY. */
  apiKey: string;
}

/**
 * The operator's own routes: things a person does ABOUT an organizer rather
 * than as one.
 *
 * Its own key, and not the interview agent's, because the two are different
 * kinds of power. The interview-agent key writes inside a conversation that
 * already exists and that a person started; this one creates a trip and an
 * interview link for an address nobody here has ever heard from. Sharing a
 * credential between them would mean the sidecar that answers interview
 * questions could also mint invitations.
 *
 * Absent by default. A deployment that does not set the key does not have these
 * routes at all, which is the state every deployment is in until someone
 * decides otherwise.
 */
export interface OperatorDependencies {
  db: pg.Pool;
  /** Presented as X-API-Key. Held by the operator tool on the control-plane host, nowhere else. */
  apiKey: string;
  /** Seconds an issued interview link stays valid — the same TTL the organizer's own request gets. */
  enrollmentTtlSeconds: number;
  /** Fallback Telegram handle when the caller does not name one. */
  botUsername?: string | null;
}

/**
 * The super-admin dashboard's routes (Sprint 6 slice 1 + slice 2,
 * docs/sprint6-tracks.md decision 23): jobs, funnel, versions, redacted
 * failures, audit and the report read for every trip, not one; retry and
 * suspend/resume mutate any trip. One key gates both — read a quiet operator
 * dashboard, or take a mutating action with a required, audited reason — by
 * deliberate choice (2026-10-03): this deployment has exactly one trusted
 * operator, the dashboard already sits behind an operator allow-list page,
 * and suspend/resume already refuse a blank reason, so a second key would add
 * a secret to hold without changing who can act. Revisit if a second operator
 * is ever added.
 *
 * A DISTINCT key from the operator's, on the same reasoning `OperatorDependencies`
 * already states for why it does not share the interview agent's: these are
 * different kinds of power. The operator key mints trips and invitations for
 * addresses that have never contacted this deployment; this key reads every
 * trip's jobs, funnel activity and audit trail at once and can suspend or
 * retry any of them — the one key in this codebase with fleet-wide reach.
 * Sharing either key with this one would make a leak of the smaller power
 * also a leak of the larger one.
 *
 * Absent by default, like every optional block here: a deployment that has
 * not set CONTROL_PLANE_ADMIN_KEY has none of `/v1/admin/*` at all.
 */
export interface AdminDependencies {
  db: pg.Pool;
  /** Presented as X-API-Key. Held by the operator's dashboard tooling, nowhere else. */
  apiKey: string;
}

/**
 * The Hermes tool-outcome ingest route (the slice #177/#326 named as still
 * missing: an assistant-side fact the relay can never observe itself).
 *
 * A DISTINCT key from every other one here, for the same reason
 * `AdminDependencies` and `OperatorDependencies` each give for not sharing
 * theirs: a trip's own `HERMES_API_KEY` (server/server.js) is scoped to
 * that one trip's SITE — reading/writing its photos, bookings, plan — and
 * reusing it here would let anyone holding one trip's site key write
 * analytics rows claiming to be a DIFFERENT trip's companion. This key
 * authorizes exactly one thing: "I am some trip's Hermes plugin, reporting
 * one of its own tool calls" — the request still names no trip id (see
 * `hermes-ingest.ts`); the key only gets a caller past the door, never past
 * the profile → trip resolution.
 *
 * Absent by default, like every optional block here: a deployment that has
 * not set ASSISTANT_EVENTS_INGEST_KEY gets a 503 from this route, never a
 * 401 that would at least confirm the route exists to brute-force against.
 */
export interface AssistantEventsIngestDependencies {
  db: pg.Pool;
  /** Presented as X-API-Key. Held by the Hermes plugin's own env, nowhere else. */
  apiKey: string;
}

export interface AppDependencies {
  readiness?: () => Promise<Record<string, unknown>>;
  /** The git revision this container was built from (the release's KINERARY_REV), served by GET /v1/version. Anything that is not
   *  a plain hex revision is treated as unknown, because the value comes from an environment variable and the route is public. */
  revision?: string;
  close?: () => Promise<void>;
  log?: (line: string) => void;
  /** Optional: mount signup routes. Absent in Sprint 0 deployments and unit tests. */
  signup?: SignupDependencies;
  /** Optional: mount enrollment + interview routes (Sprint 2+). */
  interview?: InterviewDependencies;
  /** Optional: mount planner + approval routes (Sprint 3+). */
  planner?: PlannerDependencies;
  /** Optional: mount intake correction route (Sprint 4+). */
  provisioner?: ProvisionerDependencies;
  /** Optional: mount the internal chat-routing lookup Hermes's gateway calls. */
  chatRouting?: ChatRoutingDependencies;
  /** Optional: mount the organizer web portal routes. */
  portal?: PortalDependencies;
  /** Optional: mount the interviewer agent's chat-addressed interview routes. */
  interviewAgent?: InterviewAgentDependencies;
  /** Optional: mount the operator's invitation routes. Off unless a key is set. */
  operator?: OperatorDependencies;
  /** Optional: mount the super-admin dashboard's routes (read, and slice 2's retry/suspend/resume mutations). Off unless a key is set. */
  admin?: AdminDependencies;
  /** Optional: mount the Hermes tool-outcome ingest route. Off unless a key is set. */
  assistantEventsIngest?: AssistantEventsIngestDependencies;
  /** Optional: mount the owner dashboard's `/v1/owner/*` routes (owner-routes.ts). Off unless the profile has an `owner` block. */
  owner?: OwnerDependencies;
  /**
   * Optional: told, without being waited for, that a feature switch changed (feature-push.ts): `null` means every trip. Absent in unit
   * tests and where the API has no gateway credentials; the scheduled push converges the sites either way.
   */
  featurePush?: { kick(tripId: string | null): void };
}

// A driver's message and stack routinely carry the connection string, so the
// only part of a failure worth logging is its SQLSTATE: a fixed five-character
// class code that cannot hold a credential.
function sqlstateOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
}

export function buildApp(profile: ArchitectureProfile, dependencies: AppDependencies = {}) {
  const log = dependencies.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  // `trustProxy` stays OFF unless the profile lists the proxies in front of this
  // API (public_api.trust_proxy): a header the caller can set must never name
  // the address the sign-in limiters count.
  const app = Fastify({ logger: false, trustProxy: profile.public_api.trust_proxy ?? false });

  // The shared admin key and the operator key: WRONG keys are limited per client address (key-attempt-limiter.ts; owner dashboard F8,
  // rule 6). One limiter per app and per key, so a wrong operator key never spends the admin key's budget. A missing or empty key is
  // the existing 401 and is not a guess, so it is not counted.
  //
  // The RIGHT key is never refused, blocked address or not (boundary review 2026-12-26, M1): several clients can share one address
  // behind a proxy, and a limit that also stopped the right key let anyone lock the administrator out with ten requests a minute. A
  // long random key is not found by guessing at any rate; what the limit buys is that a blocked address's wrong keys are answered 429
  // before any route runs.
  const adminKeyAttempts = createKeyAttemptLimiter();
  const operatorKeyAttempts = createKeyAttemptLimiter();
  function keyAttempt(limiter: ReturnType<typeof createKeyAttemptLimiter>, request: { ip?: string }, matches: boolean): boolean {
    if (matches) return true;
    const address = request.ip ?? "unknown";
    if (!limiter.isBlocked(address)) limiter.recordFailure(address);
    return false;
  }
  app.addHook("onRequest", async (request, reply) => {
    // The path as the router will see it (percent-encoding decoded), and the route's own pattern when there is one: a request that reaches an
    // admin route by an encoded spelling must not slip past a prefix test on the raw text.
    let path = request.url.split("?", 1)[0]!;
    try { path = decodeURIComponent(path); } catch { /* a path that does not decode matches no route */ }
    const pattern = request.routeOptions?.url ?? "";
    const under = (prefix: string) => path.startsWith(prefix) || pattern.startsWith(prefix);
    const admin = under("/v1/admin/");
    const limiter = admin ? adminKeyAttempts : under("/internal/operator/") ? operatorKeyAttempts : undefined;
    if (!limiter || !limiter.isBlocked(request.ip)) return undefined;
    const configured = admin ? dependencies.admin?.apiKey : dependencies.operator?.apiKey;
    const provided = request.headers["x-api-key"];
    if (configured && typeof provided === "string" && provided.length > 0 && timingSafeKeyMatch(provided, configured)) return undefined;
    return reply.code(429).header("retry-after", String(limiter.retryAfterSeconds(request.ip))).send({ error: "RATE_LIMITED" });
  });

  // The route list is collected from Fastify rather than written out by hand:
  // the hand-maintained version still advertised sprint 4 and listed none of
  // the portal routes months after they mounted. A list that is derived cannot
  // drift, and this endpoint has no other consumer to break.
  const mountedRoutes = new Set<string>();
  app.addHook("onRoute", (route) => {
    // The owner API is not advertised on the organizer host: this list is served by GET / to anyone (owner-routes.ts, host gate).
    if (route.path !== "/" && !route.path.startsWith("/v1/owner/")) mountedRoutes.add(route.path);
  });

  app.get("/", async () => ({
    service: "kinerary-control-plane",
    endpoints: [...mountedRoutes].sort(),
  }));

  app.get("/healthz", async () => ({ status: "ok", service: "control-plane-api" }));

  // Which commit is running, for the status board's production monitor. Public on purpose and as small as it can be: the commit of
  // a public repository, and no other field (no version string, host, build time or environment). It is under /v1/ because the
  // portal's nginx proxies only /v1/ to this API; /healthz is not reachable from outside.
  const revision = /^[0-9a-f]{7,40}$/.test(dependencies.revision ?? "") ? dependencies.revision! : null;
  app.get("/v1/version", async (_request, reply) => reply.header("cache-control", "no-store").send({ commit: revision }));

  app.get("/readyz", async (_request, reply) => {
    if (!dependencies.readiness) {
      log(structuredLog("error", "readiness.unconfigured", { safe_error_code: "READINESS_UNCONFIGURED" }));
      return reply.code(503).send({ status: "not_ready", reason: "readiness_unconfigured" });
    }
    try {
      const details = await dependencies.readiness();
      return { status: "ready", profile_version: profile.version, ...details };
    } catch (error) {
      log(structuredLog("error", "readiness.check_failed", {
        safe_error_code: "DATABASE_UNAVAILABLE",
        sqlstate: sqlstateOf(error),
      }));
      return reply.code(503).send({ status: "not_ready", reason: "database_unavailable" });
    }
  });

  // ── Sprint 1: Signup routes ─────────────────────────────────────────────────

  // POST /v1/signup — start or resume the signup approval flow.
  // Body: { telegram: <Telegram Login Widget data>, trip_name_request: string }
  //    or { password: { email, password }, trip_name_request: string } —
  //    stopgap path, see password-identity.ts's module doc.
  // Returns: { status, requestId? }
  app.post("/v1/signup", async (request, reply) => {
    if (dependencies.portal) return reply.code(410).send({ error: "TELEGRAM_WEB_AUTH_RETIRED" });
    if (!dependencies.signup) {
      return reply.code(503).send({ error: "SIGNUP_NOT_CONFIGURED" });
    }
    const { signup } = dependencies;

    const body = request.body as Record<string, unknown>;
    const telegramPayload = body?.telegram as Record<string, unknown> | undefined;
    const passwordPayload = body?.password as Record<string, unknown> | undefined;
    const tripNameRequest = body?.trip_name_request;

    if ((!telegramPayload && !passwordPayload) || typeof tripNameRequest !== "string" || tripNameRequest.length < 1 || tripNameRequest.length > 120) {
      return reply.code(400).send({ error: "INVALID_REQUEST" });
    }

    const loginResult = telegramPayload
      ? verifyTelegramLogin(telegramPayload, signup.botToken)
      : await createOrVerifyPasswordIdentity(signup.db, passwordPayload!);
    if (!loginResult.ok) {
      log(structuredLog("warn", "signup.login_rejected", { safe_error_code: loginResult.error }));
      return reply.code(401).send({ error: loginResult.error });
    }

    const result = await startSignup(
      signup.db,
      loginResult.identity,
      tripNameRequest,
      signup.config,
      signup.notification,
      log,
    );

    return reply.code(200).send(result);
  });

  // POST /v1/signup/callback — Telegram's webhook target, called directly by
  // Telegram when the super-admin clicks Approve or Reject. The signed action
  // token was embedded in the keyboard button's callback_data.
  //
  // The sender identity is NEVER taken from request-body input: it is derived
  // from callback_query.from.id on a request that first passes the
  // X-Telegram-Bot-Api-Secret-Token check. That header is only ever sent by
  // Telegram itself (configured via setWebhook's secret_token), and
  // digestTelegramId has no server-side key, so trusting a client-supplied
  // digest here would let anyone who obtains a valid action token approve or
  // reject requests directly.
  //
  // Body (Telegram Update object): { callback_query: { from: { id }, data } }
  app.post("/v1/signup/callback", async (request, reply) => {
    if (!dependencies.signup) {
      return reply.code(503).send({ error: "SIGNUP_NOT_CONFIGURED" });
    }
    const { signup } = dependencies;

    const secretHeader = (request.headers as Record<string, unknown>)["x-telegram-bot-api-secret-token"];
    if (!verifyTelegramWebhookSecret(secretHeader, signup.webhookSecret)) {
      log(structuredLog("warn", "signup.callback_webhook_unauthorized", { safe_error_code: "WEBHOOK_SECRET_INVALID" }));
      return reply.code(401).send({ error: "WEBHOOK_SECRET_INVALID" });
    }

    const body = request.body as Record<string, unknown>;
    const callbackQuery = body?.callback_query as Record<string, unknown> | undefined;
    const from = callbackQuery?.from as Record<string, unknown> | undefined;
    const callbackData = callbackQuery?.data;
    const callbackQueryId = callbackQuery?.id;
    const fromId = from?.id;

    if (
      !callbackQuery
      || typeof callbackData !== "string"
      || typeof callbackQueryId !== "string"
      || (typeof fromId !== "number" && typeof fromId !== "string")
    ) {
      return reply.code(400).send({ error: "INVALID_REQUEST" });
    }

    // A real Telegram button only ever carries a short callback_data ref
    // (see db/migrations/0014 — the actual signed token is too long for
    // Telegram's 64-byte limit and never appears in the request at all).
    // Resolving it back to the real token here is a pure transport-layer
    // expansion; verifyApprovalAction below still does the exact same HMAC
    // and expiry check it always has, on the exact same token shape.
    //
    // Existing tests that hand this route a raw signed token directly
    // (bypassing an actual Telegram round trip) keep working unmodified: a
    // full token never matches a stored ref, so resolution falls through
    // and the value is used as-is, same as before this indirection existed.
    const resolvedToken = await resolveTelegramCallbackRef(signup.db, callbackData) ?? callbackData;

    const senderDigest = digestTelegramId(String(fromId));

    const result = await processApprovalCallback(
      signup.db,
      resolvedToken,
      senderDigest,
      signup.config,
    );

    // Best-effort: Telegram shows a loading spinner on the tapped button
    // until this is called. A failure here must never mask the real
    // approve/reject outcome already computed above.
    void answerTelegramCallbackQuery(
      signup.botToken,
      callbackQueryId,
      result.outcome === "approved" ? "Approved"
        : result.outcome === "rejected" ? "Rejected"
        : result.outcome === "already_decided" ? "Already decided"
        : "Could not process this action",
      log,
    );

    if (result.outcome === "error") {
      const status = result.reason === "WRONG_SENDER" ? 403
        : result.reason === "REQUEST_NOT_FOUND" ? 404
        : 400;
      log(structuredLog("warn", "signup.callback_rejected", { safe_error_code: result.reason }));
      return reply.code(status).send({ error: result.reason });
    }

    return reply.code(200).send(result);
  });

  // GET /v1/signup/status — re-authenticate to poll status.
  // Query: ?telegram=<base64url-encoded-json> or ?password=<base64url-encoded-json>
  app.get("/v1/signup/status", async (request, reply) => {
    if (!dependencies.signup) {
      return reply.code(503).send({ error: "SIGNUP_NOT_CONFIGURED" });
    }
    const query = request.query as Record<string, unknown>;
    const telegramRaw = query?.telegram;
    const passwordRaw = query?.password;
    if (typeof telegramRaw !== "string" && typeof passwordRaw !== "string") {
      return reply.code(400).send({ error: "INVALID_REQUEST" });
    }
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(Buffer.from((telegramRaw ?? passwordRaw) as string, "base64url").toString()) as Record<string, unknown>;
    } catch {
      return reply.code(400).send({ error: "INVALID_REQUEST" });
    }

    const loginResult = typeof telegramRaw === "string"
      ? verifyTelegramLogin(payload, dependencies.signup.botToken)
      : await verifyPasswordLogin(dependencies.signup.db, payload);
    if (!loginResult.ok) {
      return reply.code(401).send({ error: loginResult.error });
    }

    const result = await getSignupStatus(
      dependencies.signup.db,
      loginResult.identity.provider,
      loginResult.identity.providerSubjectDigest,
    );
    return reply.code(200).send(result);
  });

  // GET /v1/trips/:id — read a trip the authenticated user is a member of.
  // Header: X-Telegram-Login or X-Portal-Password-Login (base64url JSON)
  if (!dependencies.portal) app.get("/v1/trips/:id", async (request, reply) => {
    if (!dependencies.signup) {
      return reply.code(503).send({ error: "SIGNUP_NOT_CONFIGURED" });
    }
    const params = request.params as Record<string, unknown>;
    const tripId = params?.id;
    if (typeof tripId !== "string") {
      return reply.code(400).send({ error: "INVALID_REQUEST" });
    }

    const loginResult = await resolveWebAuth(
      request.headers as Record<string, unknown>, dependencies.signup.db, verifyTelegramLogin, dependencies.signup.botToken,
    );
    if (!loginResult.ok) {
      return reply.code(401).send({ error: loginResult.error });
    }

    const trip = await getTripForMember(
      dependencies.signup.db,
      tripId,
      loginResult.identity.provider,
      loginResult.identity.providerSubjectDigest,
    );
    if (!trip) {
      // Return 404 for both "not found" and "not a member" — don't distinguish
      return reply.code(404).send({ error: "NOT_FOUND" });
    }
    return reply.code(200).send(trip);
  });

  // ── Sprint 2: Enrollment + Interview routes ───────────────────────────────

  // ── Sprint 2: Enrollment + Interview routes ───────────────────────────────

  // POST /v1/trips/:id/enrollment — issue an enrollment link for the trip owner.
  // The organizer sends this link to the Hermes interviewer to start the interview.
  // Header: X-Telegram-Login or X-Portal-Password-Login (base64url JSON)
  app.post("/v1/trips/:id/enrollment", async (request, reply) => {
    if (!dependencies.interview || !dependencies.signup) {
      return reply.code(503).send({ error: "INTERVIEW_NOT_CONFIGURED" });
    }
    const { interview, signup } = dependencies;
    const params = request.params as Record<string, unknown>;
    const tripId = params?.id;
    if (typeof tripId !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });

    // Authenticate and resolve the internal user id.
    const loginResult = await resolveWebAuth(request.headers as Record<string, unknown>, signup.db, verifyTelegramLogin, signup.botToken);
    if (!loginResult.ok) return reply.code(401).send({ error: loginResult.error });

    const identityRow = await interview.db.query<{ user_id: string }>(
      "SELECT user_id FROM control_plane.user_identities WHERE provider = $1 AND provider_subject_digest = $2",
      [loginResult.identity.provider, loginResult.identity.providerSubjectDigest],
    );
    const [identity] = identityRow.rows;
    if (!identity) return reply.code(401).send({ error: "UNKNOWN_USER" });

    const result = await issueEnrollment(interview.db, identity.user_id, tripId, interview.config, log);
    if (!result.ok) {
      const status = result.reason === "NOT_OWNER" ? 403 : 409;
      return reply.code(status).send({ error: result.reason });
    }

    return reply.code(201).send({
      enrollmentId: result.enrollmentId,
      token: result.token,
      expiresAt: result.expiresAt.toISOString(),
    });
  });

  // POST /v1/interview — start an interview session by exchanging an enrollment token.
  // Header: Authorization: Bearer <enrollment-token>
  // This is the narrow entry point for the Hermes interviewer agent.
  app.post("/v1/interview", async (request, reply) => {
    if (!dependencies.interview) {
      return reply.code(503).send({ error: "INTERVIEW_NOT_CONFIGURED" });
    }

    const authHeader = (request.headers as Record<string, unknown>)["authorization"];
    const rawToken = typeof authHeader === "string" && authHeader.startsWith("Bearer ")
      ? authHeader.slice(7) : null;
    if (!rawToken) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    // Pre-validate before taking side effects (gives a clearer error reason).
    const check = await verifyEnrollmentToken(dependencies.interview.db, rawToken);
    if (!check.ok) {
      const status = check.reason === "ALREADY_CONSUMED" || check.reason === "REVOKED" ? 409 : 401;
      return reply.code(status).send({ error: check.reason });
    }

    const body = (request.body ?? {}) as Record<string, unknown>;
    const telegramChatId = typeof body.telegramChatId === "string" ? body.telegramChatId : undefined;
    const result = await startSession(dependencies.interview.db, rawToken, log, telegramChatId);
    if (!result.ok) {
      return reply.code(result.reason === "TRIP_NOT_DRAFT" ? 409 : 401).send({ error: result.reason });
    }

    return reply.code(201).send({
      sessionId: result.sessionId,
      sessionToken: result.sessionToken,
      state: result.view.state,
      nextQuestion: result.view.nextQuestion,
      optionalRemaining: result.view.optionalRemaining,
    });
  });

  // GET /v1/interview/:sessionId — get the current session view (no answer transcript).
  // Header: Authorization: Bearer <session-token>
  app.get("/v1/interview/:sessionId", async (request, reply) => {
    if (!dependencies.interview) {
      return reply.code(503).send({ error: "INTERVIEW_NOT_CONFIGURED" });
    }

    const params = request.params as Record<string, unknown>;
    const sessionId = params?.sessionId;
    if (typeof sessionId !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });

    const authHeader = (request.headers as Record<string, unknown>)["authorization"];
    const rawToken = typeof authHeader === "string" && authHeader.startsWith("Bearer ")
      ? authHeader.slice(7) : null;
    if (!rawToken) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    const result = await getSession(dependencies.interview.db, rawToken);
    if (!result.ok) return reply.code(401).send({ error: result.reason });

    // The path's sessionId must match the token's session (prevents probing other sessions).
    if (result.view.sessionId !== sessionId) return reply.code(404).send({ error: "NOT_FOUND" });

    return reply.code(200).send({
      sessionId: result.view.sessionId,
      state: result.view.state,
      nextQuestion: result.view.nextQuestion,
      optionalRemaining: result.view.optionalRemaining,
      recap: result.view.recap,
    });
  });

  // POST /v1/interview/:sessionId/answer — submit or correct an answer.
  // Header: Authorization: Bearer <session-token>
  // Body: { questionId, optionId?, otherText?, data?, optionIds? }
  // `data` carries the payload for "structured" questions (e.g. travelers,
  // phases) — a JSON array/object rather than a string.
  // `optionIds` carries every selected id for a "multi_choice" question.
  app.post("/v1/interview/:sessionId/answer", async (request, reply) => {
    if (!dependencies.interview) {
      return reply.code(503).send({ error: "INTERVIEW_NOT_CONFIGURED" });
    }

    const params = request.params as Record<string, unknown>;
    const sessionId = params?.sessionId;
    if (typeof sessionId !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });

    const authHeader = (request.headers as Record<string, unknown>)["authorization"];
    const rawToken = typeof authHeader === "string" && authHeader.startsWith("Bearer ")
      ? authHeader.slice(7) : null;
    if (!rawToken) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    const body = request.body as Record<string, unknown> | undefined;
    const questionId = body?.questionId;
    const optionId = body?.optionId ?? null;
    const otherText = body?.otherText;
    const structuredData = body?.data;
    const optionIds = body?.optionIds;

    if (typeof questionId !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });
    if (optionId !== null && typeof optionId !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });
    if (otherText !== undefined && typeof otherText !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });
    // Reject a non-string element here rather than letting validateAnswer's
    // option lookup coerce it — an id must be a literal option id, and a
    // number or object that stringifies into one is not that.
    if (optionIds !== undefined && (!Array.isArray(optionIds) || optionIds.some((id) => typeof id !== "string"))) {
      return reply.code(400).send({ error: "INVALID_REQUEST" });
    }

    const result = await submitAnswer(
      dependencies.interview.db,
      rawToken,
      questionId,
      optionId as string | null,
      otherText as string | undefined,
      sessionId,
      structuredData,
      optionIds as string[] | undefined,
    );

    if (!result.ok) {
      const status = result.reason === "NOT_FOUND" ? 404
        : result.reason === "SESSION_CONFIRMED" ? 409
        : 400;
      return reply.code(status).send({ error: result.reason });
    }

    return reply.code(200).send({
      state: result.view.state,
      nextQuestion: result.view.nextQuestion,
      optionalRemaining: result.view.optionalRemaining,
      recap: result.view.recap,
    });
  });

  // POST /v1/interview/:sessionId/confirm — CONFIRM: produce an immutable intake version.
  // Header: Authorization: Bearer <session-token>
  app.post("/v1/interview/:sessionId/confirm", async (request, reply) => {
    if (!dependencies.interview) {
      return reply.code(503).send({ error: "INTERVIEW_NOT_CONFIGURED" });
    }

    const params = request.params as Record<string, unknown>;
    const sessionId = params?.sessionId;
    if (typeof sessionId !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });

    const authHeader = (request.headers as Record<string, unknown>)["authorization"];
    const rawToken = typeof authHeader === "string" && authHeader.startsWith("Bearer ")
      ? authHeader.slice(7) : null;
    if (!rawToken) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    const result = await confirmIntake(dependencies.interview.db, rawToken, log, sessionId);

    if (!result.ok) {
      const status = result.reason === "NOT_FOUND" ? 404 : 422;
      // unsafePath names the offending field, never its value — same rule
      // UnsafeCanonicalRecordError itself follows.
      return reply.code(status).send(
        result.reason === "UNSAFE_ANSWER_CONTENT"
          ? { error: result.reason, unsafePath: result.unsafePath }
          : { error: result.reason },
      );
    }

    return reply.code(200).send({
      intakeVersionId: result.intakeVersionId,
      digest: result.digest,
      versionNumber: result.versionNumber,
    });
  });

  // POST /v1/interview/:sessionId/consular — read or populate the cross-trip
  // consular-contacts store (control_plane.country_reference).
  // Header: Authorization: Bearer <session-token>
  // Body: { destination, homeCountry, contacts?, source? }
  //   - contacts omitted → read: { found, contacts, fetchedAt? }. `found` is
  //     true only when a cached row exists and is fresh; the interviewer's tool
  //     then skips the web search.
  //   - contacts present → upsert the row the web search produced and echo the
  //     cleaned list back.
  app.post("/v1/interview/:sessionId/consular", async (request, reply) => {
    if (!dependencies.interview) {
      return reply.code(503).send({ error: "INTERVIEW_NOT_CONFIGURED" });
    }
    const authHeader = (request.headers as Record<string, unknown>)["authorization"];
    const rawToken = typeof authHeader === "string" && authHeader.startsWith("Bearer ")
      ? authHeader.slice(7) : null;
    if (!rawToken) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    const body = (request.body ?? {}) as Record<string, unknown>;
    const destination = body.destination;
    const homeCountry = body.homeCountry;
    if (typeof destination !== "string" || typeof homeCountry !== "string") {
      return reply.code(400).send({ error: "INVALID_REQUEST" });
    }

    const db = dependencies.interview.db;
    if (body.contacts === undefined) {
      const read = await consularContactsFor(db, rawToken, destination, homeCountry);
      if (!read.ok) {
        return reply.code(read.reason === "NOT_FOUND" ? 404 : 400).send({ error: read.reason });
      }
      return reply.code(200).send({ found: read.found, contacts: read.contacts, fetchedAt: read.fetchedAt });
    }

    const saved = await saveConsularContacts(
      db, rawToken, destination, homeCountry, body.contacts,
      typeof body.source === "string" ? body.source : undefined,
    );
    if (!saved.ok) {
      const status = saved.reason === "NOT_FOUND" ? 404 : 400;
      return reply.code(status).send({ error: saved.reason });
    }
    return reply.code(200).send({ contacts: saved.contacts });
  });

  // POST /v1/interview/:sessionId/source-document — stage the raw plan document
  // the organizer shared, for later re-extraction. Copied onto the immutable
  // intake_versions row at confirm. Best-effort: the interviewer already
  // extracted from it live, so a failure here is not fatal.
  // Header: Authorization: Bearer <session-token>. Body: { text, filename? }
  app.post("/v1/interview/:sessionId/source-document", async (request, reply) => {
    if (!dependencies.interview) {
      return reply.code(503).send({ error: "INTERVIEW_NOT_CONFIGURED" });
    }
    const authHeader = (request.headers as Record<string, unknown>)["authorization"];
    const rawToken = typeof authHeader === "string" && authHeader.startsWith("Bearer ")
      ? authHeader.slice(7) : null;
    if (!rawToken) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    const body = (request.body ?? {}) as Record<string, unknown>;
    if (typeof body.text !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });

    const result = await saveSourceDocument(
      dependencies.interview.db, rawToken, body.text,
      typeof body.filename === "string" ? body.filename : undefined,
    );
    if (!result.ok) {
      return reply.code(result.reason === "NOT_FOUND" ? 404 : 400).send({ error: result.reason });
    }
    return reply.code(200).send({ chars: result.chars });
  });

  // POST /v1/interview/:sessionId/venue-links — park venue names whose
  // interview-time ticket/official-URL search was rate-limited, for the API's
  // background drain (resolvePendingVenueLinks) to retry. Best-effort; the
  // venue still shows its Maps/Waze links without a ticket URL.
  // Header: Authorization: Bearer <session-token>. Body: { destination, deferred: string[] }
  app.post("/v1/interview/:sessionId/venue-links", async (request, reply) => {
    if (!dependencies.interview) {
      return reply.code(503).send({ error: "INTERVIEW_NOT_CONFIGURED" });
    }
    const authHeader = (request.headers as Record<string, unknown>)["authorization"];
    const rawToken = typeof authHeader === "string" && authHeader.startsWith("Bearer ")
      ? authHeader.slice(7) : null;
    if (!rawToken) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    const body = (request.body ?? {}) as Record<string, unknown>;
    if (typeof body.destination !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });

    const result = await saveDeferredVenueLinks(
      dependencies.interview.db, rawToken, body.destination, body.deferred,
    );
    if (!result.ok) {
      return reply.code(result.reason === "NOT_FOUND" ? 404 : 400).send({ error: result.reason });
    }
    return reply.code(200).send({ queued: result.queued });
  });

  // POST /v1/interview/:sessionId/model-usage — the interview sidecar reports ONE model call it made (service, model, counts,
  // latency, outcome) for the owner's cost ledger. The trip and the person come from the session the token belongs to, never from the
  // body. Best-effort: the sidecar does not wait on it. Header: Authorization: Bearer <session-token>.
  app.post("/v1/interview/:sessionId/model-usage", async (request, reply) => {
    if (!dependencies.interview) {
      return reply.code(503).send({ error: "INTERVIEW_NOT_CONFIGURED" });
    }
    const authHeader = (request.headers as Record<string, unknown>)["authorization"];
    const rawToken = typeof authHeader === "string" && authHeader.startsWith("Bearer ")
      ? authHeader.slice(7) : null;
    if (!rawToken) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
    const sessionId = String((request.params as { sessionId?: unknown }).sessionId ?? "");
    const result = await reportInterviewUsage(dependencies.interview.db, dependencies.interview.usageLedger, rawToken, sessionId, request.body);
    if (!result.ok) return reply.code(result.reason === "NOT_FOUND" ? 404 : result.reason === "RATE_LIMITED" ? 429 : 400).send({ error: result.reason });
    return reply.code(202).send({ accepted: result.accepted });
  });

  // GET /v1/interview/:sessionId/status — lifecycle status for the organizer status UI.
  // Does not expose any answer or transcript content.
  // Header: X-Telegram-Login (identifies the organizer without the session token)
  app.get("/v1/interview/:sessionId/status", async (request, reply) => {
    if (!dependencies.interview || !dependencies.signup) {
      return reply.code(503).send({ error: "INTERVIEW_NOT_CONFIGURED" });
    }
    const { interview, signup } = dependencies;

    const params = request.params as Record<string, unknown>;
    const sessionId = params?.sessionId;
    if (typeof sessionId !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });

    const loginResult = await resolveWebAuth(request.headers as Record<string, unknown>, signup.db, verifyTelegramLogin, signup.botToken);
    if (!loginResult.ok) return reply.code(401).send({ error: loginResult.error });

    const identityRow = await interview.db.query<{ user_id: string }>(
      "SELECT user_id FROM control_plane.user_identities WHERE provider = $1 AND provider_subject_digest = $2",
      [loginResult.identity.provider, loginResult.identity.providerSubjectDigest],
    );
    const [identity] = identityRow.rows;
    if (!identity) return reply.code(401).send({ error: "UNKNOWN_USER" });

    const result = await getSessionStatus(interview.db, sessionId, identity.user_id);
    if (!result.ok) {
      return reply.code(result.reason === "NOT_FOUND" ? 404 : 403).send({ error: result.reason });
    }

    return reply.code(200).send({
      state: result.state,
      ...(result.intakeVersionId ? { intakeVersionId: result.intakeVersionId, digest: result.digest } : {}),
    });
  });

  // ── Sprint 3: Planner + Approval routes ──────────────────────────────────

  // GET /v1/releases — list available releases (Telegram auth required).
  app.get("/v1/releases", async (request, reply) => {
    if (!dependencies.planner || !dependencies.signup) {
      return reply.code(503).send({ error: "PLANNER_NOT_CONFIGURED" });
    }

    const loginResult = await resolveWebAuth(
      request.headers as Record<string, unknown>, dependencies.signup.db, verifyTelegramLogin, dependencies.signup.botToken,
    );
    if (!loginResult.ok) return reply.code(401).send({ error: loginResult.error });

    const releases = await listAvailableReleases(dependencies.planner.db);
    return reply.code(200).send({ releases });
  });

  // POST /v1/trips/:id/plan — generate a provisioning plan from confirmed intake.
  // Header: X-Telegram-Login
  app.post("/v1/trips/:id/plan", async (request, reply) => {
    if (!dependencies.planner || !dependencies.signup || !dependencies.interview) {
      return reply.code(503).send({ error: "PLANNER_NOT_CONFIGURED" });
    }
    const { planner, signup, interview } = dependencies;

    const params = request.params as Record<string, unknown>;
    const tripId = params?.id;
    if (typeof tripId !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });

    const loginResult = await resolveWebAuth(request.headers as Record<string, unknown>, signup.db, verifyTelegramLogin, signup.botToken);
    if (!loginResult.ok) return reply.code(401).send({ error: loginResult.error });

    // Verify the caller is an owner of this trip.
    const identityRow = await interview.db.query<{ user_id: string }>(
      "SELECT user_id FROM control_plane.user_identities WHERE provider = $1 AND provider_subject_digest = $2",
      [loginResult.identity.provider, loginResult.identity.providerSubjectDigest],
    );
    const identity = identityRow.rows[0];
    if (!identity) return reply.code(401).send({ error: "UNKNOWN_USER" });

    const memberRow = await planner.db.query(
      "SELECT id FROM control_plane.trip_memberships WHERE trip_id = $1 AND user_id = $2 AND role = 'owner' AND status = 'active'",
      [tripId, identity.user_id],
    );
    if (!memberRow.rows[0]) return reply.code(403).send({ error: "NOT_OWNER" });

    const correlationId = `corr_${randomBytes(12).toString("hex")}`;
    const result = await generatePlan(planner.db, tripId, correlationId);

    if (!result.ok) {
      const status = result.reason === "PLAN_ALREADY_PENDING" ? 409
        : result.reason === "NO_COMPATIBLE_RELEASE" || result.reason === "ORGANIZER_NOT_ON_ROSTER" ? 422
        : 409;
      return reply.code(status).send({ error: result.reason });
    }

    return reply.code(201).send({
      planId: result.planId,
      planDigest: result.planDigest,
      releaseId: result.releaseId,
      jobId: result.jobId,
    });
  });

  // POST /v1/trips/:id/plan/retry — re-run provisioning for a trip whose
  // previous attempt is finished (terminally failed, or succeeded and being
  // replaced) without a manual database edit. Supersedes any active plan,
  // cancels its non-terminal jobs, reverts to intake_confirmed, and generates
  // a fresh plan + job from the latest confirmed intake.
  // Header: X-Telegram-Login (trip owner only)
  app.post("/v1/trips/:id/plan/retry", async (request, reply) => {
    if (!dependencies.planner || !dependencies.signup || !dependencies.interview) {
      return reply.code(503).send({ error: "PLANNER_NOT_CONFIGURED" });
    }
    const { planner, signup, interview } = dependencies;

    const params = request.params as Record<string, unknown>;
    const tripId = params?.id;
    if (typeof tripId !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });

    const loginResult = await resolveWebAuth(request.headers as Record<string, unknown>, signup.db, verifyTelegramLogin, signup.botToken);
    if (!loginResult.ok) return reply.code(401).send({ error: loginResult.error });

    const identityRow = await interview.db.query<{ user_id: string }>(
      "SELECT user_id FROM control_plane.user_identities WHERE provider = $1 AND provider_subject_digest = $2",
      [loginResult.identity.provider, loginResult.identity.providerSubjectDigest],
    );
    const identity = identityRow.rows[0];
    if (!identity) return reply.code(401).send({ error: "UNKNOWN_USER" });

    const memberRow = await planner.db.query(
      "SELECT id FROM control_plane.trip_memberships WHERE trip_id = $1 AND user_id = $2 AND role = 'owner' AND status = 'active'",
      [tripId, identity.user_id],
    );
    if (!memberRow.rows[0]) return reply.code(403).send({ error: "NOT_OWNER" });

    const correlationId = `corr_${randomBytes(12).toString("hex")}`;
    const result = await retryProvision(planner.db, tripId, correlationId);

    if (!result.ok) {
      const status = result.reason === "TRIP_NOT_FOUND" ? 404
        : result.reason === "NO_COMPATIBLE_RELEASE" || result.reason === "ORGANIZER_NOT_ON_ROSTER" ? 422
        : 409;
      return reply.code(status).send({ error: result.reason });
    }

    return reply.code(201).send({
      planId: result.planId,
      planDigest: result.planDigest,
      releaseId: result.releaseId,
      jobId: result.jobId,
      supersededPlanId: result.supersededPlanId,
    });
  });

  // GET /v1/plans/:planId — get plan details (owner or super-admin).
  // Header: X-Telegram-Login
  app.get("/v1/plans/:planId", async (request, reply) => {
    if (!dependencies.planner || !dependencies.signup || !dependencies.interview) {
      return reply.code(503).send({ error: "PLANNER_NOT_CONFIGURED" });
    }
    const { planner, signup, interview } = dependencies;

    const params = request.params as Record<string, unknown>;
    const planId = params?.planId;
    if (typeof planId !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });

    const loginResult = await resolveWebAuth(request.headers as Record<string, unknown>, signup.db, verifyTelegramLogin, signup.botToken);
    if (!loginResult.ok) return reply.code(401).send({ error: loginResult.error });

    // Resolve caller's user_id.
    const identityRow = await interview.db.query<{ user_id: string }>(
      "SELECT user_id FROM control_plane.user_identities WHERE provider = $1 AND provider_subject_digest = $2",
      [loginResult.identity.provider, loginResult.identity.providerSubjectDigest],
    );
    const identity = identityRow.rows[0];
    if (!identity) return reply.code(401).send({ error: "UNKNOWN_USER" });

    // Resolve the plan and its trip.
    const planRow = await planner.db.query<{ trip_id: string }>(
      "SELECT trip_id FROM control_plane.plans WHERE id = $1",
      [planId],
    );
    const planMeta = planRow.rows[0];
    if (!planMeta) return reply.code(404).send({ error: "NOT_FOUND" });

    // Caller must be a member of the trip.
    const memberRow = await planner.db.query(
      "SELECT id FROM control_plane.trip_memberships WHERE trip_id = $1 AND user_id = $2 AND status = 'active'",
      [planMeta.trip_id, identity.user_id],
    );
    if (!memberRow.rows[0]) return reply.code(404).send({ error: "NOT_FOUND" });

    const result = await getPlan(planner.db, planId, planMeta.trip_id);
    if (!result.ok) return reply.code(404).send({ error: "NOT_FOUND" });

    const { plan } = result;
    return reply.code(200).send({
      id: plan.id,
      tripId: plan.tripId,
      releaseId: plan.releaseId,
      kind: plan.kind,
      digest: plan.digest,
      status: plan.status,
    });
  });

  // POST /v1/plans/:planId/approve — the trip owner approves a pending plan.
  //
  // This and the portal's POST /v1/trips/:id/plans/:planId/approve are ONE
  // flow on two auth surfaces, not two competing paths: same decision, same
  // authorizer (the trip owner), same effect. This one takes header auth and
  // is what the live-run driver and docs/setup-test-plan.md call; the portal
  // twin takes the SPA's cookie+CSRF session. There is no separate operations
  // approval — the operator is notified, not asked.
  // Header: X-Telegram-Login or X-Portal-Password-Login (trip owner only)
  app.post("/v1/plans/:planId/approve", async (request, reply) => {
    if (!dependencies.planner || !dependencies.signup || !dependencies.interview) {
      return reply.code(503).send({ error: "PLANNER_NOT_CONFIGURED" });
    }
    const { planner, signup, interview } = dependencies;

    const params = request.params as Record<string, unknown>;
    const planId = params?.planId;
    if (typeof planId !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });

    const loginResult = await resolveWebAuth(request.headers as Record<string, unknown>, signup.db, verifyTelegramLogin, signup.botToken);
    if (!loginResult.ok) return reply.code(401).send({ error: loginResult.error });

    const identityRow = await interview.db.query<{ user_id: string }>(
      "SELECT user_id FROM control_plane.user_identities WHERE provider = $1 AND provider_subject_digest = $2",
      [loginResult.identity.provider, loginResult.identity.providerSubjectDigest],
    );
    const identity = identityRow.rows[0];
    if (!identity) return reply.code(401).send({ error: "UNKNOWN_USER" });

    // Caller must be the trip owner.
    const planRow = await planner.db.query<{ trip_id: string }>(
      "SELECT trip_id FROM control_plane.plans WHERE id = $1",
      [planId],
    );
    const planMeta = planRow.rows[0];
    if (!planMeta) return reply.code(404).send({ error: "NOT_FOUND" });

    const memberRow = await planner.db.query(
      "SELECT id FROM control_plane.trip_memberships WHERE trip_id = $1 AND user_id = $2 AND role = 'owner' AND status = 'active'",
      [planMeta.trip_id, identity.user_id],
    );
    if (!memberRow.rows[0]) return reply.code(403).send({ error: "NOT_OWNER" });

    const actorRef = `user:${identity.user_id}`;
    const result = await issueApproval(planner.db, planId, actorRef, planner.config.approvalTtlSeconds, {
      operatorChatId: planner.config.operatorChatId,
    });

    if (!result.ok) {
      const status = result.reason === "PLAN_NOT_FOUND" ? 404
        : result.reason === "ALREADY_APPROVED" ? 409
        : 422;
      return reply.code(status).send({ error: result.reason });
    }

    return reply.code(200).send({
      approvalId: result.approvalId,
      expiresAt: result.expiresAt.toISOString(),
    });
  });

  // ── Sprint 4: Intake correction route ────────────────────────────────────────

  // POST /v1/trips/:id/intake/correct — create a new confirmed intake version,
  // supersede the active plan, and revert the trip to intake_confirmed so the
  // organizer can generate a new plan. Requires the trip owner.
  // Header: X-Telegram-Login (trip owner only)
  // Body: { answers: { [questionId]: answer } }
  app.post("/v1/trips/:id/intake/correct", async (request, reply) => {
    if (!dependencies.provisioner || !dependencies.signup) {
      return reply.code(503).send({ error: "PROVISIONER_NOT_CONFIGURED" });
    }
    const { provisioner, signup } = dependencies;

    const params = request.params as Record<string, unknown>;
    const tripId = params?.id;
    if (typeof tripId !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });

    // Authenticate the caller.
    const loginResult = await resolveWebAuth(request.headers as Record<string, unknown>, signup.db, verifyTelegramLogin, signup.botToken);
    if (!loginResult.ok) {
      return reply.code(401).send({ error: loginResult.error });
    }

    // Verify the caller is the trip owner.
    const membership = await provisioner.db.query<{ role: string }>(
      `SELECT tm.role FROM control_plane.trip_memberships tm
       JOIN   control_plane.user_identities ui ON ui.user_id = tm.user_id
       WHERE  tm.trip_id = $1
         AND  tm.status = 'active'
         AND  tm.role = 'owner'
         AND  ui.provider_subject_digest = $2`,
      [tripId, loginResult.identity.providerSubjectDigest],
    );
    if (membership.rowCount === 0) {
      return reply.code(403).send({ error: "FORBIDDEN" });
    }

    const body = request.body as Record<string, unknown>;
    const answers = body?.answers;
    if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
      return reply.code(400).send({ error: "INVALID_REQUEST" });
    }

    const actorRef = `user:${loginResult.identity.providerSubjectDigest}`;
    const result = await correctIntake(
      provisioner.db,
      tripId,
      actorRef,
      answers as Record<string, unknown>,
    );

    if (!result.ok) {
      const status = result.reason === "TRIP_NOT_FOUND" ? 404
        : result.reason === "INVALID_STATE" ? 409
        : result.reason === "INVALID_ANSWERS" || result.reason === "UNSAFE_ANSWER_CONTENT" || result.reason === "ORGANIZER_NOT_ON_ROSTER" ? 422
        : 400;
      return reply.code(status).send(
        result.reason === "UNSAFE_ANSWER_CONTENT"
          ? { error: result.reason, unsafePath: result.unsafePath }
          : { error: result.reason },
      );
    }

    return reply.code(200).send({
      versionId: result.versionId,
      version: result.version,
      digest: result.digest,
    });
  });

  // Internal only — never exposed to organizers/families, never routed
  // through Telegram-login auth. Trust is a single shared key, same tier as
  // interview-mcp.ts's INTERVIEW_MCP_KEY: the caller is Hermes's gateway
  // process deciding which profile's HERMES_HOME serves an inbound chat, not
  // a human. Returns only a trip id and a profile name — no trip content, no
  // credentials — so a leaked response is low-value on its own.
  // ── The interviewer agent's interview routes ───────────────────────────────
  //
  // Both are addressed by chat rather than by session token, because the
  // session was created by the router from a /start <enrollment_token> deep
  // link and the agent was never handed a token for it.
  //
  // The chat named in the request is matched against the turn the router
  // opened when it forwarded — see migration 0031 and lockSession's "agent"
  // branch, which does that matching inside the same transaction as the write.
  // A chat with no open turn resolves to no session and comes back 404.
  //
  // FUTURE: replace the supplied chat id with gateway-injected trusted context
  // once the relay contract can carry it.

  function agentAuth(request: { headers: unknown }): boolean {
    const deps = dependencies.interviewAgent;
    if (!deps) return false;
    const providedKey = (request.headers as Record<string, unknown>)["x-api-key"];
    return typeof providedKey === "string" && providedKey.length > 0 && providedKey === deps.apiKey;
  }

  // GET|POST /internal/interview/agent/current[...] — the same two operations,
  // for an agent that cannot name its own chat.
  //
  // It cannot: the gateway sets the chat id on the agent object but never
  // renders it into the prompt, so the model has no per-turn access to it.
  // Asking it for one produced the first live run's failure — no write at all,
  // and an invented interview on top.
  //
  // Registered as literal segments so Fastify's static-over-parametric
  // precedence keeps them off the :chatId route; a Telegram chat id is numeric
  // and can never collide with "current" regardless.
  //
  // The authorization story is unchanged, and slightly stronger: these routes
  // were always gated on the router's open turn rather than on the id the
  // caller supplied. Removing the id removes the only thing the model could
  // have gotten wrong.
  // ONE WRITER PER SESSION (docs/interview-without-an-agent.md §5).
  //
  // A session on the interpret path is driven by the router alone; the agent
  // may not write into it. Running both writers in one session would preserve
  // exactly the competing-writer failure the redesign exists to remove, and
  // would make any measurement of the new path a property of the mixture.
  //
  // The guard is here, on the route prefix, rather than in the six MCP tool
  // handlers — and that placement is the point. Those handlers live in
  // `interview-mcp.ts`, a SEPARATELY DEPLOYED sidecar process that can be
  // stale, and every one of them reaches the interview by forwarding to these
  // routes. Guarding the sidecar would put the check in the one place that is
  // not authoritative, and would be six chances for a seventh tool to forget.
  //
  // POSTs only. `get_interview_for_chat` is read-only and stays available: an
  // agent still running against a converted session should be able to see the
  // state it is refused permission to change.
  //
  // The refusal is typed and loud rather than a silent no-op. An agent writing
  // into a converted session is a deployment fault, and a quiet 200 would hide
  // it for exactly as long as it takes to matter.
  app.addHook("preHandler", async (request, reply) => {
    const url = String(request.url ?? "").split("?")[0] ?? "";
    if (request.method !== "POST") return;
    if (!url.startsWith("/internal/interview/agent/")) return;
    const db = dependencies.interviewAgent?.db;
    if (!db) return;

    // Both route shapes: ".../current/..." resolves the same way the routes do,
    // ".../<chatId>/..." names its chat directly.
    const rest = url.slice("/internal/interview/agent/".length).split("/");
    let chatId: string | null = null;
    if (rest[0] === "current") {
      const resolved = await resolveChatFromOpenTurn(db);
      chatId = resolved.ok ? resolved.chatId : null;
    } else if (rest[0]) {
      chatId = decodeURIComponent(rest[0]);
    }
    // Unresolvable here is not this hook's problem to report — the route says
    // 404 or 409 for it with the reason it actually found.
    if (!chatId) return;

    if (await isInterpretPath(db, chatId)) {
      return reply.code(409).send({ error: "SESSION_NOT_AGENT_WRITABLE" });
    }
  });

  async function resolveCurrentChat(reply: { code: (n: number) => { send: (b: unknown) => unknown } }): Promise<string | null> {
    const resolved = await resolveChatFromOpenTurn(dependencies.interviewAgent!.db);
    if (resolved.ok) return resolved.chatId;
    // AMBIGUOUS is 409, not 404: nothing is missing, the request cannot be
    // attributed. Telling those apart is what stops a retry loop against a
    // second organizer's live interview.
    reply.code(resolved.reason === "AMBIGUOUS" ? 409 : 404).send({ error: resolved.reason });
    return null;
  }

  app.get("/internal/interview/agent/current", async (request, reply) => {
    if (!dependencies.interviewAgent) {
      return reply.code(503).send({ error: "INTERVIEW_AGENT_NOT_CONFIGURED" });
    }
    if (!agentAuth(request)) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    const chatId = await resolveCurrentChat(reply);
    if (chatId === null) return reply;

    const result = await getSessionForAgent(dependencies.interviewAgent.db, chatId);
    if (!result.ok) return reply.code(404).send({ error: result.reason });
    return reply.code(200).send(result.view);
  });

  // The pacing half of the split: the agent says WHICH optional question is
  // worth asking now, the router draws it. Without this the router either
  // walks every optional question in order (a form) or never asks one at all
  // — the two live-run failures of 2026-09-04.
  app.post("/internal/interview/agent/current/ask", async (request, reply) => {
    if (!dependencies.interviewAgent) {
      return reply.code(503).send({ error: "INTERVIEW_AGENT_NOT_CONFIGURED" });
    }
    if (!agentAuth(request)) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    const chatId = await resolveCurrentChat(reply);
    if (chatId === null) return reply;

    const body = request.body as Record<string, unknown> | undefined;
    const questionId = body?.questionId;
    if (typeof questionId !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });
    // The agent's own phrasing, optional. Absent, the router draws the
    // question from its copy table — correct and localised, but the flat voice
    // that made run 3 read as a form.
    const text = typeof body?.text === "string" ? body.text : undefined;

    const result = await nominateQuestionForChat(
      dependencies.interviewAgent.db,
      chatId,
      questionId,
      text,
    );
    if (!result.ok) {
      // Answered is not "not found", and the difference matters to the agent:
      // one means it asked for something that does not exist, the other that
      // the organizer has already told us. Saying so plainly is what stops it
      // asking twice, where a bare 404 would read as a fault to work around.
      if (result.reason === "ALREADY_ANSWERED") {
        return reply.code(409).send({
          error: "ALREADY_ANSWERED",
          questionId,
          detail: "The organizer has already answered this. Do not ask it again — read " +
            "get_interview_for_chat and pick something still outstanding, or move on.",
        });
      }
      if (result.reason === "ROUTER_OWNED") {
        return reply.code(409).send({
          error: "ROUTER_OWNED",
          questionId,
          detail: "The router already asks this one on its own, the moment it's next — there is nothing " +
            "for you to nominate here. It will reach the organizer without you doing anything.",
        });
      }
      return reply.code(404).send({ error: result.reason });
    }
    return reply.code(200).send(result.view);
  });

  // Everything a document just told us, in one call.
  //
  // Run 7's first report: "It started good, red the document parse it, and then
  // asked for destination". The PDF was read into the model's context and
  // nothing reached the RECORD, so the router — correctly — asked for a
  // destination nobody had recorded. Extraction has to go through the same
  // write path as any other answer, and doing that a dozen times over is
  // friction the agent skips. So: one call, partial success reported per
  // question, because a document that yields five good answers and one bad one
  // should still leave five answers behind.
  app.post("/internal/interview/agent/current/answers", async (request, reply) => {
    if (!dependencies.interviewAgent) {
      return reply.code(503).send({ error: "INTERVIEW_AGENT_NOT_CONFIGURED" });
    }
    if (!agentAuth(request)) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    const chatId = await resolveCurrentChat(reply);
    if (chatId === null) return reply;

    const body = request.body as { answers?: unknown } | undefined;
    if (!Array.isArray(body?.answers) || body.answers.length === 0) {
      return reply.code(400).send({
        error: "ANSWERS_REQUIRED",
        expectedArgument: "answers",
        detail: "Pass a non-empty `answers` array of { questionId, optionId?, otherText?, optionIds?, data? }.",
      });
    }

    const recorded: string[] = [];
    const rejected: Array<{ questionId: string; reason: string; detail?: string }> = [];
    for (const raw of body.answers) {
      const entry = raw as Record<string, unknown>;
      const questionId = typeof entry.questionId === "string" ? entry.questionId : null;
      if (!questionId) {
        rejected.push({ questionId: "?", reason: "QUESTION_ID_REQUIRED" });
        continue;
      }
      const result = await submitAnswerForAgent(
        dependencies.interviewAgent.db,
        chatId,
        questionId,
        (entry.optionId as string | null) ?? null,
        entry.otherText as string | undefined,
        entry.data,
        entry.optionIds as readonly string[] | undefined,
      );
      if (result.ok) recorded.push(questionId);
      // INCOMPLETE_ANSWER's detail is the whole point of the rejection — a
      // bare reason code would tell the agent something failed without
      // telling it what to fix, and it would have no way to tell this apart
      // from a shape error worth giving up on rather than correcting.
      else rejected.push({ questionId, reason: result.reason, ...(result.detail ? { detail: result.detail } : {}) });
    }

    const view = await getSessionForAgent(dependencies.interviewAgent.db, chatId);
    return reply.code(200).send({
      recorded,
      rejected,
      ...(view.ok ? { view: view.view } : {}),
    });
  });

  // The agent's voice. It has no other way to reach the organizer: on an
  // interview chat the relay drops anything the agent sends directly, so a
  // message exists for the organizer only if it was written here on purpose.
  app.post("/internal/interview/agent/current/say", async (request, reply) => {
    if (!dependencies.interviewAgent) {
      return reply.code(503).send({ error: "INTERVIEW_AGENT_NOT_CONFIGURED" });
    }
    if (!agentAuth(request)) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    const chatId = await resolveCurrentChat(reply);
    if (chatId === null) return reply;

    const text = (request.body as Record<string, unknown> | undefined)?.text;
    if (typeof text !== "string" || text.trim().length === 0) {
      return reply.code(400).send({
        error: "TEXT_REQUIRED",
        expectedArgument: "text",
        detail: "Pass the message you want the organizer to read, as `text`.",
      });
    }

    const result = await sayForChat(dependencies.interviewAgent.db, chatId, text);
    if (!result.ok) return reply.code(404).send({ error: result.reason });
    return reply.code(200).send(result.view);
  });

  // The agent is the only side that can read what the organizer wrote, so it
  // is the only side that can say what language the router should draw in.
  app.post("/internal/interview/agent/current/language", async (request, reply) => {
    if (!dependencies.interviewAgent) {
      return reply.code(503).send({ error: "INTERVIEW_AGENT_NOT_CONFIGURED" });
    }
    if (!agentAuth(request)) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    const chatId = await resolveCurrentChat(reply);
    if (chatId === null) return reply;

    const language = (request.body as Record<string, unknown> | undefined)?.language;
    if (typeof language !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });

    const result = await setLanguageForChat(dependencies.interviewAgent.db, chatId, language);
    if (!result.ok) return reply.code(404).send({ error: result.reason });
    return reply.code(200).send(result.view);
  });

  // "I have everything" — the agent asks for the recap; only the organizer's
  // own tap on it confirms.
  app.post("/internal/interview/agent/current/summary", async (request, reply) => {
    if (!dependencies.interviewAgent) {
      return reply.code(503).send({ error: "INTERVIEW_AGENT_NOT_CONFIGURED" });
    }
    if (!agentAuth(request)) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    const chatId = await resolveCurrentChat(reply);
    if (chatId === null) return reply;

    const result = await setFinishRequestedForChat(
      dependencies.interviewAgent.db, chatId, true, { schedulePrompt: true },
    );
    if (!result.ok) return reply.code(404).send({ error: result.reason });
    return reply.code(200).send(result.view);
  });

  app.post("/internal/interview/agent/current/answer", async (request, reply) => {
    if (!dependencies.interviewAgent) {
      return reply.code(503).send({ error: "INTERVIEW_AGENT_NOT_CONFIGURED" });
    }
    if (!agentAuth(request)) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    const chatId = await resolveCurrentChat(reply);
    if (chatId === null) return reply;

    const body = request.body as Record<string, unknown> | undefined;
    const questionId = body?.questionId;
    const optionId = body?.optionId ?? null;
    const otherText = body?.otherText;
    const structuredData = body?.data;
    const optionIds = body?.optionIds;

    if (typeof questionId !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });
    if (optionId !== null && typeof optionId !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });
    if (otherText !== undefined && typeof otherText !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });
    if (optionIds !== undefined && (!Array.isArray(optionIds) || optionIds.some((id) => typeof id !== "string"))) {
      return reply.code(400).send({ error: "INVALID_REQUEST" });
    }

    const result = await submitAnswerForAgent(
      dependencies.interviewAgent.db,
      chatId,
      questionId,
      optionId as string | null,
      otherText as string | undefined,
      structuredData,
      optionIds as string[] | undefined,
    );

    if (!result.ok) {
      const status = result.reason === "NOT_FOUND" ? 404
        : result.reason === "SESSION_CONFIRMED" ? 409
        : 400;
      // A bare "TEXT_REQUIRED" tells the agent something is wrong and not what
      // to do about it, so it guesses — and on 2026-09-04 run 6 it guessed
      // twice more, tripped Hermes's MCP breaker, and an organizer who had
      // just uploaded their whole itinerary was asked for the destination from
      // scratch. The reply now says which argument this particular question
      // wants, because the question set is the only thing that knows.
      const question = INTAKE_QUESTIONS.find((q) => q.id === questionId);
      const expected = !question ? undefined
        : question.type === "structured" ? `data (a JSON ${question.dataShape ?? "object"})`
        : question.type === "multi_choice" ? "optionIds (an array of option ids)"
        : question.type === "choice" ? "optionId (one option id), or optionId 'other' with otherText"
        : "otherText (the answer as plain text)";
      return reply.code(status).send({
        error: result.reason,
        ...(question ? { questionType: question.type, expectedArgument: expected } : {}),
        ...(question?.options ? { options: question.options.map((o) => o.id) } : {}),
      });
    }
    return reply.code(200).send({ state: result.view.state, view: result.view });
  });

  // GET /internal/interview/agent/:chatId — the session view for an open turn.
  app.get("/internal/interview/agent/:chatId", async (request, reply) => {
    if (!dependencies.interviewAgent) {
      return reply.code(503).send({ error: "INTERVIEW_AGENT_NOT_CONFIGURED" });
    }
    if (!agentAuth(request)) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    const params = request.params as Record<string, unknown>;
    const chatId = params?.chatId;
    if (typeof chatId !== "string" || chatId.length === 0) {
      return reply.code(400).send({ error: "INVALID_REQUEST" });
    }

    const result = await getSessionForAgent(dependencies.interviewAgent.db, chatId);
    if (!result.ok) return reply.code(404).send({ error: result.reason });
    return reply.code(200).send(result.view);
  });

  // POST /internal/interview/agent/:chatId/answer — record a resolved answer.
  //
  // The agent's job is the judgement the deterministic layer cannot do:
  // turning "Vienna and Prague" into a destination, a date phrased in words
  // into a normalised one. What arrives here is the RESULT of that, and it
  // goes through validateAnswer exactly like every other answer.
  app.post("/internal/interview/agent/:chatId/answer", async (request, reply) => {
    if (!dependencies.interviewAgent) {
      return reply.code(503).send({ error: "INTERVIEW_AGENT_NOT_CONFIGURED" });
    }
    if (!agentAuth(request)) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    const params = request.params as Record<string, unknown>;
    const chatId = params?.chatId;
    if (typeof chatId !== "string" || chatId.length === 0) {
      return reply.code(400).send({ error: "INVALID_REQUEST" });
    }

    const body = request.body as Record<string, unknown> | undefined;
    const questionId = body?.questionId;
    const optionId = body?.optionId ?? null;
    const otherText = body?.otherText;
    const structuredData = body?.data;
    const optionIds = body?.optionIds;

    if (typeof questionId !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });
    if (optionId !== null && typeof optionId !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });
    if (otherText !== undefined && typeof otherText !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });
    // Same reason as the token-authenticated route: an id must be a literal
    // option id, not something that stringifies into one.
    if (optionIds !== undefined && (!Array.isArray(optionIds) || optionIds.some((id) => typeof id !== "string"))) {
      return reply.code(400).send({ error: "INVALID_REQUEST" });
    }

    const result = await submitAnswerForAgent(
      dependencies.interviewAgent.db,
      chatId,
      questionId,
      optionId as string | null,
      otherText as string | undefined,
      structuredData,
      optionIds as string[] | undefined,
    );

    if (!result.ok) {
      const status = result.reason === "NOT_FOUND" ? 404
        : result.reason === "SESSION_CONFIRMED" ? 409
        : 400;
      return reply.code(status).send({ error: result.reason });
    }
    return reply.code(200).send({ state: result.view.state, view: result.view });
  });

  app.get("/internal/telegram-chat-bindings/:chatId", async (request, reply) => {
    if (!dependencies.chatRouting) {
      return reply.code(503).send({ error: "CHAT_ROUTING_NOT_CONFIGURED" });
    }
    const { db, apiKey } = dependencies.chatRouting;
    const providedKey = (request.headers as Record<string, unknown>)["x-api-key"];
    if (typeof providedKey !== "string" || providedKey.length === 0 || providedKey !== apiKey) {
      return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
    }
    const params = request.params as Record<string, unknown>;
    const chatId = params?.chatId;
    if (typeof chatId !== "string" || chatId.length === 0) {
      return reply.code(400).send({ error: "INVALID_REQUEST" });
    }
    // `closed_at IS NULL` is load-bearing, not tidiness. Migration 0029 keeps
    // closed bindings as history, so an unfiltered read would route a group to
    // a trip it was deliberately detached from — on a shared bot, that is
    // another organizer's trip.
    const result = await db.query<{ trip_id: string; hermes_profile: string | null }>(
      `SELECT trip_id, hermes_profile
       FROM control_plane.telegram_chat_bindings
       WHERE chat_id = $1 AND closed_at IS NULL`,
      [chatId],
    );
    const [row] = result.rows;
    if (!row) return reply.code(404).send({ error: "NOT_FOUND" });
    return reply.code(200).send({ tripId: row.trip_id, hermesProfile: row.hermes_profile });
  });

  // The shared Telegram bot exchanges a deep-link token for an interview and
  // binds only that verified chat to the resulting session. No web-login
  // identity is created or modified by this path.
  app.post("/internal/telegram-interviews/bind", async (request, reply) => {
    if (!dependencies.chatRouting || !dependencies.interview) return reply.code(503).send({ error: "INTERVIEW_BINDING_NOT_CONFIGURED" });
    const providedKey = (request.headers as Record<string, unknown>)["x-api-key"];
    if (providedKey !== dependencies.chatRouting.apiKey) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
    const body = request.body as Record<string, unknown>;
    const chatId = typeof body.chatId === "string" && /^-?[0-9]{1,20}$/.test(body.chatId) ? body.chatId : null;
    const enrollmentToken = typeof body.enrollmentToken === "string" ? body.enrollmentToken : null;
    if (!chatId || !enrollmentToken) return reply.code(400).send({ error: "INVALID_REQUEST" });
    // A binding to a trip its owner has since removed holds the chat no longer: the chat may start an interview for another trip.
    const active = await dependencies.interview.db.query(
      `SELECT 1 FROM control_plane.telegram_interview_bindings b
        WHERE b.chat_id = $1 AND b.state = 'active' AND ${tripNotRemovedSql("b.trip_id")}`, [chatId]);
    if (active.rows[0]) return reply.code(409).send({ error: "CHAT_ALREADY_BOUND" });
    const started = await startSession(dependencies.interview.db, enrollmentToken, log);
    if (!started.ok) return reply.code(started.reason === "TRIP_NOT_DRAFT" ? 409 : 401).send({ error: started.reason });
    try {
      // One row per chat: a removed trip's row is taken over, whatever its state. Any other row is a conflict, as before.
      const bound = await dependencies.interview.db.query(
        `INSERT INTO control_plane.telegram_interview_bindings AS b (chat_id, trip_id, session_id, state)
         VALUES ($1, $2, $3, 'active')
         ON CONFLICT (chat_id) DO UPDATE
           SET trip_id = EXCLUDED.trip_id, session_id = EXCLUDED.session_id, state = 'active', created_at = now(), updated_at = now()
           WHERE NOT ${tripNotRemovedSql("b.trip_id")}
         RETURNING chat_id`, [chatId, started.view.tripId, started.sessionId]);
      if (!bound.rowCount) throw new Error("chat already bound");
    } catch (error) {
      // A chat binding race must not reveal the newly minted bearer. Remove
      // the losing session and return the trip to draft so the organizer can
      // issue a fresh one-time link.
      const client = await dependencies.interview.db.connect();
      try {
        await client.query("BEGIN");
        await client.query("DELETE FROM control_plane.intake_sessions WHERE id = $1", [started.sessionId]);
        await client.query("UPDATE control_plane.trips SET lifecycle_state = 'draft', updated_at = now() WHERE id = $1 AND lifecycle_state = 'intake_in_progress'", [started.view.tripId]);
        await client.query("COMMIT");
      } catch { await client.query("ROLLBACK"); } finally { client.release(); }
      return reply.code(409).send({ error: "CHAT_ALREADY_BOUND" });
    }
    return reply.code(201).send({ sessionId: started.sessionId, sessionToken: started.sessionToken, tripId: started.view.tripId });
  });

  // ── The operator's invitations ─────────────────────────────────────────────
  //
  // Two routes, and the split is the point: the first only reads. The tool an
  // operator drives — and the monitoring agent that drives it for them — runs
  // the preview, shows what would happen, and only then asks for the second.
  //
  // Neither route takes a chat id, a token, a password or a trip id. An
  // invitation is an address and a language, and everything else about it is
  // derived here from rows this database already holds.

  function operatorAuth(request: { headers: unknown; ip?: string }): boolean {
    const deps = dependencies.operator;
    if (!deps) return false;
    const providedKey = (request.headers as Record<string, unknown>)["x-api-key"];
    if (typeof providedKey !== "string" || providedKey.length === 0) return false;
    return keyAttempt(operatorKeyAttempts, request, timingSafeKeyMatch(providedKey, deps.apiKey));
  }

  app.post("/internal/operator/invitations/preview", async (request, reply) => {
    if (!dependencies.operator) return reply.code(503).send({ error: "OPERATOR_NOT_CONFIGURED" });
    if (!operatorAuth(request)) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
    const body = (request.body ?? {}) as Record<string, unknown>;
    const email = typeof body.email === "string" ? body.email : "";
    const preview = await previewInvitation(dependencies.operator.db, email);
    // A refused preview is still a 200: "you cannot invite this address, and
    // here is why" is the answer the caller asked for, not a failure of the
    // call. Only a missing key or a broken request is an error status.
    return reply.code(200).send(preview.ok
      ? { ok: true, plan: preview.plan }
      : { ok: false, reason: preview.reason, detail: preview.detail, plan: preview.plan ?? null });
  });

  app.post("/internal/operator/invitations", async (request, reply) => {
    if (!dependencies.operator) return reply.code(503).send({ error: "OPERATOR_NOT_CONFIGURED" });
    if (!operatorAuth(request)) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
    const deps = dependencies.operator;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const email = typeof body.email === "string" ? body.email : "";
    const invitedBy = typeof body.invitedBy === "string" ? body.invitedBy : "";
    const botUsername = typeof body.botUsername === "string" && body.botUsername.length > 0
      ? body.botUsername
      : deps.botUsername ?? "";
    const result = await inviteOrganizer(
      deps.db,
      { email, language: typeof body.language === "string" ? body.language : undefined, botUsername, invitedBy },
      { enrollmentTtlSeconds: deps.enrollmentTtlSeconds },
      log,
    );
    if (!result.ok) {
      // 409 for "not now" (a conversation or a build is in the way), 429 for
      // the rate limit, 400 for a request that was never going to work.
      const status = result.reason === "INTERVIEW_UNDERWAY" || result.reason === "TRIP_BUILDING" ? 409
        : result.reason === "RATE_LIMITED" ? 429
        : result.reason === "LINK_NOT_ISSUED" ? 500
        : 400;
      return reply.code(status).send({ error: result.reason, detail: result.detail });
    }
    return reply.code(201).send({
      kind: result.kind,
      tripId: result.tripId,
      invitationId: result.invitationId,
      deepLink: result.deepLink,
      expiresAt: result.expiresAt.toISOString(),
      language: result.language,
      message: result.message,
    });
  });

  // ── The operator's force-clear ───────────────────────────────────────────
  //
  // Issue #378. Same operator key and gate as the invitations routes just
  // above — see `OperatorDependencies`'s own module doc in this file for why
  // one key covers both: an operator tool that can mint an invitation for an
  // address nobody has heard from is already the trusted party this
  // capability is scoped to, and a second key would add a secret to hold
  // without changing who can act (the same reasoning `AdminDependencies`
  // states for its own two mutation routes). See trip-clear.ts's own module
  // doc for what this does, what it deliberately bypasses, and what it
  // cannot reach from this process.
  app.post("/internal/operator/trips/:tripId/clear/preview", async (request, reply) => {
    if (!dependencies.operator) return reply.code(503).send({ error: "OPERATOR_NOT_CONFIGURED" });
    if (!operatorAuth(request)) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    const params = request.params as Record<string, unknown>;
    const tripId = params?.tripId;
    if (typeof tripId !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });

    // F7 (boundary review, 2026-10-13): Fastify's default error serializer
    // puts a thrown error's own `message` straight into the response body —
    // for a raw `pg` error that is the driver's text, which can carry a
    // constraint name or column value. Caught here so this route never does
    // that; see `sqlstateOf`'s own comment for why only the SQLSTATE is safe
    // to log at all.
    try {
      const preview = await previewClear(dependencies.operator.db, tripId);
      if (!preview.ok && preview.reason === "TRIP_NOT_FOUND") {
        return reply.code(404).send({ error: preview.reason, detail: preview.detail });
      }
      // A refusal that still carries a plan (EVER_PROVISIONED,
      // PROFILE_SHARED_WITH_ANOTHER_TRIP, OPEN_INTERVIEW_BINDING,
      // JOB_IN_PROGRESS — every previewClear refusal reason except
      // TRIP_NOT_FOUND, handled separately just above) is a 200, same
      // posture as the invitations preview: "here is what would happen, and
      // here is why it would not" is the answer this call asked for, not a
      // failure of the call itself. UNREVOKED_SESSION is executeClear-only
      // (discovered mid-transaction, after trips is locked) and never
      // reaches previewClear at all.
      return reply.code(200).send(preview.ok
        ? { ok: true, plan: preview.plan }
        : { ok: false, reason: preview.reason, detail: preview.detail, plan: preview.plan });
    } catch (error) {
      log(structuredLog("error", "operator.clear_trip_preview_failed", {
        safe_error_code: "CLEAR_PREVIEW_FAILED",
        sqlstate: sqlstateOf(error),
      }));
      return reply.code(500).send({ error: "CLEAR_PREVIEW_FAILED" });
    }
  });

  app.post("/internal/operator/trips/:tripId/clear", async (request, reply) => {
    if (!dependencies.operator) return reply.code(503).send({ error: "OPERATOR_NOT_CONFIGURED" });
    if (!operatorAuth(request)) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    const params = request.params as Record<string, unknown>;
    const tripId = params?.tripId;
    if (typeof tripId !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });

    const body = (request.body ?? {}) as Record<string, unknown>;
    const confirm = typeof body.confirm === "string" ? body.confirm : "";

    // F7 — see the preview route's own comment just above.
    try {
      const result = await executeClear(dependencies.operator.db, tripId, confirm, "operator:api-key");
      if (!result.ok) {
        const status = result.reason === "TRIP_NOT_FOUND" ? 404
          : result.reason === "CONFIRMATION_REQUIRED" ? 400
          // CONFIRMATION_MISMATCH, EVER_PROVISIONED, PROFILE_SHARED_WITH_ANOTHER_TRIP,
          // OPEN_INTERVIEW_BINDING, JOB_IN_PROGRESS, UNREVOKED_SESSION
          : 409;
        return reply.code(status).send({ error: result.reason, detail: result.detail });
      }
      return reply.code(200).send({
        tripId: result.tripId,
        archiveId: result.archiveId,
        slugBefore: result.slugBefore,
        slugAfter: result.slugAfter,
        stepsPerformed: result.stepsPerformed,
      });
    } catch (error) {
      log(structuredLog("error", "operator.clear_trip_failed", {
        safe_error_code: "CLEAR_FAILED",
        sqlstate: sqlstateOf(error),
      }));
      return reply.code(500).send({ error: "CLEAR_FAILED" });
    }
  });

  // ── Super-admin dashboard, slice 1 (read-only) ───────────────────────────
  //
  // docs/sprint6-tracks.md decision 23. Every route here reads across ALL
  // trips — no trip id, no binding, no member scoping — which is why the gate
  // is a dedicated key (`AdminDependencies`, above) rather than a widened
  // version of any existing auth. Slice 2 (suspend/retry) is below, in its
  // own section — a mutation route, not a read, and each one documents the
  // authorization story beyond the shared key per decision 23.
  //
  // Every successful read also writes one row to `control_plane.audit_events`
  // (`recordAdminRead`) — "log who read what" — best-effort: a failure to
  // write the audit row must never turn a successful read into a 500, so it
  // is logged and swallowed rather than thrown.

  function adminAuth(request: { headers: unknown; ip?: string }): boolean {
    const deps = dependencies.admin;
    if (!deps) return false;
    const providedKey = (request.headers as Record<string, unknown>)["x-api-key"];
    if (typeof providedKey !== "string" || providedKey.length === 0) return false;
    return keyAttempt(adminKeyAttempts, request, timingSafeKeyMatch(providedKey, deps.apiKey));
  }

  async function auditAdminRead(action: string, targetRef: string): Promise<void> {
    try {
      await recordAdminRead(dependencies.admin!.db, action, targetRef);
    } catch (error) {
      log(structuredLog("warn", "admin.audit_write_failed", {
        safe_error_code: "ADMIN_AUDIT_WRITE_FAILED",
        sqlstate: sqlstateOf(error),
      }));
    }
  }

  function parseLimit(query: Record<string, unknown>): number | undefined {
    const raw = query.limit;
    if (typeof raw !== "string") return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  }

  function parseTimestamp(raw: unknown): Date | undefined {
    if (typeof raw !== "string" || raw.length === 0) return undefined;
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? undefined : d;
  }

  // GET /v1/admin/jobs — every trip's provisioning/activation/etc. jobs.
  // Query: tripId?, state?, jobType?, limit? (max 200), offset?
  app.get("/v1/admin/jobs", async (request, reply) => {
    if (!dependencies.admin) return reply.code(503).send({ error: "ADMIN_NOT_CONFIGURED" });
    if (!adminAuth(request)) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    const query = request.query as Record<string, unknown>;
    const tripId = typeof query.tripId === "string" ? query.tripId : undefined;
    const stateRaw = typeof query.state === "string" ? query.state : undefined;
    const jobTypeRaw = typeof query.jobType === "string" ? query.jobType : undefined;
    if (stateRaw !== undefined && !(JOB_STATES as readonly string[]).includes(stateRaw)) {
      return reply.code(400).send({ error: "INVALID_REQUEST" });
    }
    if (jobTypeRaw !== undefined && !(JOB_TYPES as readonly string[]).includes(jobTypeRaw)) {
      return reply.code(400).send({ error: "INVALID_REQUEST" });
    }
    const offsetRaw = query.offset;
    const offset = typeof offsetRaw === "string" && Number.isFinite(Number(offsetRaw)) ? Number(offsetRaw) : undefined;

    const result = await listJobs(dependencies.admin.db, {
      tripId, state: stateRaw as JobState | undefined, jobType: jobTypeRaw as JobType | undefined,
      limit: parseLimit(query), offset,
    });
    await auditAdminRead("admin.read.jobs", tripId ?? "all_trips");
    return reply.code(200).send(result);
  });

  // GET /v1/admin/funnel — signup/onboarding funnel counts and conversion
  // rates. Query: since? until? (ISO 8601 timestamps; both optional, no
  // window means all time).
  app.get("/v1/admin/funnel", async (request, reply) => {
    if (!dependencies.admin) return reply.code(503).send({ error: "ADMIN_NOT_CONFIGURED" });
    if (!adminAuth(request)) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    const query = request.query as Record<string, unknown>;
    const since = parseTimestamp(query.since);
    const until = parseTimestamp(query.until);
    if ((query.since !== undefined && since === undefined) || (query.until !== undefined && until === undefined)) {
      return reply.code(400).send({ error: "INVALID_REQUEST" });
    }

    const summary = await getFunnelSummary(dependencies.admin.db, { since, until });
    await auditAdminRead("admin.read.funnel", "all_trips");
    return reply.code(200).send(summary);
  });

  // GET /v1/admin/versions — the release registry (candidate/verified/
  // available/deprecated/retired), newest first. `promotedBy` passes through
  // `listReleasesForAdmin`'s read-time safety net (admin-dashboard.ts) rather
  // than the raw column, per the F1 boundary-review fix.
  app.get("/v1/admin/versions", async (request, reply) => {
    if (!dependencies.admin) return reply.code(503).send({ error: "ADMIN_NOT_CONFIGURED" });
    if (!adminAuth(request)) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    const releases = await listReleasesForAdmin(dependencies.admin.db);
    await auditAdminRead("admin.read.versions", "all_releases");
    return reply.code(200).send({ releases });
  });

  // GET /v1/admin/failures — recently failed jobs. Query: since? (ISO 8601),
  // limit? (max 200). Does NOT serve `result` — see admin-dashboard.ts's
  // module doc (F1, boundary review on PR #275): a job's `result` is
  // caller-shaped JSON with nothing in it this route is designed to need, and
  // `safeErrorCode` already is the safe channel for "what failed".
  app.get("/v1/admin/failures", async (request, reply) => {
    if (!dependencies.admin) return reply.code(503).send({ error: "ADMIN_NOT_CONFIGURED" });
    if (!adminAuth(request)) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    const query = request.query as Record<string, unknown>;
    const since = parseTimestamp(query.since);
    if (query.since !== undefined && since === undefined) return reply.code(400).send({ error: "INVALID_REQUEST" });

    const result = await listRedactedFailures(dependencies.admin.db, { since, limit: parseLimit(query) });
    await auditAdminRead("admin.read.failures", "all_trips");
    return reply.code(200).send(result);
  });

  // GET /v1/admin/audit — the append-only audit trail. Query: since?,
  // action?, limit? (max 200). `evidence` passes through a per-action
  // allow-list (`EVIDENCE_ALLOWLIST` / `projectEvidence`, admin-dashboard.ts)
  // rather than a deny-list — an action this codebase does not itself
  // produce gets `{}`, not a best-effort scrub (F1, boundary review on PR
  // #275). `actorRef`, `targetRef` and `action` itself all pass through
  // `safePlain` too — none of the three carries a DB-level format CHECK, so
  // none is served on trust (F1 round 2, findings R1/R3: `action` was still
  // raw, and the allow-list lookup could crash on an `action` shaped like a
  // JS built-in property name). Reading this route is itself audited, same
  // as every other route here — an admin read of the audit trail is still a
  // read of everyone's data.
  app.get("/v1/admin/audit", async (request, reply) => {
    if (!dependencies.admin) return reply.code(503).send({ error: "ADMIN_NOT_CONFIGURED" });
    if (!adminAuth(request)) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    const query = request.query as Record<string, unknown>;
    const since = parseTimestamp(query.since);
    if (query.since !== undefined && since === undefined) return reply.code(400).send({ error: "INVALID_REQUEST" });
    const action = typeof query.action === "string" ? query.action : undefined;

    const result = await listAuditEvents(dependencies.admin.db, { since, action, limit: parseLimit(query) });
    await auditAdminRead("admin.read.audit", "all_trips");
    return reply.code(200).send(result);
  });

  // GET /v1/admin/report — the dashboard's primary content per decision 23:
  // a daily rollup built from what has real data today (funnel_events, jobs,
  // releases). `notMeasuredYet` names the assistant-quality rates this is NOT
  // computing — see admin-dashboard.ts's module doc for why. Query: date?
  // (YYYY-MM-DD, UTC; defaults to today UTC).
  app.get("/v1/admin/report", async (request, reply) => {
    if (!dependencies.admin) return reply.code(503).send({ error: "ADMIN_NOT_CONFIGURED" });
    if (!adminAuth(request)) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    const query = request.query as Record<string, unknown>;
    const date = typeof query.date === "string" ? query.date : new Date().toISOString().slice(0, 10);
    if (!isValidReportDate(date)) return reply.code(400).send({ error: "INVALID_REQUEST" });

    const report = await getDailyReport(dependencies.admin.db, date);
    await auditAdminRead("admin.read.report", date);
    return reply.code(200).send(report);
  });

  // ── Super-admin dashboard, slice 2 (suspend/retry) ───────────────────────
  //
  // docs/sprint6-tracks.md decision 23: "the only part that needs boundary
  // review and server-side authorization." Each route below states its own
  // authorization story in admin-mutations.ts — the shared key proves WHO,
  // never WHY or UNDER WHAT CONDITIONS, which is what each mutation adds.
  // Audited atomically with the mutation itself (admin-mutations.ts writes
  // the audit row inside the same transaction, or best-effort right after
  // for retry's cross-connection case) — unlike slice 1's reads, there is no
  // separate `auditAdminMutation` call here to forget.

  // POST /v1/trips/:id/plan/retry already exists for the trip's OWNER
  // (above). This is the same mechanism (planner.ts's retryProvision, via
  // admin-mutations.ts's thin wrapper) for an arbitrary trip, gated by the
  // admin key instead of ownership — see admin-mutations.ts's module doc for
  // why that reuse is correct rather than a parallel implementation.
  app.post("/v1/admin/trips/:id/retry", async (request, reply) => {
    if (!dependencies.admin) return reply.code(503).send({ error: "ADMIN_NOT_CONFIGURED" });
    // #review 2026-10-03 [P1]: retryTripViaAdmin now issues the approval
    // retryProvision alone leaves pending (see its own comment) — that
    // needs planner.config's approval TTL/operator chat id, so this route
    // needs planner configured too, not just admin.
    if (!dependencies.planner) return reply.code(503).send({ error: "PLANNER_NOT_CONFIGURED" });
    if (!adminAuth(request)) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    const params = request.params as Record<string, unknown>;
    const tripId = params?.id;
    if (typeof tripId !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });

    const result = await retryTripViaAdmin(
      dependencies.admin.db,
      tripId,
      dependencies.planner.config.approvalTtlSeconds,
      dependencies.planner.config.operatorChatId,
    );
    if (!result.ok) {
      // The mapping is owner-ops.ts's, shared with the owner door (F7, AC-27): one meaning for each refusal code.
      return reply.code(retryRefusalStatus(result.reason)).send({ error: result.reason });
    }
    return reply.code(201).send(retrySuccessBody(result));
  });

  // POST /v1/admin/trips/:id/suspend — pauses job claiming for this trip
  // (migration 20261003060350's header: what suspend is and is not). Body:
  // { reason: string } — REQUIRED, 1-500 chars, no control characters; the
  // mandatory, audited justification that is this mutation's authorization
  // story beyond the shared key (admin-mutations.ts's module doc). Refused
  // with 400 before the database is ever touched when the reason does not
  // validate.
  app.post("/v1/admin/trips/:id/suspend", async (request, reply) => {
    if (!dependencies.admin) return reply.code(503).send({ error: "ADMIN_NOT_CONFIGURED" });
    if (!adminAuth(request)) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    const params = request.params as Record<string, unknown>;
    const tripId = params?.id;
    if (typeof tripId !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });

    const body = request.body as Record<string, unknown> | undefined;
    const validated = validateSuspendReason(body?.reason);
    if (!validated.ok) return reply.code(400).send({ error: validated.error });

    const result = await suspendTrip(dependencies.admin.db, tripId, validated.reason);
    if (!result.ok) {
      return reply.code(suspendRefusalStatus(result.reason)).send({ error: result.reason });
    }
    return reply.code(200).send({ tripId: result.tripId, suspendedAt: result.suspendedAt });
  });

  // POST /v1/admin/trips/:id/resume — reverses suspend. No reason required:
  // see admin-mutations.ts's module doc for why (it only undoes a pause that
  // was itself already justified).
  app.post("/v1/admin/trips/:id/resume", async (request, reply) => {
    if (!dependencies.admin) return reply.code(503).send({ error: "ADMIN_NOT_CONFIGURED" });
    if (!adminAuth(request)) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    const params = request.params as Record<string, unknown>;
    const tripId = params?.id;
    if (typeof tripId !== "string") return reply.code(400).send({ error: "INVALID_REQUEST" });

    const result = await resumeTrip(dependencies.admin.db, tripId);
    if (!result.ok) {
      return reply.code(resumeRefusalStatus(result.reason)).send({ error: result.reason });
    }
    return reply.code(200).send({ tripId: result.tripId, reapprovalNeeded: result.reapprovalNeeded });
  });

  // ── Per-trip feature switches (#567, slice S1) ───────────────────────────
  //
  // Operator-only, behind the same admin key as the rest of /v1/admin: no
  // organizer route and no companion tool reaches this. The trip a switch is
  // set for is named in the body by the operator, and nothing a trip itself
  // sends can change one. Everything uncertain is OFF (feature-switches.ts);
  // an unregistered name is refused, naming shared/feature-switches.js.
  //
  // GET  ?trip=<id|slug>   every registered switch with its value for that trip
  //                        and where the value came from; without ?trip, just
  //                        the registry.
  // POST { switch, enabled, scope: trip|all_trips|new_trips, trip?, live?, by? }
  //                        `live` is the operator's acknowledgement that the
  //                        change reaches trips in use (CLAUDE.md hard rule 2);
  //                        every-trip and future-trips always need it. The
  //                        history row is the audit record, written in the
  //                        same transaction as the change.
  // The status of each refusal is `FEATURE_SWITCH_STATUS` (owner-ops.ts), shared with the owner's switch route.

  app.get("/v1/admin/feature-switches", async (request, reply) => {
    if (!dependencies.admin) return reply.code(503).send({ error: "ADMIN_NOT_CONFIGURED" });
    if (!adminAuth(request)) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    const ref = (request.query as Record<string, unknown>)?.trip;
    if (ref === undefined) {
      await auditAdminRead("admin.read.feature_switches", "registry");
      return reply.code(200).send({ switches: listFeatureSwitches() });
    }
    if (typeof ref !== "string" || ref.length === 0) return reply.code(400).send({ error: "INVALID_REQUEST" });
    const trip = await findTrip(dependencies.admin.db, ref);
    if (!trip) return reply.code(404).send({ error: "TRIP_NOT_FOUND" });
    const switches = await describeFeatureSwitches(dependencies.admin.db, trip.id);
    await auditAdminRead("admin.read.feature_switches", trip.id);
    return reply.code(200).send({
      trip: { id: trip.id, slug: trip.slug, lifecycleState: trip.lifecycleState },
      switches,
    });
  });

  app.post("/v1/admin/feature-switches", async (request, reply) => {
    if (!dependencies.admin) return reply.code(503).send({ error: "ADMIN_NOT_CONFIGURED" });
    if (!adminAuth(request)) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    const body = request.body;
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      return reply.code(400).send({ error: "INVALID_REQUEST" });
    }
    const input = body as Record<string, unknown>;
    const result = await setFeatureSwitch(dependencies.admin.db, {
      switch: input.switch as string,
      enabled: input.enabled as boolean,
      scope: input.scope as "trip" | "all_trips" | "new_trips",
      trip: input.trip as string | undefined,
      live: input.live as boolean | undefined,
      by: (input.by as string | undefined) ?? "admin:api-key",
    });
    if (!result.ok) {
      return reply.code(FEATURE_SWITCH_STATUS[result.reason]).send({ error: result.reason, message: result.message });
    }
    // The row is committed. Tell the running site(s) now rather than at the next scheduled push. Never awaited and never allowed to
    // fail this answer: a push that does not get through is retried by the schedule (feature-push.ts).
    try { dependencies.featurePush?.kick(result.tripId); } catch { /* the dashboard write stands */ }
    return reply.code(200).send({
      switch: result.switch,
      scope: result.scope,
      tripId: result.tripId,
      previous: result.previous,
      enabled: result.enabled,
      effectiveFrom: result.effectiveFrom,
    });
  });

  // ── Hermes tool-outcome ingest ───────────────────────────────────────────
  //
  // The assistant-side half of the outcome-event pipeline (#177/#326): a
  // companion's Hermes plugin posts a batch of `{event_id, outcome,
  // tool_name, occurred_at?}` facts about its OWN trip-mcp tool calls —
  // `grounded_answer`, `failed_tool` or `missing_data` (the tool worked, the
  // trip's own data had nothing to answer with — the missing-information
  // control loop's detection signal, decision 22), never `answered`
  // (analytics/contract.ts). The request names the Hermes PROFILE
  // reporting, never a trip id; `hermes-ingest.ts` resolves the one trip
  // that profile belongs to (`trips.hermes_profile`) before anything is
  // written.
  //
  // #review 2026-10-06 [N2], PR review before the sprint-6 -> main merge:
  // this comment used to claim that resolution meant "a key leaked from one
  // trip's companion still cannot name another trip in the body." That is
  // false — ASSISTANT_EVENTS_INGEST_KEY is ONE shared key for every
  // companion (see server.ts), not one per trip, so any holder of it can
  // name ANY real profile and insert outcomes for that trip's analytics
  // (confirmed live). The attacker gets integrity only — poisoned
  // assistant-quality/missing-data metrics, not trip-data read access — and
  // this is dormant today: ASSISTANT_EVENTS_INGEST_KEY is unset everywhere,
  // so the route 503s before auth is even checked. Fixing this for real
  // needs a credential actually scoped to one profile (a per-trip key, or
  // an equivalent binding), which this one shared key cannot be made to do
  // no matter how the body is re-shaped — tracked as a precondition on
  // #327 before recording is ever turned on anywhere.
  //
  // Body: { profile: string, events: [{ event_id, outcome, tool_name, occurred_at? }] }
  // (at most hermes-ingest.ts's MAX_BATCH_SIZE entries). A profile with no trip,
  // or more than one, is a 404/409 and nothing is written; a malformed
  // profile or batch shape is 400 before the database is touched. A
  // per-event contract violation inside an otherwise-resolvable batch is
  // reported in `rejected`, exactly as the relay's own emitter batches are —
  // this never 500s for one bad row in a batch of otherwise-good ones.
  function assistantEventsIngestAuth(request: { headers: unknown }): boolean {
    const deps = dependencies.assistantEventsIngest;
    if (!deps) return false;
    const providedKey = (request.headers as Record<string, unknown>)["x-api-key"];
    return timingSafeKeyMatch(providedKey, deps.apiKey);
  }

  app.post("/internal/assistant-events/tool-outcomes", async (request, reply) => {
    if (!dependencies.assistantEventsIngest) return reply.code(503).send({ error: "ASSISTANT_EVENTS_INGEST_NOT_CONFIGURED" });
    if (!assistantEventsIngestAuth(request)) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    const body = (request.body ?? {}) as Record<string, unknown>;
    const result = await ingestHermesToolOutcomes(dependencies.assistantEventsIngest.db, body.profile, body.events);
    if (!result.ok) {
      const status = result.reason === "NO_TRIP" ? 404 : result.reason === "AMBIGUOUS_TRIP" ? 409 : 400;
      return reply.code(status).send({ error: result.reason, ...(result.detail ? { detail: result.detail } : {}) });
    }
    return reply.code(200).send({
      inserted: result.write.inserted,
      duplicates: result.write.duplicates,
      rejected: result.write.rejected,
    });
  });

  if (dependencies.portal) { app.get("/v1/auth/telegram", async (_request, reply) => reply.code(410).send({ error: "TELEGRAM_WEB_AUTH_RETIRED" })); registerPortalRoutes(app, { ...dependencies.portal, onFeatureChanged: (tripId: string) => dependencies.featurePush?.kick(tripId) }); }

  // The owner dashboard (slice S1). After the portal on purpose: the portal's boot check classifies every route registered while it
  // runs, and these are not portal routes (they have their own host, session and key rules).
  if (dependencies.owner) registerOwnerRoutes(app, dependencies.owner);

  if (dependencies.close) app.addHook("onClose", dependencies.close);
  return app;
}
