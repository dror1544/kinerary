/**
 * The owner's credential: accounts, sign-in, authenticator codes, recovery codes, sessions and API keys
 * (docs/specs/sprint-10/x-owner-dashboard.md, slice S1). Everything here talks to the four `owner_*` tables and to nothing the
 * organizer side owns: an owner is not a `users` row, so no join can turn one into the other.
 *
 * THE RULES THIS FILE HOLDS, each pinned by owner-auth-db.test.ts:
 *   - A password alone is never a session. Sign-in needs the password AND an authenticator code (or a recovery code, once).
 *   - An authenticator code is single-use: a step at or below `totp_last_step` is refused, so a code captured over a shoulder cannot
 *     be replayed inside its 30-second window.
 *   - FIVE FAILURES LOCK THE ACCOUNT FOR 15 MINUTES, counted BEFORE the guess is checked (`reserveAttempt`): the slot is taken in one
 *     atomic UPDATE, so two parallel guesses cannot both be the fifth, and a locked account is refused without its password being
 *     compared at all. A success resets the count.
 *   - An unknown username costs the same scrypt work as a wrong password and is locked the same way (an in-memory twin of the row), so
 *     neither the timing nor the lockout says whether a username exists.
 *   - Recovery codes and API keys are stored as digests and shown once. A recovery code is consumed by one UPDATE ... WHERE used_at IS NULL.
 *   - Every action writes an audit row that holds an id and a closed reason, never a username, a password, a code or a key.
 */
import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type pg from "pg";
import { hashPassword } from "./password-identity.js";
import { generateTotpSecret, matchTotp, otpauthUri } from "./owner-totp.js";

const scrypt = promisify(scryptCallback);

export const OWNER_MAX_FAILURES = 5;
export const OWNER_LOCKOUT_MINUTES = 15;
export const OWNER_PASSWORD_MIN_LENGTH = 12;
/** An upper bound on what is hashed: scrypt cost grows with the input, and the sign-in route is open to anyone. */
export const OWNER_PASSWORD_MAX_LENGTH = 256;
const RECOVERY_CODE_COUNT = 10;
const USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{2,63}$/;

export const sha256 = (value: string): string => `sha256:${createHash("sha256").update(value).digest("hex")}`;
const hex = (bytes: number): string => randomBytes(bytes).toString("hex");

// ── Passwords ──────────────────────────────────────────────────────────────────

/** Same format as password-identity.ts's `hashPassword` (`scrypt:<salt>:<digest>`); a test hashes with that and verifies with this. */
async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, salt, digest, extra] = stored.split(":");
  if (scheme !== "scrypt" || !salt || !digest || extra) return false;
  const derived = (await scrypt(password, salt, 32)) as Buffer;
  const expected = Buffer.from(digest, "base64url");
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

// A hash nobody holds the password to, for the unknown-username path: the same scrypt work, never a match.
const DUMMY_HASH = `scrypt:owner-unknown-username-dummy:${Buffer.alloc(32).toString("base64url")}`;

export function normaliseUsername(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim().toLowerCase();
  return USERNAME_PATTERN.test(name) ? name : null;
}

// ── Audit ──────────────────────────────────────────────────────────────────────

export type OwnerAuditAction =
  | "owner.login" | "owner.login_failed" | "owner.lockout" | "owner.logout"
  | "owner.enrol_started" | "owner.enrolled" | "owner.recovery_code_used"
  | "owner.key_created" | "owner.key_revoked" | "owner.key_denied"
  // The operator's bootstrap command (owner-cli.ts): actor is `operator:cli`, target is the owner's id.
  | "owner.read.accounts" | "owner.read.account" | "owner.read.trips" | "owner.read.usage" | "owner.read.prices" | "owner.price_set"
  | "owner.created" | "owner.unlocked" | "owner.disabled" | "owner.enabled" | "owner.second_factor_reset"
  | "owner.password_set"
  // Announcements (slice S6): ids and counts only.
  // The live view (slice S4): one row per stream opened and per snapshot read.
  | "owner.read.live" | "owner.read.live_snapshot" | "owner.read.flight_service"
  | "owner.read.announcements" | "owner.announcement.created" | "owner.announcement.updated" | "owner.announcement.test_sent"
  | "owner.announcement.sent" | "owner.announcement.consent_out"
  // Model settings (x-owner-model-settings.md): a provider or a task and an outcome. Never a credential or any part of one.
  | "owner.read.models" | "owner.model_credential.set" | "owner.model_credential.removed" | "owner.model_credential.tested"
  | "owner.model_chain.set" | "owner.model_chain.cleared"
  // The companions' saved chain (x-owner-f2-companion-delivery.md): provider and model names only.
  | "owner.models.companions.set" | "owner.models.companions.clear"
  // A chain for one trip or one account (x-owner-f3-scoped-bindings.md): the scope, the functionality and the model names only.
  | "owner.model_binding.set" | "owner.model_binding.cleared"
  // Strategy profiles and limits (x-owner-f4-strategy-profiles.md): ids, profile names, counts and chain text. Never a credential.
  | "owner.strategy_profile.saved" | "owner.strategy_profile.deleted" | "owner.account_strategy.set" | "owner.account_limits.set"
  // Provider status and budget alerts (x-owner-f6-provider-status-alerts.md): a count of keys checked, three thresholds. Never an outcome per key.
  | "owner.models.check" | "owner.alerts.settings"
  // Operations (x-owner-f7-operations.md): a trip or request id and the outcome code. Never a reason's text, never a person's data.
  | "owner.read.ops" | "owner.ops.retry" | "owner.ops.suspend" | "owner.ops.resume" | "owner.ops.switch" | "owner.ops.signup_decide"
  // Sending a person the self-service password reset (x-owner-f8-admin-housekeeping.md): the account id and an outcome code. Never the address, the token or the link.
  | "owner.accounts.password_reset";

