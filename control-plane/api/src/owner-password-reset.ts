/**
 * Owner dashboard F8, "send a password reset to a person" (docs/specs/sprint-10/x-owner-f8-admin-housekeeping.md, sections 3 and 4;
 * answers: "Built as: server and docs"). One route, `POST /v1/owner/accounts/:id/password-reset`, registered on the owner plugin's own host
 * gate and `guard` (owner-routes.ts), and only when `OWNER_PASSWORD_RESET_ENABLED` is exactly "1" (`ownerPasswordResetSetting`): with the
 * switch unset NOTHING is registered, so the route answers as any other unknown owner path does, whoever asks.
 *
 * IT WRAPS THE SELF-SERVICE RESET, IT DOES NOT COPY IT (F8-1). The route calls `startPasswordReset` (portal-email-auth.ts), the function the
 * portal's "forgot password" route calls, with the same context the portal builds: the portal's mailer, `web.public_origin`, the same
 * database. So the mail (`renderPortalMail`'s reset template), the token (single use, one hour, only its digest stored), the address
 * budgets (five an hour per address, sixty a minute for everyone, counted in `email_action_tokens`) and the "only the newest link works"
 * rule are exactly the self-service ones.
 *
 * WHERE THE LINK'S BASE COMES FROM. `publicOrigin` is `web.public_origin` from the architecture profile, handed in by server.ts. Nothing
 * from the owner's request (Host, Origin, X-Forwarded-*, Accept-Language) reaches the mail: a link built from a header would be a
 * reset-poisoning hole. The mail's language is fixed to English: the control plane stores no language for a person, and the owner's own
 * Accept-Language is not theirs.
 *
 * WHERE THE ADDRESS COMES FROM. The control plane keeps an email address as an irreversible digest (`password_credentials.email_digest`),
 * which cannot be mailed. The one mailable address is the organizers' store (organizer-addresses.ts: AES-256-GCM under
 * `owner.announcements.address_key_secret_ref`, read by user id, organizers only, captured at their next sign-in). So the route sends to an
 * account only when that store can read its address AND the address's digest is the digest of this account's own password sign-in. An
 * account that is not an organizer, or has not signed in since the key was set, or whose address no longer matches, answers 409
 * NO_EMAIL_SIGN_IN: the spec's "no password credential or no address". With no store at all (no key in the profile) the route answers 503
 * `unavailable`, not 409 for everyone. The address is held in a local variable for the one call and is never returned, logged or audited.
 *
 * WHAT 202 MEANS. `startPasswordReset` returns nothing and sends nothing, silently, when the address is over its hourly budget or the
 * account is not found, and it swallows a provider failure into a log line. So the mailer it is given is a wrapper that records whether
 * `send` was reached and whether it returned: `started: true` is answered only when the mailer accepted the message. Reached and thrown:
 * 503 `unavailable`. Not reached: the self-service budget refused it, answered 429 `too_soon` (nothing was sent).
 *
 * THE FIFTEEN MINUTES (F8-3). One accepted reset per account per fifteen minutes from this surface, read from the NEWEST
 * `owner.accounts.password_reset` audit row of that account whose outcome is `started` (the owner clock, `deps.now`, against the row's own timestamp; audit rows cannot be changed, so a test moves the clock), so it survives a restart and is the
 * same for every API process. A refused click is audited too but does not extend the window. A request for an account whose reset is
 * already being sent by this process is answered the same way, so two clicks together send one mail. The rule is as durable as the audit
 * write (`recordOwnerAudit` is best effort and logs its own failure); if that write fails the person can be mailed again, still inside
 * the self-service address budget.
 *
 * AUDIT. `owner.accounts.password_reset`, target the account id (a fixed word when the id is malformed), evidence `via`, `keyRef` (never
 * present: only a session reaches this route) and `outcome`, one of `started`, `unknown_account`, `unavailable`, `no_email_sign_in`,
 * `too_soon`, `send_failed`. Never the address, the token or the link, and no key of the evidence is named like a secret (the audit table's
 * own CHECK refuses that).
 *
 * WHO MAY (F8-2, AC-F8-2). A signed-in owner SESSION only, with its CSRF token and our origin: `guard(..., "session", true)`. Any owner key,
 * read or act, is refused 403 SESSION_REQUIRED before anything here runs, and so is the admin key and every other credential.
 *
 * NO DRIVER TEXT. A failure is a fixed `{"error":"unavailable"}` 500 and a log line with the error code only.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Mailer } from "./mailer.js";
import type { OwnerAuditAction } from "./owner-auth.js";
import type { Guard } from "./owner-models.js";
import { digestEmail } from "./password-identity.js";
import { normalizeEmail, startPasswordReset } from "./portal-email-auth.js";
import { structuredLog } from "./redaction.js";

// ── The switch ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** `OWNER_PASSWORD_RESET_ENABLED` is exactly "1". "true", "yes", " 1" and the unset variable are all off: a switch nobody recognises is off. */
export const ownerPasswordResetSetting = (env: Record<string, string | undefined>): { enabled: boolean; raw: string | null } => ({
  enabled: env.OWNER_PASSWORD_RESET_ENABLED === "1",
  raw: env.OWNER_PASSWORD_RESET_ENABLED ?? null,
});

