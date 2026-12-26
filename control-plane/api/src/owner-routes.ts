/**
 * `/v1/owner/*`: the owner dashboard's API (docs/specs/sprint-10/x-owner-dashboard.md, slice S1). Mounted only when the profile has an
 * `owner` block (config.ts); without one these routes do not exist and every one answers the same 404 as any unknown path.
 *
 * THE SURFACE IS SEPARATE, in four ways that each fail closed:
 *   1. HOST. One hook on the whole plugin: a request whose `Host` header is not the configured owner host, or that did not come through
 *      the owner server block of the portal's nginx (which alone adds `X-Kinerary-Owner-Vhost: 1`), is handed to the
 *      ordinary not-found handler (`reply.callNotFound()`), so it gets the answer, headers included, of a path that was never there
 *      (owner-dashboard-db.test.ts compares them, malformed bodies too). KNOWN GAP, from the boundary review: an unsupported
 *      Content-Type (415) and a path parameter over Fastify's length limit (414) are answered by the router before any hook, so on
 *      the wrong host they differ from an unknown path. That reveals only that this control plane has an owner block.
 *      The raw `Host` header is compared, not `request.hostname`: with `public_api.trust_proxy` set Fastify would read
 *      `X-Forwarded-Host`, which a caller can send.
 *   2. CREDENTIAL. An owner session (cookie `kit_owner_session`, never the organizer's `kit_session`) or an owner API key
 *      (`Authorization: Bearer kok_...`). The organizer's session, the admin key and the operator key are each refused here, and an
 *      owner session or key is not read by any organizer or admin route.
 *   3. SCOPE. A route is `read` (a session or any key), `act` (a session or an `act` key) or `session` (a person at the page: key
 *      management, which a key must not be able to do to itself).
 *   4. CSRF. A state-changing request from a session carries its CSRF header and, when the browser says where it came from, our own
 *      origin. A key is not a cookie and needs neither.
 *
 * NOTHING HERE SERVES A TRAVELLER'S MESSAGE TEXT. Responses carry ids, counts, states and timestamps (owner-queries.ts), and `Cache-Control: no-store`.
 * The one text served is the owner's own announcement draft (announcement-routes.ts).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { structuredLog } from "./redaction.js";
import {
  authenticateOwnerKey, confirmEnrolment, createOwnerKey, createOwnerSession, KEY_SCOPES, listOwnerKeys, loadOwnerSession, PhantomLockout,
  recordOwnerAudit, revokeOwnerKey, revokeOwnerSession, signIn, startEnrolment, sha256,
  type KeyScope, type OwnerAccount, type OwnerAuditAction, type OwnerSession,
} from "./owner-auth.js";
import { getAccount, listAccounts, listTrips, pageOf } from "./owner-queries.js";
import { parseUsageQuery, usageCoverage, usageReport } from "./owner-usage-queries.js";
import { USAGE_CSV_MAX_GROUPS, usageCsv, usageCsvFilename } from "./owner-usage-csv.js";
import { findPrice, insertPrice, listPrices, parsePriceInput } from "./usage-ledger.js";
import { registerAnnouncementRoutes, type AnnouncementDeps } from "./announcement-routes.js";
import { registerNewsUnsubscribeRoutes } from "./news-unsubscribe-routes.js";
import { registerLiveRoutes, type LiveDeps } from "./owner-live.js";
import { flightServiceReport, type FlightServiceSetup } from "./owner-flight-service.js";
import { timingSafeKeyMatch } from "./secure-compare.js";
import { registerOwnerModelRoutes, type OwnerModelsDeps } from "./owner-models.js";
import { registerHelpfulnessRoutes } from "./owner-helpfulness.js";
import { registerProviderStatusRoutes } from "./owner-provider-status.js";
import { registerAlertRoutes, type AlertRouteDeps } from "./owner-alerts.js";
import { registerOwnerOpsRoutes, type OwnerOpsDeps } from "./owner-ops.js";
import { passwordResetFacts, registerOwnerPasswordResetRoute, type OwnerPasswordResetDeps } from "./owner-password-reset.js";

export const OWNER_SESSION_COOKIE = "kit_owner_session";
export const OWNER_CSRF_COOKIE = "kit_owner_csrf";
const OWNER_PATH = "/v1/owner";
/** Set to "1" by web/nginx.owner.conf on what it proxies, stripped to nothing by web/nginx.conf (web/src/owner/owner-nginx.test.ts holds both). */
export const OWNER_VHOST_HEADER = "x-kinerary-owner-vhost";
const OWNER_VHOST_VALUE = "1";
/** C0 controls and DEL. A NUL among them is refused by Postgres text parameters (a raw 500 with the driver's message). */
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;
const ISSUER = "Kinerary owner";