/**
 * One row in `audit_events`, the table `/v1/admin/audit` reads. `actorRef` is `owner:<id>` or `owner:anonymous`; `targetRef` is an id.
 * Evidence keys are chosen to pass the table's own CHECK (`canonical_json_is_safe` refuses a key that looks like a token, password,
 * secret, credential or api key) and carry closed words only. NEVER the username typed on a failed sign-in: people type passwords there.
 * Best effort: a failed audit write is logged and does not change the answer to the person.
 */
export async function recordOwnerAudit(
  db: pg.Pool,
  action: OwnerAuditAction,
  actor: { ownerId: string | null; operator?: boolean },
  targetRef: string,
  evidence: Record<string, string | boolean | number> = {},
  log: (line: string) => void = () => {},
): Promise<void> {
  try {
    await db.query(
      `INSERT INTO control_plane.audit_events (id, actor_ref, action, target_ref, correlation_id, evidence, occurred_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, now())`,
      [`audit_${hex(12)}`, actor.operator ? "operator:cli" : actor.ownerId ? `owner:${actor.ownerId}` : "owner:anonymous", action, targetRef, `corr_${hex(8)}`, JSON.stringify(evidence)],
    );
  } catch {
    log(`{"level":"error","event":"owner.audit_write_failed","action":"${action}"}`);
  }
}

// ── Accounts ───────────────────────────────────────────────────────────────────

export interface OwnerAccount {
  id: string;
  username: string;
  enrolled: boolean;
}

export const OWNER_ENROLMENT_TOKEN_HOURS = 24;

/** Five groups of four characters (100 bits). Typed by a person from the operator's screen, so the alphabet leaves out look-alikes. */
function newEnrolmentToken(): string {
  const chars = Array.from(randomBytes(20), (byte) => RECOVERY_ALPHABET[byte % RECOVERY_ALPHABET.length]).join("");
  return [0, 4, 8, 12, 16].map((i) => chars.slice(i, i + 4)).join("-");
}
const normaliseToken = (value: unknown): string => (typeof value === "string" ? value.replace(/[\s-]/g, "").toUpperCase() : "");

/**
 * Makes a fresh one-time enrolment code for an account, valid for 24 hours, replacing any earlier one. Returned ONCE, to the operator
 * running the command; only its digest is stored. Enrolment (start and confirm) needs it in addition to the password.
 */
async function issueEnrolmentToken(db: pg.Pool | pg.PoolClient, ownerId: string): Promise<string> {
  const token = newEnrolmentToken();
  await db.query(
    `UPDATE control_plane.owner_accounts SET enrolment_token_digest = $2, enrolment_token_expires_at = now() + make_interval(hours => $3) WHERE id = $1`,
    [ownerId, sha256(normaliseToken(token)), OWNER_ENROLMENT_TOKEN_HOURS],
  );
  return token;
}

export type CreateOwnerResult = { ok: true; ownerId: string; enrolmentToken: string } | { ok: false; error: "INVALID_USERNAME" | "PASSWORD_TOO_SHORT" | "PASSWORD_TOO_LONG" | "USERNAME_TAKEN" };

/**
 * Creates an owner account with a password and NO authenticator seed: enrolment happens at the first sign-in (the person scans it from
 * their own screen), so nothing the operator running this ever sees can sign in by itself.
 */