/** What the route needs from the process (server.ts builds it from the portal's own settings). Absent parts make the route answer 503, never guess. */
export interface OwnerPasswordResetDeps {
  /** The portal's mailer (`web.email_provider`). Absent: 503. */
  mailer?: Mailer | undefined;
  /** `web.public_origin`: the base of the link in the mail. Never taken from a request. */
  publicOrigin?: string | undefined;
  /** The organizers' address store's reader (organizer-addresses.ts). Absent (no key in the profile): 503. */
  addressFor?: ((userId: string) => Promise<string | null>) | undefined;
  /** Where the self-service function's own log lines go (it logs a code, never an address). */
  emailLog?: ((line: string) => void) | undefined;
}

/** Said once at boot, either way, so a deployment that set the variable to something else is told that it is off, and one that cannot send is told why. */
export function announceOwnerPasswordReset(
  env: Record<string, string | undefined>, write: (line: string) => void, hasOwnerSurface: boolean, deps: OwnerPasswordResetDeps,
): boolean {
  const { enabled, raw } = ownerPasswordResetSetting(env);
  if (enabled && !hasOwnerSurface) {
    write(structuredLog("warn", "owner_password_reset.no_owner_block", { effect: "OWNER_PASSWORD_RESET_ENABLED is 1 but the profile has no valid owner block: there is no owner surface to mount the route on" }));
    return false;
  }
  if (enabled) {
    write(structuredLog("info", "owner_password_reset.enabled", {}));
    if (!deps.mailer || !deps.publicOrigin) write(structuredLog("warn", "owner_password_reset.no_mailer", { effect: "the portal has no mailer (web.email_provider): the route answers 503 and the account page shows no button" }));
    if (!deps.addressFor) write(structuredLog("warn", "owner_password_reset.no_address_store", { effect: "owner.announcements.address_key_secret_ref is not set: no address can be read, so the route answers 503 and the account page shows no button" }));
  } else if (raw !== null && raw !== "") {
    write(structuredLog("warn", "owner_password_reset.not_enabled", { effect: "OWNER_PASSWORD_RESET_ENABLED is set but is not exactly 1: the route is not mounted" }));
  }
  return enabled;
}

// ── Facts ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export const PASSWORD_RESET_WINDOW_MINUTES = 15;
const USER_ID_SHAPE = /^user_[A-Za-z0-9]{8,64}$/;

type Refusal = "unknown_account" | "unavailable" | "no_email_sign_in";

/**
 * Everything the route decides BEFORE it calls the self-service function: does the account exist, can this deployment send at all, and
 * is there an email sign-in whose address we can read. `address` is for the caller's one call and goes nowhere else.
 */
async function resolve(db: pg.Pool, deps: OwnerPasswordResetDeps, userId: string): Promise<{ ok: true; address: string } | { ok: false; refusal: Refusal }> {
  if (!USER_ID_SHAPE.test(userId)) return { ok: false, refusal: "unknown_account" };
  const user = await db.query<{ status: string; credential_digest: string | null }>(
    `SELECT u.status, (SELECT c.email_digest FROM control_plane.password_credentials c WHERE c.user_id = u.id) AS credential_digest
       FROM control_plane.users u WHERE u.id = $1 AND u.status <> 'deleted'`,
    [userId],
  );
  const row = user.rows[0];
  if (!row) return { ok: false, refusal: "unknown_account" };
  if (!deps.mailer || !deps.publicOrigin || !deps.addressFor) return { ok: false, refusal: "unavailable" };
  // The self-service function only resets an ACTIVE account that has a password credential; the spec's 409 is for one that has none.
  if (row.status !== "active" || row.credential_digest === null) return { ok: false, refusal: "no_email_sign_in" };
  const stored = await deps.addressFor(userId);
  const address = stored === null ? null : normalizeEmail(stored);
  // The address must be this account's own: the self-service function looks the account up by the address's digest, so a stored address
  // that digests to someone else's sign-in would start THEIR reset.
  if (address === null || digestEmail(address) !== row.credential_digest) return { ok: false, refusal: "no_email_sign_in" };
  return { ok: true, address };
}