export interface OwnerDependencies {
  db: pg.Pool;
  /** `owner.origin` normalised: scheme://host[:port]. */
  origin: string;
  /** The `host` of that origin: what the `Host` header must equal. */
  host: string;
  secureCookies: boolean;
  sessionTtlSeconds: number;
  log?: (line: string) => void;
  now?: () => number;
  /** Announcements to users (slice S6). Absent: the routes exist, but nothing can be sent and the preview says every channel is unavailable. */
  announcements?: AnnouncementDeps;
  /** The live view (slice S4). Absent (OWNER_LIVE_ENABLED is not 1): `/v1/owner/live*` is not mounted and answers the same 404 as any unknown path. */
  live?: LiveDeps;
  /** Provider credentials and the model chain per functionality (owner-models.ts). Absent: the lists answer, and saving a credential answers 503. */
  models?: OwnerModelsDeps;
  /** Provider status (owner-provider-status.ts): whether the daily check is switched on (OWNER_PROVIDER_CHECKS_ENABLED=1). Absent: off. The routes answer either way. */
  providerChecksEnabled?: boolean;
  /** Budget alerts (owner-alerts.ts): whether evaluation is switched on (OWNER_ALERTS_ENABLED=1) and where a notice would go. Absent: off, no destination. */
  alerts?: AlertRouteDeps;
  /** Operations (owner-ops.ts, F7): present only when OWNER_OPERATIONS_ENABLED is exactly 1. Absent: `/v1/owner/ops/*` is not mounted and answers the same 404 as any unknown path. */
  ops?: OwnerOpsDeps;
  /** Sending a person the self-service password reset (owner-password-reset.ts, F8): present only when OWNER_PASSWORD_RESET_ENABLED is exactly 1. Absent: the route is not mounted and answers the same 404 as any unknown path, and the account answer says `enabled: false`. */
  passwordReset?: OwnerPasswordResetDeps;
  /** The shared flight status service (docs/specs/sprint-9/x-flight-status-service.md): what this process did at start. Absent: the page says the feed is disabled. */
  flightService?: FlightServiceSetup;
}

interface OwnerContext {
  owner: OwnerAccount;
  via: "session" | "key";
  sessionId?: string;
  keyId?: string;
}

type Need = "read" | "act" | "session";

function parseCookies(header: unknown): Record<string, string> {
  if (typeof header !== "string") return {};
  return Object.fromEntries(header.split(";").flatMap((part) => {
    const index = part.indexOf("=");
    if (index < 1) return [];
    try { return [[part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1).trim())]]; } catch { return []; }
  }));
}