export async function createOwnerAccount(db: pg.Pool, usernameInput: string, password: string): Promise<CreateOwnerResult> {
  const username = normaliseUsername(usernameInput);
  if (!username) return { ok: false, error: "INVALID_USERNAME" };
  if (password.length < OWNER_PASSWORD_MIN_LENGTH) return { ok: false, error: "PASSWORD_TOO_SHORT" };
  if (password.length > OWNER_PASSWORD_MAX_LENGTH) return { ok: false, error: "PASSWORD_TOO_LONG" };
  const ownerId = `ownr_${hex(16)}`;
  const inserted = await db.query(
    `INSERT INTO control_plane.owner_accounts (id, username, password_hash) VALUES ($1, $2, $3)
     ON CONFLICT (username) DO NOTHING RETURNING id`,
    [ownerId, username, await hashPassword(password)],
  );
  if (inserted.rowCount !== 1) return { ok: false, error: "USERNAME_TAKEN" };
  return { ok: true, ownerId, enrolmentToken: await issueEnrolmentToken(db, ownerId) };
}

/** For the operator's command: owners and whether each has an authenticator, never a hash or a seed. */
export async function listOwners(db: pg.Pool): Promise<Array<{ id: string; username: string; enrolled: boolean; disabled: boolean; lastLoginAt: string | null }>> {
  const result = await db.query<{ id: string; username: string; enrolled: boolean; disabled: boolean; last_login_at: Date | null }>(
    `SELECT id, username, (totp_enrolled_at IS NOT NULL) AS enrolled, (disabled_at IS NOT NULL) AS disabled, last_login_at
       FROM control_plane.owner_accounts ORDER BY created_at, id`,
  );
  return result.rows.map((r) => ({ id: r.id, username: r.username, enrolled: r.enrolled, disabled: r.disabled, lastLoginAt: r.last_login_at?.toISOString() ?? null }));
}

/** Ends every session and revokes every API key the owner holds. Both are rows with a `revoked_at`, so it is final: nothing un-revokes. */
async function endAllCredentials(db: pg.PoolClient, ownerId: string): Promise<void> {
  await db.query("UPDATE control_plane.owner_sessions SET revoked_at = now() WHERE owner_id = $1 AND revoked_at IS NULL", [ownerId]);
  await db.query("UPDATE control_plane.owner_api_keys SET revoked_at = now() WHERE owner_id = $1 AND revoked_at IS NULL", [ownerId]);
}

/**
 * Turns an account off (or back on). OFF REVOKES every session and API key, in the same transaction: `disabled_at` alone only masked
 * them, so `enable` brought back every old credential (boundary review of #790). Enabling revives nothing; the owner signs in again
 * and makes new keys. Returns the account's id, or null.
 */
export async function setOwnerDisabled(db: pg.Pool, usernameInput: string, disabled: boolean): Promise<string | null> {
  const username = normaliseUsername(usernameInput);
  if (!username) return null;
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query<{ id: string }>(
      "UPDATE control_plane.owner_accounts SET disabled_at = CASE WHEN $2 THEN COALESCE(disabled_at, now()) ELSE NULL END WHERE username = $1 RETURNING id", [username, disabled],
    );
    const id = result.rows[0]?.id ?? null;
    if (id && disabled) await endAllCredentials(client, id);
    await client.query("COMMIT");
    return id;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* ignore */ }
    throw error;
  } finally {
    client.release();
  }
}

export type SetPasswordResult = { ok: true; ownerId: string } | { ok: false; error: "PASSWORD_TOO_SHORT" | "PASSWORD_TOO_LONG" | "NO_SUCH_OWNER" };

/**
 * The operator's way to change an owner's password (owner-cli.ts `set-password`; no route calls this). Every session and API key ends in
 * the same transaction: a password is changed because it may be known to someone else, and what that someone opened with it must close.
 * The authenticator, the recovery codes and any lockout are left as they are. Never reads the old password.
 */
export async function setOwnerPassword(db: pg.Pool, usernameInput: string, password: string): Promise<SetPasswordResult> {
  const username = normaliseUsername(usernameInput);
  if (!username) return { ok: false, error: "NO_SUCH_OWNER" };
  if (password.length < OWNER_PASSWORD_MIN_LENGTH) return { ok: false, error: "PASSWORD_TOO_SHORT" };
  if (password.length > OWNER_PASSWORD_MAX_LENGTH) return { ok: false, error: "PASSWORD_TOO_LONG" };
  const passwordHash = await hashPassword(password);
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query<{ id: string }>("UPDATE control_plane.owner_accounts SET password_hash = $2 WHERE username = $1 RETURNING id", [username, passwordHash]);
    const id = result.rows[0]?.id;
    if (!id) { await client.query("ROLLBACK"); return { ok: false, error: "NO_SUCH_OWNER" }; }
    await endAllCredentials(client, id);
    await client.query("COMMIT");
    return { ok: true, ownerId: id };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* ignore */ }
    throw error;
  } finally {
    client.release();
  }
}