/** The `passwordReset` part of the owner's account answer. `available` is true only where the route would not answer 409 or 503. */
export async function passwordResetFacts(
  db: pg.Pool, deps: OwnerPasswordResetDeps | undefined, userId: string, log: (line: string) => void,
): Promise<{ enabled: boolean; available: boolean }> {
  if (!deps) return { enabled: false, available: false };
  try {
    return { enabled: true, available: (await resolve(db, deps, userId)).ok };
  } catch (error) {
    log(structuredLog("error", "owner.password_reset_facts_failed", { code: codeOf(error) }));
    return { enabled: true, available: false };
  }
}

const codeOf = (error: unknown): string => (typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : "unknown");

// ── The route ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface OwnerPasswordResetContext {
  scope: FastifyInstance;
  db: pg.Pool;
  deps: OwnerPasswordResetDeps;
  guard: Guard;
  audit: (action: OwnerAuditAction, ownerId: string | null, target: string, evidence?: Record<string, string | boolean | number>) => Promise<void>;
  now: () => number;
  log: (line: string) => void;
}

export function registerOwnerPasswordResetRoute(ctx: OwnerPasswordResetContext): void {
  const { scope, db, deps, guard, audit, now, log } = ctx;
  /** Accounts whose reset this process is sending right now: a second click meanwhile is "too soon", not a second mail. */
  const inFlight = new Set<string>();
  const emailLog = deps.emailLog ?? ((line: string) => { process.stderr.write(`${line}\n`); });

  scope.post("/v1/owner/accounts/:id/password-reset", async (request: FastifyRequest, reply: FastifyReply) => {
    const who = await guard(request, reply, "session", true);
    if (!who) return reply;
    const userId = String((request.params as { id?: unknown } | undefined)?.id ?? "");
    const target = USER_ID_SHAPE.test(userId) ? userId : "invalid_id";
    const done = async (status: number, body: Record<string, unknown>, outcome: string) => {
      await audit("owner.accounts.password_reset", who.owner.id, target, { via: who.via, outcome });
      return reply.code(status).send(body);
    };
    try {
      const facts = await resolve(db, deps, userId);
      if (!facts.ok) {
        if (facts.refusal === "unknown_account") return await done(404, { error: "ACCOUNT_NOT_FOUND" }, "unknown_account");
        if (facts.refusal === "unavailable") return await done(503, { error: "unavailable" }, "unavailable");
        return await done(409, { error: "NO_EMAIL_SIGN_IN" }, "no_email_sign_in");
      }
      if (inFlight.has(userId)) return await done(429, { error: "too_soon" }, "too_soon");
      inFlight.add(userId);
      try {
        const recent = await db.query(
          `SELECT 1 FROM control_plane.audit_events
            WHERE action = 'owner.accounts.password_reset' AND target_ref = $1 AND evidence->>'outcome' IN ('started', 'send_failed')
              AND occurred_at > $2 LIMIT 1`,
          [userId, new Date(now() - PASSWORD_RESET_WINDOW_MINUTES * 60_000)],
        );
        if ((recent.rowCount ?? 0) > 0) return await done(429, { error: "too_soon" }, "too_soon");

        let reached = false;
        let accepted = false;
        const real = deps.mailer!;
        const tracking: Mailer = {
          async send(message) { reached = true; await real.send(message); accepted = true; },
        };
        await startPasswordReset(
          { db, mailer: tracking, publicOrigin: deps.publicOrigin!, log: emailLog },
          { email: facts.address, language: "en" },
        );
        if (accepted) return await done(202, { started: true }, "started");
        // Reached and refused by the provider: the self-service function has logged the provider's status. Not reached: its own budget said no.
        if (reached) return await done(503, { error: "unavailable" }, "send_failed");
        return await done(429, { error: "too_soon" }, "too_soon");
      } finally {
        inFlight.delete(userId);
      }
    } catch (error) {
      log(structuredLog("error", "owner.password_reset_failed", { code: codeOf(error) }));
      return reply.code(500).send({ error: "unavailable" });
    }
  });
}