export function registerOwnerRoutes(app: FastifyInstance, deps: OwnerDependencies): void {
  const log = deps.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const now = deps.now ?? Date.now;
  const phantom = new PhantomLockout(now);
  const audit = (action: OwnerAuditAction, ownerId: string | null, target: string, evidence: Record<string, string | boolean | number> = {}) =>
    recordOwnerAudit(deps.db, action, { ownerId }, target, evidence, log);

  // Sign-in routes are open to anyone who can reach the host: a per-address budget keeps a guessing run (and the audit rows it would
  // write) bounded before the per-account lockout is even reached.
  const attempts = new Map<string, { count: number; expiresAt: number }>();
  const admit = (ip: string): boolean => {
    const t = now();
    for (const [key, entry] of attempts) if (entry.expiresAt <= t) attempts.delete(key);
    const previous = attempts.get(ip);
    if (previous && previous.count >= 20) return false;
    // Full: drop the oldest address rather than refuse every new one (a flood of distinct addresses must not lock the owner out).
    if (!previous && attempts.size >= 4096) attempts.delete(attempts.keys().next().value as string);
    attempts.set(ip, { count: (previous?.count ?? 0) + 1, expiresAt: previous?.expiresAt ?? t + 60_000 });
    return true;
  };

  const cookie = (name: string, value: string, options: { maxAge: number; httpOnly: boolean; path: string }): string =>
    `${name}=${encodeURIComponent(value)}; Path=${options.path}; SameSite=Strict${deps.secureCookies ? "; Secure" : ""}${options.httpOnly ? "; HttpOnly" : ""}; Max-Age=${options.maxAge}`;
  const setSessionCookies = (reply: FastifyReply, session: OwnerSession): void => {
    reply.header("set-cookie", [
      cookie(OWNER_SESSION_COOKIE, session.token, { maxAge: deps.sessionTtlSeconds, httpOnly: true, path: OWNER_PATH }),
      cookie(OWNER_CSRF_COOKIE, session.csrf, { maxAge: deps.sessionTtlSeconds, httpOnly: false, path: "/" }),
    ]);
  };
  const clearSessionCookies = (reply: FastifyReply): void => {
    reply.header("set-cookie", [
      cookie(OWNER_SESSION_COOKIE, "", { maxAge: 0, httpOnly: true, path: OWNER_PATH }),
      cookie(OWNER_CSRF_COOKIE, "", { maxAge: 0, httpOnly: false, path: "/" }),
    ]);
  };

  /** A present Origin that is not the owner origin (including the literal "null") is refused; an absent one is left to the CSRF token. */
  const originRefused = (request: FastifyRequest): boolean => request.headers.origin !== undefined && request.headers.origin !== deps.origin;

  /** Runs the credential, scope and CSRF checks. Sends the refusal itself and returns null, or returns who is calling. */
  async function guard(request: FastifyRequest, reply: FastifyReply, need: Need, mutation: boolean): Promise<OwnerContext | null> {
    // A database failure while the credential is being looked up must not reach the caller as the driver's own message: this runs before
    // anyone is authenticated, and the app has no error handler of its own. A fixed body, and the error code only in the log.
    try {
      return await checkCredential(request, reply, need, mutation);
    } catch (error) {
      const code = typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : "unknown";
      log(structuredLog("error", "owner.guard_failed", { code }));
      if (!reply.sent) reply.code(503).send({ error: "UNAVAILABLE" });
      return null;
    }
  }
  async function checkCredential(request: FastifyRequest, reply: FastifyReply, need: Need, mutation: boolean): Promise<OwnerContext | null> {
    const authorization = request.headers.authorization;
    if (authorization !== undefined) {
      const presented = /^Bearer (\S+)$/.exec(authorization)?.[1];
      const key = presented ? await authenticateOwnerKey(deps.db, presented) : null;
      if (!key) { reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" }); return null; }
      if (need === "session") {
        await audit("owner.key_denied", key.owner.id, key.keyId, { reason: "session_required" });
        reply.code(403).send({ error: "SESSION_REQUIRED" });
        return null;
      }
      if (need === "act" && key.scope !== "act") {
        await audit("owner.key_denied", key.owner.id, key.keyId, { reason: "scope", scope: key.scope });
        reply.code(403).send({ error: "INSUFFICIENT_SCOPE" });
        return null;
      }
      return { owner: key.owner, via: "key", keyId: key.keyId };
    }
    const cookies = parseCookies(request.headers.cookie);
    const session = await loadOwnerSession(deps.db, cookies[OWNER_SESSION_COOKIE] ?? "");
    if (!session) { reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" }); return null; }
    if (mutation) {
      if (originRefused(request)) { reply.code(403).send({ error: "ORIGIN_INVALID" }); return null; }
      const header = request.headers["x-csrf-token"];
      if (typeof header !== "string" || !cookies[OWNER_CSRF_COOKIE] || !timingSafeKeyMatch(header, cookies[OWNER_CSRF_COOKIE]!)
        || !timingSafeKeyMatch(sha256(header), session.csrfDigest)) {
        reply.code(403).send({ error: "CSRF_INVALID" });
        return null;
      }
    }
    return { owner: session.owner, via: "session", sessionId: session.sessionId };
  }

  /** A read of other people's data is an owner action too (as `/v1/admin/*` reads are audited): who, through what, and which. */
  const auditRead = (who: OwnerContext, action: OwnerAuditAction, target: string) =>
    audit(action, who.owner.id, target, { via: who.via, ...(who.keyId ? { keyRef: who.keyId } : {}) });

  app.register(async (scope) => {
    // The host gate, on every route of this plugin including ones added later. It runs AFTER the body is parsed (preValidation, not
    // onRequest) because an unknown path is parsed first too: a malformed body gets the same 400 on both, and only a well-formed
    // request reaches the 404. Nothing owner-specific (the `no-store` below) is added to an answer for any other host.
    // TWO conditions, one predicate, so the hook and the `no-store` header can never disagree: the Host is the owner host AND the
    // request came through the owner server block of the portal's nginx, which adds `X-Kinerary-Owner-Vhost: 1` (the organizer block
    // strips any client-sent copy). Without the second, an api profile that names the owner origin while nginx's OWNER_HOST is still its
    // `owner.invalid` default would serve the owner API on the organizer site, where the organizer app shares the origin.
    const onOwnerHost = (request: FastifyRequest): boolean =>
      String(request.headers.host ?? "").toLowerCase() === deps.host && request.headers[OWNER_VHOST_HEADER] === OWNER_VHOST_VALUE;
    scope.addHook("preValidation", async (request, reply) => {
      if (!onOwnerHost(request)) return reply.callNotFound();
      return undefined;
    });
    scope.addHook("onSend", async (request, reply, payload) => {
      if (onOwnerHost(request)) reply.header("cache-control", "no-store");
      return payload;
    });

    // ── Sign-in ────────────────────────────────────────────────────────────────

    scope.post("/v1/owner/auth/login", async (request, reply) => {
      if (originRefused(request)) return reply.code(403).send({ error: "ORIGIN_INVALID" });
      if (!admit(request.ip)) return reply.code(429).send({ error: "RATE_LIMITED" });
      const body = (request.body && typeof request.body === "object" ? request.body : {}) as Record<string, unknown>;
      const result = await signIn(deps.db, phantom, body, now());
      if (result.ok) {
        const session = await createOwnerSession(deps.db, result.owner.id, deps.sessionTtlSeconds);
        setSessionCookies(reply, session);
        await audit("owner.login", result.owner.id, result.owner.id, { ok: true, method: result.usedRecoveryCode ? "recovery_code" : "authenticator" });
        if (result.usedRecoveryCode) await audit("owner.recovery_code_used", result.owner.id, result.owner.id);
        return { owner: { id: result.owner.id, username: result.owner.username } };
      }
      // An account with no authenticator yet is refused here exactly as a wrong password is (signIn); its way in is enrol/start below.
      await failureAudit("login", result);
      return reply.code(result.error === "OWNER_LOCKED" ? 429 : 401).send({ error: result.error });
    });

    async function failureAudit(kind: "login" | "enrol", result: { error: string; ownerId?: string; lockedNow?: boolean }): Promise<void> {
      // A refusal for an account that is ALREADY locked is not audited again (one row per lockout, not one per guess).
      if (result.error === "OWNER_LOCKED" && !result.lockedNow) return;
      await audit("owner.login_failed", result.ownerId ?? null, result.ownerId ?? "owner_unknown", { reason: result.error === "OWNER_LOCKED" ? "locked" : "invalid_credentials", step: kind });
      if (result.lockedNow) await audit("owner.lockout", result.ownerId ?? null, result.ownerId ?? "owner_unknown", { minutes: 15 });
    }

    // Enrolment: the password AND the operator's one-time enrolment code prove who is asking, and the response shows the seed. It is
    // the ONLY way for an account without an authenticator to get going: sign-in does not hint at it (a right password there answers
    // 401 like a wrong one), so the page offers this step itself. Refused once an account is enrolled.
    scope.post("/v1/owner/auth/enrol/start", async (request, reply) => {
      if (originRefused(request)) return reply.code(403).send({ error: "ORIGIN_INVALID" });
      if (!admit(request.ip)) return reply.code(429).send({ error: "RATE_LIMITED" });
      const body = (request.body && typeof request.body === "object" ? request.body : {}) as Record<string, unknown>;
      const result = await startEnrolment(deps.db, phantom, body, ISSUER);
      if (!result.ok) {
        // An account that already has an authenticator answers exactly as a wrong password does: "already enrolled" would tell a
        // guesser that the password was right (login gives no such hint either).
        const refusal = result.error === "ALREADY_ENROLLED" ? { ...result, error: "INVALID_CREDENTIALS" as const } : result;
        await failureAudit("enrol", refusal);
        return reply.code(refusal.error === "OWNER_LOCKED" ? 429 : 401).send({ error: refusal.error });
      }
      await audit("owner.enrol_started", result.ownerId, result.ownerId);
      // The seed is in this response and nowhere else a person can read it again: the next call replaces it until it is confirmed.
      return { secret: result.secret, otpauthUri: result.uri };
    });

    scope.post("/v1/owner/auth/enrol/confirm", async (request, reply) => {
      if (originRefused(request)) return reply.code(403).send({ error: "ORIGIN_INVALID" });
      if (!admit(request.ip)) return reply.code(429).send({ error: "RATE_LIMITED" });
      const body = (request.body && typeof request.body === "object" ? request.body : {}) as Record<string, unknown>;
      const result = await confirmEnrolment(deps.db, phantom, body, now());
      if (!result.ok) {
        if (result.error === "ENROLMENT_NOT_STARTED") return reply.code(409).send({ error: "ENROLMENT_NOT_STARTED" });
        const refusal = result.error === "ALREADY_ENROLLED" ? { ...result, error: "INVALID_CREDENTIALS" as const } : result;
        await failureAudit("enrol", refusal);
        return reply.code(refusal.error === "OWNER_LOCKED" ? 429 : 401).send({ error: refusal.error });
      }
      const session = await createOwnerSession(deps.db, result.owner.id, deps.sessionTtlSeconds);
      setSessionCookies(reply, session);
      await audit("owner.enrolled", result.owner.id, result.owner.id);
      await audit("owner.login", result.owner.id, result.owner.id, { ok: true, method: "enrolment" });
      return { owner: { id: result.owner.id, username: result.owner.username }, recoveryCodes: result.recoveryCodes };
    });

    scope.post("/v1/owner/auth/logout", async (request, reply) => {
      const who = await guard(request, reply, "session", true);
      if (!who) return reply;
      await revokeOwnerSession(deps.db, who.sessionId!);
      clearSessionCookies(reply);
      await audit("owner.logout", who.owner.id, who.owner.id);
      return { ok: true };
    });

    scope.get("/v1/owner/session", async (request, reply) => {
      const who = await guard(request, reply, "read", false);
      if (!who) return reply;
      return { owner: { id: who.owner.id, username: who.owner.username }, via: who.via };
    });

    // ── Read routes (scope: read) ──────────────────────────────────────────────

    scope.get("/v1/owner/accounts", async (request, reply) => {
      const who = await guard(request, reply, "read", false);
      if (!who) return reply;
      await auditRead(who, "owner.read.accounts", "all_accounts");
      return listAccounts(deps.db, pageOf((request.query ?? {}) as Record<string, unknown>));
    });

    scope.get("/v1/owner/accounts/:id", async (request, reply) => {
      const who = await guard(request, reply, "read", false);
      if (!who) return reply;
      const accountId = String((request.params as { id?: unknown }).id ?? "");
      const account = CONTROL_CHARACTER.test(accountId) ? null : await getAccount(deps.db, accountId);
      if (account) await auditRead(who, "owner.read.account", account.id);
      // Whether the page may offer "send a password reset": the switch, and an email sign-in whose address this deployment can read.
      return account ? { ...account, passwordReset: await passwordResetFacts(deps.db, deps.passwordReset, account.id, log) } : reply.code(404).send({ error: "ACCOUNT_NOT_FOUND" });
    });

    scope.get("/v1/owner/trips", async (request, reply) => {
      const who = await guard(request, reply, "read", false);
      if (!who) return reply;
      await auditRead(who, "owner.read.trips", "all_trips");
      return listTrips(deps.db, pageOf((request.query ?? {}) as Record<string, unknown>));
    });

    // ── The shared flight status service ─────────────────────────────────────────
    // Counts and states only (owner-flight-service.ts): `read` scope, audited like the other reads.
    scope.get("/v1/owner/flight-service", async (request, reply) => {
      const who = await guard(request, reply, "read", false);
      if (!who) return reply;
      await auditRead(who, "owner.read.flight_service", "flight_service");
      return flightServiceReport(deps.db, deps.flightService ?? { started: false, reason: "no_key", order: [], providers: [] }, new Date(now()));
    });

    // ── Cost (slice S2) ────────────────────────────────────────────────────────
    // The two reads are `read` scope; setting a price (POST /v1/owner/prices, below) is `act`. The query string is checked against closed lists and strict shapes (owner-usage-queries.ts), and
    // a bad one is a 400 with a code, never the driver's message.

    scope.get("/v1/owner/usage", async (request, reply) => {
      const who = await guard(request, reply, "read", false);
      if (!who) return reply;
      const parsed = parseUsageQuery((request.query ?? {}) as Record<string, unknown>, new Date(now()));
      if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
      await auditRead(who, "owner.read.usage", `usage_by_${parsed.query.by}`);
      return usageReport(deps.db, parsed.query);
    });

    // What those totals leave out (owner dashboard F1): the companions the sweep could not read, and the no-cost calls by why.
    // The same range, trip and user filters as the report, so its split is over the same calls; a `by` is not needed and is ignored.
    scope.get("/v1/owner/usage/coverage", async (request, reply) => {
      const who = await guard(request, reply, "read", false);
      if (!who) return reply;
      const raw = (request.query ?? {}) as Record<string, unknown>;
      const parsed = parseUsageQuery({ from: raw.from, to: raw.to, trip: raw.trip, user: raw.user, by: "service" }, new Date(now()));
      if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
      await auditRead(who, "owner.read.usage", "usage_coverage");
      return usageCoverage(deps.db, parsed.query, new Date(now()));
    });

    // The same report as a file (AC-8: what the page's Download button does is an API action too). `read` scope, the same query
    // checks, the same audit action as the JSON read (its target says `usage_csv_by_<group>`). A `limit` in the query is ignored: a
    // file is never cut at the page's row limit, and one too long for a file is refused (413), not shortened.
    scope.get("/v1/owner/usage.csv", async (request, reply) => {
      const who = await guard(request, reply, "read", false);
      if (!who) return reply;
      const raw = { ...((request.query ?? {}) as Record<string, unknown>) };
      delete raw.limit;
      const parsed = parseUsageQuery(raw, new Date(now()));
      if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
      await auditRead(who, "owner.read.usage", `usage_csv_by_${parsed.query.by}`);
      const report = await usageReport(deps.db, { ...parsed.query, limit: USAGE_CSV_MAX_GROUPS });
      if (report.truncated) return reply.code(413).send({ error: "TOO_MANY_GROUPS" });
      return reply
        .header("content-type", "text/csv; charset=utf-8")
        .header("content-disposition", `attachment; filename="${usageCsvFilename(report)}"`)
        .header("x-content-type-options", "nosniff")
        .send(usageCsv(report));
    });

    scope.get("/v1/owner/prices", async (request, reply) => {
      const who = await guard(request, reply, "read", false);
      if (!who) return reply;
      await auditRead(who, "owner.read.prices", "model_prices");
      return { prices: await listPrices(deps.db) };
    });

    // A price is a dated fact and this only ever INSERTS one (usage-ledger.ts `insertPrice`): the same provider, model and instant a
    // second time is a 409 and changes nothing, and a later `from` adds a row without touching an earlier one. A `from` in the past is
    // 400 PRICE_IN_PAST: cost is computed at read time from the price in force at each call's time, so a backdated price would reprice
    // calls already recorded. Only the operator command can do that, with an explicit `--backdate`. `act` scope: a read key
    // is 403, a session needs its CSRF token. Same validation as the operator command (`parsePriceInput`).
    scope.post("/v1/owner/prices", async (request, reply) => {
      const who = await guard(request, reply, "act", true);
      if (!who) return reply;
      const raw = request.body && typeof request.body === "object" && !Array.isArray(request.body) ? request.body as Record<string, unknown> : {};
      const parsed = parsePriceInput({ provider: raw.provider, model: raw.model, input: raw.input, output: raw.output, from: raw.from }, new Date(now()));
      if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
      if (!(await insertPrice(deps.db, parsed, `owner:${who.owner.id}`))) return reply.code(409).send({ error: "PRICE_EXISTS" });
      await audit("owner.price_set", who.owner.id, `${parsed.provider}/${parsed.model}`, {
        via: who.via, ...(who.keyId ? { keyRef: who.keyId } : {}), effectiveFrom: parsed.effectiveFrom.toISOString(),
        inputUsdPerMillion: parsed.input, outputUsdPerMillion: parsed.output,
      });
      return reply.code(201).send({ price: await findPrice(deps.db, parsed.provider, parsed.model, parsed.effectiveFrom) });
    });
    // ── Announcements (slice S6): its own file, on this plugin's guard ─────────────
    registerAnnouncementRoutes({ scope, db: deps.db, deps: deps.announcements ?? {}, guard, audit, now });

    // ── Live view (slice S4): its own file, on this plugin's guard. Read scope only: it has no action. ────────────────
    if (deps.live) registerLiveRoutes({ scope, db: deps.db, deps: deps.live, guard, audit, now, log, cookieName: OWNER_SESSION_COOKIE });

    // ── Model settings: its own file, on this plugin's guard ─────────────────────────────────────────────────────
    registerOwnerModelRoutes({ scope, db: deps.db, deps: deps.models ?? {}, guard, audit, now });

    // ── Provider status and budget alerts (owner dashboard F6): their own files, on this plugin's guard ───────────
    registerProviderStatusRoutes({ scope, db: deps.db, deps: deps.models ?? {}, guard, audit, now, log, checksEnabled: deps.providerChecksEnabled === true });
    registerAlertRoutes({ scope, db: deps.db, deps: deps.models ?? {}, guard, audit, now, log, alerts: deps.alerts ?? { enabled: false, destination: "none" } });

    // ── Operations (owner dashboard F7): its own file, on this plugin's guard. Not registered at all unless switched on. ───────────
    if (deps.ops) registerOwnerOpsRoutes({ scope, db: deps.db, deps: deps.ops, guard, audit, now, log });

    // ── Password reset for a person (owner dashboard F8): its own file, on this plugin's guard. Not registered at all unless switched on. ──
    if (deps.passwordReset) registerOwnerPasswordResetRoute({ scope, db: deps.db, deps: deps.passwordReset, guard, audit, now, log });

    // ── Helpfulness scorecard (owner dashboard F5): its own file, on this plugin's guard. Read scope only. ──────────
    registerHelpfulnessRoutes({ scope, db: deps.db, guard, audit, now, log });

    // ── API keys ───────────────────────────────────────────────────────────────
    // Listing which keys exist is an `act` matter (a read key does not learn what other keys there are); making and revoking one is
    // for a person at the page only, so a leaked key cannot mint itself a successor.

    scope.get("/v1/owner/keys", async (request, reply) => {
      const who = await guard(request, reply, "act", false);
      if (!who) return reply;
      return { keys: await listOwnerKeys(deps.db, who.owner.id) };
    });

    scope.post("/v1/owner/keys", async (request, reply) => {
      const who = await guard(request, reply, "session", true);
      if (!who) return reply;
      const body = (request.body && typeof request.body === "object" ? request.body : {}) as Record<string, unknown>;
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (name.length < 1 || name.length > 80 || CONTROL_CHARACTER.test(name)) return reply.code(400).send({ error: "INVALID_NAME" });
      if (typeof body.scope !== "string" || !(KEY_SCOPES as readonly string[]).includes(body.scope)) return reply.code(400).send({ error: "INVALID_SCOPE" });
      const created = await createOwnerKey(deps.db, who.owner.id, name, body.scope as KeyScope);
      await audit("owner.key_created", who.owner.id, created.key.id, { scope: created.key.scope });
      return reply.code(201).send({ key: created.key, secret: created.secret });
    });

    scope.delete("/v1/owner/keys/:id", async (request, reply) => {
      const who = await guard(request, reply, "session", true);
      if (!who) return reply;
      const id = String((request.params as { id?: unknown }).id ?? "");
      if (!/^okey_[a-f0-9]{32}$/.test(id) || !(await revokeOwnerKey(deps.db, who.owner.id, id))) return reply.code(404).send({ error: "KEY_NOT_FOUND" });
      await audit("owner.key_revoked", who.owner.id, id);
      return { ok: true };
    });
  });

  // The unsubscribe link in an announcement email answers on the organizer portal's host, so it is NOT inside the plugin above.
  if (deps.announcements?.unsubscribe) registerNewsUnsubscribeRoutes(app, { db: deps.db, secret: deps.announcements.unsubscribe.secret, log });

  log(structuredLog("info", "owner.enabled", { effect: "/v1/owner/* answers on the configured owner host only" }));
}