/** Ends a lockout early (the operator's command): the account can be tried again at once. Returns its id, or null. */
export async function unlockOwner(db: pg.Pool, usernameInput: string): Promise<string | null> {
  const username = normaliseUsername(usernameInput);
  if (!username) return null;
  const result = await db.query<{ id: string }>(
    "UPDATE control_plane.owner_accounts SET failed_attempts = 0, locked_until = NULL WHERE username = $1 RETURNING id", [username],
  );
  return result.rows[0]?.id ?? null;
}

/**
 * The way back in when the authenticator AND every recovery code are lost: forgets the seed and the codes, ends every session, revokes every API key and
 * issues a new one-time enrolment code (returned once); the next sign-in with the password and that code enrols again. The operator's command only: no route calls this.
 */
export async function resetSecondFactor(db: pg.Pool, usernameInput: string): Promise<{ ownerId: string; enrolmentToken: string } | null> {
  const username = normaliseUsername(usernameInput);
  if (!username) return null;
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const row = await client.query<{ id: string }>(
      `UPDATE control_plane.owner_accounts SET totp_secret = NULL, totp_enrolled_at = NULL, totp_last_step = NULL, failed_attempts = 0, locked_until = NULL
        WHERE username = $1 RETURNING id`, [username]);
    const id = row.rows[0]?.id;
    if (!id) { await client.query("ROLLBACK"); return null; }
    await client.query("DELETE FROM control_plane.owner_recovery_codes WHERE owner_id = $1", [id]);
    // Sessions and keys both: a key made while the second factor was in doubt must not survive its reset.
    await endAllCredentials(client, id);
    const enrolmentToken = await issueEnrolmentToken(client, id);
    await client.query("COMMIT");
    return { ownerId: id, enrolmentToken };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* ignore */ }
    throw error;
  } finally {
    client.release();
  }
}

interface OwnerRow {
  id: string;
  username: string;
  password_hash: string;
  totp_secret: string | null;
  totp_enrolled_at: Date | null;
  disabled_at: Date | null;
  enrolment_token_digest: string | null;
  token_live: boolean;
}

/** An in-memory twin of the lockout for usernames that have no row, so "locked" cannot be used to learn which usernames exist. */
export class PhantomLockout {
  private readonly attempts = new Map<string, { count: number; lockedUntil: number }>();
  constructor(private readonly now: () => number = Date.now) {}

  /** Takes an attempt slot: "locked" (nothing counted), "ok", or "just_locked" for the fifth, exactly as the account row behaves. */
  reserve(name: string): "ok" | "locked" | "just_locked" {
    const now = this.now();
    for (const [key, entry] of this.attempts) if (entry.lockedUntil !== 0 && entry.lockedUntil <= now) this.attempts.delete(key);
    const entry = this.attempts.get(name);
    if (entry && entry.lockedUntil > now) return "locked";
    if (!entry && this.attempts.size >= 4096) this.attempts.delete(this.attempts.keys().next().value as string);
    const count = (entry?.count ?? 0) + 1;
    const lock = count >= OWNER_MAX_FAILURES;
    this.attempts.set(name, { count, lockedUntil: lock ? now + OWNER_LOCKOUT_MINUTES * 60_000 : 0 });
    return lock ? "just_locked" : "ok";
  }
}

/**
 * Takes one attempt slot in a single UPDATE (see the file header). Returns false when the account is locked right now or does not exist.
 * The count restarts from zero once a lock has run out; the fifth slot sets the lock, so the sixth attempt is refused unchecked.
 */
async function reserveAttempt(db: pg.Pool, ownerId: string): Promise<{ allowed: boolean; lockedNow: boolean }> {
  const result = await db.query<{ failed_attempts: number; locked_until: Date | null }>(
    `UPDATE control_plane.owner_accounts a
        SET failed_attempts = s.n + 1,
            locked_until = CASE WHEN s.n + 1 >= $2 THEN now() + make_interval(mins => $3) ELSE NULL END
       FROM (SELECT id, locked_until AS lu,
                    CASE WHEN locked_until IS NOT NULL AND locked_until <= now() THEN 0 ELSE failed_attempts END AS n
               FROM control_plane.owner_accounts WHERE id = $1 FOR UPDATE) s
      WHERE a.id = s.id AND NOT (s.lu IS NOT NULL AND s.lu > now())
      RETURNING a.failed_attempts, a.locked_until`,
    [ownerId, OWNER_MAX_FAILURES, OWNER_LOCKOUT_MINUTES],
  );
  const row = result.rows[0];
  return { allowed: row !== undefined, lockedNow: row?.locked_until != null && row.failed_attempts >= OWNER_MAX_FAILURES };
}

async function clearFailures(db: pg.Pool, ownerId: string): Promise<void> {
  await db.query("UPDATE control_plane.owner_accounts SET failed_attempts = 0, locked_until = NULL WHERE id = $1", [ownerId]);
}

export type PasswordStep =
  | { kind: "locked"; ownerId?: string; lockedNow?: boolean }
  | { kind: "invalid"; ownerId?: string }
  | { kind: "ok"; owner: OwnerRow; justLocked: boolean };

/**
 * Takes an attempt slot, then checks the password with the same work whether or not the username exists. Does NOT reset the count: the
 * caller does that when the whole sign-in (password and second factor) succeeds.
 */
async function passwordStep(db: pg.Pool, phantom: PhantomLockout, usernameInput: unknown, password: unknown): Promise<PasswordStep> {
  const username = normaliseUsername(usernameInput);
  const given = typeof password === "string" && password.length <= OWNER_PASSWORD_MAX_LENGTH ? password : "";
  const row = username
    ? (await db.query<OwnerRow>(
      `SELECT id, username, password_hash, totp_secret, totp_enrolled_at, disabled_at, enrolment_token_digest,
              (enrolment_token_expires_at IS NOT NULL AND enrolment_token_expires_at > now()) AS token_live
         FROM control_plane.owner_accounts WHERE username = $1`, [username],
    )).rows[0]
    : undefined;
  if (!row) {
    const slot = phantom.reserve(username ?? "");
    if (slot === "locked") return { kind: "locked" };
    await verifyPassword(given, DUMMY_HASH);
    return slot === "just_locked" ? { kind: "locked" } : { kind: "invalid" };
  }
  const slot = await reserveAttempt(db, row.id);
  if (!slot.allowed) return { kind: "locked", ownerId: row.id, lockedNow: false };
  const matches = await verifyPassword(given, row.password_hash);
  if (!matches || row.disabled_at) return slot.lockedNow ? { kind: "locked", ownerId: row.id, lockedNow: true } : { kind: "invalid", ownerId: row.id };
  return { kind: "ok", owner: row, justLocked: slot.lockedNow };
}

export type LoginResult =
  | { ok: true; owner: OwnerAccount; usedRecoveryCode: boolean }
  | { ok: false; error: "INVALID_CREDENTIALS" | "OWNER_LOCKED"; ownerId?: string; lockedNow?: boolean };

/** The one function that turns username + password + code (or recovery code) into a signed-in owner, or a closed reason. */
export async function signIn(
  db: pg.Pool,
  phantom: PhantomLockout,
  input: { username?: unknown; password?: unknown; code?: unknown; recoveryCode?: unknown },
  nowMs: number = Date.now(),
): Promise<LoginResult> {
  const step = await passwordStep(db, phantom, input.username, input.password);
  if (step.kind === "locked") return { ok: false, error: "OWNER_LOCKED", ...(step.ownerId ? { ownerId: step.ownerId } : {}), lockedNow: step.lockedNow ?? false };
  if (step.kind === "invalid") return { ok: false, error: "INVALID_CREDENTIALS", ...(step.ownerId ? { ownerId: step.ownerId } : {}) };
  const { owner } = step;
  const failed = (): LoginResult => ({ ok: false, error: step.justLocked ? "OWNER_LOCKED" : "INVALID_CREDENTIALS", ownerId: owner.id, lockedNow: step.justLocked });

  // A correct password on an account that has no authenticator yet is answered EXACTLY like a wrong one, and the attempt stays counted
  // (boundary review of #790): a different answer would tell a guesser the password was right, and resetting the count would let them
  // keep guessing. The way forward is enrolment, which needs the password AND the operator's one-time code (startEnrolment).
  if (!owner.totp_enrolled_at || !owner.totp_secret) return failed();

  if (typeof input.recoveryCode === "string" && input.recoveryCode.trim() !== "") {
    const used = await db.query(
      `UPDATE control_plane.owner_recovery_codes SET used_at = now()
        WHERE owner_id = $1 AND code_digest = $2 AND used_at IS NULL RETURNING id`,
      [owner.id, sha256(normaliseRecoveryCode(input.recoveryCode))],
    );
    if (used.rowCount !== 1) return failed();
    await clearFailures(db, owner.id);
    return { ok: true, owner: { id: owner.id, username: owner.username, enrolled: true }, usedRecoveryCode: true };
  }

  const matched = typeof input.code === "string" ? matchTotp(owner.totp_secret, input.code.trim(), nowMs) : null;
  if (matched === null) return failed();
  const accepted = await db.query(
    `UPDATE control_plane.owner_accounts SET totp_last_step = $2
      WHERE id = $1 AND (totp_last_step IS NULL OR totp_last_step < $2) RETURNING id`,
    [owner.id, matched],
  );
  if (accepted.rowCount !== 1) return failed(); // this step's code was already used
  await clearFailures(db, owner.id);
  await db.query("UPDATE control_plane.owner_accounts SET last_login_at = now() WHERE id = $1", [owner.id]);
  return { ok: true, owner: { id: owner.id, username: owner.username, enrolled: true }, usedRecoveryCode: false };
}

// ── Enrolment ─────────────────────────────────────────────────────────────────

/** True when the presented enrolment code is this account's live one. Constant-time over fixed-length digests. */
function tokenMatches(owner: OwnerRow, presented: unknown): boolean {
  const given = Buffer.from(sha256(normaliseToken(presented)));
  const stored = Buffer.from(owner.enrolment_token_digest ?? sha256("no code was issued"));
  return timingSafeEqual(given, stored) && owner.enrolment_token_digest !== null && owner.token_live;
}

export type EnrolStartResult =
  | { ok: true; ownerId: string; secret: string; uri: string }
  | { ok: false; error: "INVALID_CREDENTIALS" | "OWNER_LOCKED" | "ALREADY_ENROLLED"; ownerId?: string; lockedNow?: boolean };

/**
 * Shows the seed for an account whose authenticator is not confirmed yet, after a correct password. A fresh seed each call, so an
 * abandoned one is never kept. Once an account is enrolled this refuses: a stolen password must not be able to replace the second factor.
 */
export async function startEnrolment(
  db: pg.Pool, phantom: PhantomLockout, input: { username?: unknown; password?: unknown; enrolmentToken?: unknown }, issuer: string,
): Promise<EnrolStartResult> {
  const step = await passwordStep(db, phantom, input.username, input.password);
  if (step.kind === "locked") return { ok: false, error: "OWNER_LOCKED", ...(step.ownerId ? { ownerId: step.ownerId } : {}), lockedNow: step.lockedNow ?? false };
  if (step.kind === "invalid") return { ok: false, error: "INVALID_CREDENTIALS", ...(step.ownerId ? { ownerId: step.ownerId } : {}) };
  const { owner } = step;
  // The attempt that locks the account answers as a lock whatever the password was, so a right password is not told apart by it.
  if (step.justLocked) return { ok: false, error: "OWNER_LOCKED", ownerId: owner.id, lockedNow: true };
  if (owner.totp_enrolled_at) return { ok: false, error: "ALREADY_ENROLLED", ownerId: owner.id };
  // Without the operator's one-time code the answer is the one a wrong password gets: the attempt is already counted.
  if (!tokenMatches(owner, input.enrolmentToken)) return { ok: false, error: "INVALID_CREDENTIALS", ownerId: owner.id };
  const secret = generateTotpSecret();
  const stored = await db.query(
    "UPDATE control_plane.owner_accounts SET totp_secret = $2 WHERE id = $1 AND totp_enrolled_at IS NULL RETURNING id", [owner.id, secret],
  );
  if (stored.rowCount !== 1) return { ok: false, error: "ALREADY_ENROLLED", ownerId: owner.id };
  await clearFailures(db, owner.id);
  return { ok: true, ownerId: owner.id, secret, uri: otpauthUri(secret, owner.username, issuer) };
}

export type EnrolConfirmResult =
  | { ok: true; owner: OwnerAccount; recoveryCodes: string[] }
  | { ok: false; error: "INVALID_CREDENTIALS" | "OWNER_LOCKED" | "ALREADY_ENROLLED" | "ENROLMENT_NOT_STARTED"; ownerId?: string; lockedNow?: boolean };

/** Proves the person holds the seed (a code from it), then turns the second factor on and returns the ten recovery codes, once. */
export async function confirmEnrolment(
  db: pg.Pool, phantom: PhantomLockout, input: { username?: unknown; password?: unknown; code?: unknown; enrolmentToken?: unknown }, nowMs: number = Date.now(),
): Promise<EnrolConfirmResult> {
  const step = await passwordStep(db, phantom, input.username, input.password);
  if (step.kind === "locked") return { ok: false, error: "OWNER_LOCKED", ...(step.ownerId ? { ownerId: step.ownerId } : {}), lockedNow: step.lockedNow ?? false };
  if (step.kind === "invalid") return { ok: false, error: "INVALID_CREDENTIALS", ...(step.ownerId ? { ownerId: step.ownerId } : {}) };
  const { owner } = step;
  if (step.justLocked) return { ok: false, error: "OWNER_LOCKED", ownerId: owner.id, lockedNow: true };
  if (owner.totp_enrolled_at) return { ok: false, error: "ALREADY_ENROLLED", ownerId: owner.id };
  if (!tokenMatches(owner, input.enrolmentToken)) return { ok: false, error: "INVALID_CREDENTIALS", ownerId: owner.id };
  if (!owner.totp_secret) return { ok: false, error: "ENROLMENT_NOT_STARTED", ownerId: owner.id };
  const matched = typeof input.code === "string" ? matchTotp(owner.totp_secret, input.code.trim(), nowMs) : null;
  if (matched === null) return { ok: false, error: step.justLocked ? "OWNER_LOCKED" : "INVALID_CREDENTIALS", ownerId: owner.id, lockedNow: step.justLocked };

  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const turnedOn = await client.query(
      `UPDATE control_plane.owner_accounts SET totp_enrolled_at = now(), totp_last_step = $2, failed_attempts = 0, locked_until = NULL, last_login_at = now(),
              enrolment_token_digest = NULL, enrolment_token_expires_at = NULL
        WHERE id = $1 AND totp_enrolled_at IS NULL AND totp_secret = $3 RETURNING id`,
      [owner.id, matched, owner.totp_secret],
    );
    if (turnedOn.rowCount !== 1) { await client.query("ROLLBACK"); return { ok: false, error: "ALREADY_ENROLLED", ownerId: owner.id }; }
    const codes: string[] = [];
    for (let i = 0; i < RECOVERY_CODE_COUNT; i += 1) {
      const code = newRecoveryCode();
      codes.push(code);
      await client.query(
        "INSERT INTO control_plane.owner_recovery_codes (id, owner_id, code_digest) VALUES ($1, $2, $3)",
        [`orec_${hex(16)}`, owner.id, sha256(normaliseRecoveryCode(code))],
      );
    }
    await client.query("COMMIT");
    return { ok: true, owner: { id: owner.id, username: owner.username, enrolled: true }, recoveryCodes: codes };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* ignore */ }
    throw error;
  } finally {
    client.release();
  }
}

// Twelve characters from a 32-letter alphabet (60 bits), written in three groups of four.
const RECOVERY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function newRecoveryCode(): string {
  const bytes = randomBytes(12);
  const chars = Array.from(bytes, (byte) => RECOVERY_ALPHABET[byte % RECOVERY_ALPHABET.length]).join("");
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}
function normaliseRecoveryCode(code: string): string {
  return code.replace(/[\s-]/g, "").toUpperCase();
}

// ── Sessions ───────────────────────────────────────────────────────────────────

export interface OwnerSession { token: string; csrf: string }

export async function createOwnerSession(db: pg.Pool, ownerId: string, ttlSeconds: number): Promise<OwnerSession> {
  const token = randomBytes(32).toString("base64url");
  const csrf = randomBytes(24).toString("base64url");
  await db.query(
    `INSERT INTO control_plane.owner_sessions (id, owner_id, token_digest, csrf_digest, expires_at)
     VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5))`,
    [`osess_${hex(16)}`, ownerId, sha256(token), sha256(csrf), ttlSeconds],
  );
  // A successful sign-in ends this owner's other sessions: a session somebody else holds does not outlive the owner signing in again.
  await db.query(
    "UPDATE control_plane.owner_sessions SET revoked_at = now() WHERE owner_id = $1 AND revoked_at IS NULL AND token_digest <> $2",
    [ownerId, sha256(token)],
  );
  return { token, csrf };
}

export interface OwnerSessionContext { owner: OwnerAccount; csrfDigest: string; sessionId: string }

/** The signed-in owner for a session cookie value, or null (unknown, expired, signed out, or the account disabled since). */
export async function loadOwnerSession(db: pg.Pool, token: string): Promise<OwnerSessionContext | null> {
  if (!token) return null;
  const result = await db.query<{ id: string; owner_id: string; username: string; csrf_digest: string; enrolled: boolean }>(
    `SELECT s.id, s.owner_id, a.username, s.csrf_digest, (a.totp_enrolled_at IS NOT NULL) AS enrolled
       FROM control_plane.owner_sessions s JOIN control_plane.owner_accounts a ON a.id = s.owner_id
      WHERE s.token_digest = $1 AND s.revoked_at IS NULL AND s.expires_at > now() AND a.disabled_at IS NULL`,
    [sha256(token)],
  );
  const row = result.rows[0];
  if (!row) return null;
  void db.query("UPDATE control_plane.owner_sessions SET last_seen_at = now() WHERE id = $1", [row.id]).catch(() => {});
  return { owner: { id: row.owner_id, username: row.username, enrolled: row.enrolled }, csrfDigest: row.csrf_digest, sessionId: row.id };
}

export async function revokeOwnerSession(db: pg.Pool, sessionId: string): Promise<void> {
  await db.query("UPDATE control_plane.owner_sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL", [sessionId]);
}

// ── API keys ───────────────────────────────────────────────────────────────────

export type KeyScope = "read" | "act";
export const KEY_SCOPES: readonly KeyScope[] = ["read", "act"];

export interface OwnerKeySummary {
  id: string;
  name: string;
  scope: KeyScope;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

/** The secret is returned HERE and nowhere else: only its digest is kept. 32 random bytes, so a plain digest is enough. */
export async function createOwnerKey(db: pg.Pool, ownerId: string, name: string, scope: KeyScope): Promise<{ key: OwnerKeySummary; secret: string }> {
  const secret = `kok_${randomBytes(32).toString("base64url")}`;
  const id = `okey_${hex(16)}`;
  const result = await db.query<{ created_at: Date }>(
    `INSERT INTO control_plane.owner_api_keys (id, owner_id, name, scope, key_digest, key_prefix)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING created_at`,
    [id, ownerId, name, scope, sha256(secret), secret.slice(0, 10)],
  );
  return { key: { id, name, scope, prefix: secret.slice(0, 10), createdAt: result.rows[0]!.created_at.toISOString(), lastUsedAt: null, revokedAt: null }, secret };
}

export async function listOwnerKeys(db: pg.Pool, ownerId: string): Promise<OwnerKeySummary[]> {
  const result = await db.query<{ id: string; name: string; scope: KeyScope; key_prefix: string; created_at: Date; last_used_at: Date | null; revoked_at: Date | null }>(
    `SELECT id, name, scope, key_prefix, created_at, last_used_at, revoked_at FROM control_plane.owner_api_keys WHERE owner_id = $1 ORDER BY created_at DESC, id`,
    [ownerId],
  );
  return result.rows.map((row) => ({
    id: row.id, name: row.name, scope: row.scope, prefix: row.key_prefix,
    createdAt: row.created_at.toISOString(), lastUsedAt: row.last_used_at?.toISOString() ?? null, revokedAt: row.revoked_at?.toISOString() ?? null,
  }));
}

/** Revokes one of THIS owner's keys. False when there is no such live key (so an id of another owner's key reads the same as an unknown one). */
export async function revokeOwnerKey(db: pg.Pool, ownerId: string, keyId: string): Promise<boolean> {
  const result = await db.query(
    "UPDATE control_plane.owner_api_keys SET revoked_at = now() WHERE id = $1 AND owner_id = $2 AND revoked_at IS NULL RETURNING id", [keyId, ownerId],
  );
  return result.rowCount === 1;
}

export interface OwnerKeyContext { owner: OwnerAccount; keyId: string; scope: KeyScope }

/** The owner and scope a presented key stands for, or null. `last_used_at` is written at most once a minute per key. */
export async function authenticateOwnerKey(db: pg.Pool, presented: string): Promise<OwnerKeyContext | null> {
  if (!/^kok_[A-Za-z0-9_-]{43}$/.test(presented)) return null;
  const result = await db.query<{ id: string; scope: KeyScope; owner_id: string; username: string; enrolled: boolean; stale: boolean }>(
    `SELECT k.id, k.scope, k.owner_id, a.username, (a.totp_enrolled_at IS NOT NULL) AS enrolled,
            (k.last_used_at IS NULL OR k.last_used_at < now() - interval '1 minute') AS stale
       FROM control_plane.owner_api_keys k JOIN control_plane.owner_accounts a ON a.id = k.owner_id
      WHERE k.key_digest = $1 AND k.revoked_at IS NULL AND a.disabled_at IS NULL`,
    [sha256(presented)],
  );
  const row = result.rows[0];
  if (!row) return null;
  if (row.stale) await db.query("UPDATE control_plane.owner_api_keys SET last_used_at = now() WHERE id = $1", [row.id]).catch(() => {});
  return { owner: { id: row.owner_id, username: row.username, enrolled: row.enrolled }, keyId: row.id, scope: row.scope };
}
