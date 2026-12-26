/**
 * Owner dashboard F8, "send a password reset to a person" (docs/specs/sprint-10/x-owner-f8-admin-housekeeping.md, sections 3 and 4).
 *   AC-F8-1  no response, audit row or log line of the reset route carries an address, a token or a link.
 *   AC-F8-2  a read key and an act key are refused on the reset route and no mail is handed over.
 *   rule 1   the route wraps `startPasswordReset`: the mail is the self-service reset mail (compared with what the portal's own "forgot
 *            password" route sends for the same address), and its link opens the self-service reset page's token path (the token works).
 *   rule 2   409 NO_EMAIL_SIGN_IN, 404, 429 too_soon, 503 unavailable.
 *   rule 3   audit `owner.accounts.password_reset`: account id and an outcome code.
 *   switch   OWNER_PASSWORD_RESET_ENABLED unset: the route answers as an unknown owner path does, for every caller; the account answer says so.
 * Also: the auth matrix (no credential, wrong host, organizer session, agent key, admin key, read key, act key, owner session with and without
 * CSRF, foreign origin), the fifteen minutes surviving an API restart and not being extended by a refused click, two clicks together sending
 * one mail, the self-service budget, a provider failure, the shape of the account answer.
 * Test credentials are built at run time: a source literal that looks like a key is refused by the commit hook's secret scan.
 * Both producers of the reset mail's inputs are exercised: the owner route (this file) and the portal's own route (compared).
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { validateArchitectureProfile } from "../src/config.js";
import { LogMailer, MailSendError, type MailMessage, type Mailer } from "../src/mailer.js";
import { applyMigrations } from "../src/migrations.js";
import { createOwnerAccount } from "../src/owner-auth.js";
import { announceOwnerPasswordReset, ownerPasswordResetSetting, type OwnerPasswordResetDeps } from "../src/owner-password-reset.js";
import type { OwnerDependencies } from "../src/owner-routes.js";
import { totpCode } from "../src/owner-totp.js";
import { createOrganizerAddressStore, sealAddress } from "../src/organizer-addresses.js";
import { digestEmail, hashPassword, resolveOrCreateEmailAccount } from "../src/password-identity.js";
import { credentialKeyFromSecret } from "../src/photo-credentials.js";
import { ADDRESS_HOURLY_SEND_CAP, portalMailIdle } from "../src/portal-email-auth.js";
import type { PortalDependencies } from "../src/portal.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const skip = !testDatabaseUrl();
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const HOST = "owner.example.test";
const ORIGIN = `https://${HOST}`;
const PORTAL_ORIGIN = "https://portal.example.test";
const PASSWORD = "correct horse battery staple";
const NEW_PASSWORD = "a brand new password";
const suffix = randomBytes(4).toString("hex");
const hex = (n: number) => randomBytes(n).toString("hex");
const ADMIN_KEY = ["adm", "key", "f8reset", hex(6)].join("-");
const KEY = credentialKeyFromSecret(Buffer.alloc(32, 5).toString("base64"));
const profile = validateArchitectureProfile({
  version: 1, environment: "test", public_api: { bind_host: "127.0.0.1", port: 4310 },
  worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: 4311 },
  database: { connection_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
  adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" },
  test_resources: { enabled: false },
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type J = any;
let pool: pg.Pool;
let clock = Date.now();
let mailer: LogMailer;
const logLines: string[] = [];
const bodies: string[] = [];
const apps: Array<ReturnType<typeof buildApp>> = [];
const made: string[] = [];
let counter = 0;
const addr = (label: string) => `${label}-${suffix}-${++counter}@mail.example.test`;
let store: ReturnType<typeof createOrganizerAddressStore>;

interface Over { reset?: OwnerPasswordResetDeps | null; mailer?: Mailer | null; addressFor?: null | ((id: string) => Promise<string | null>) }
function appWith(over: Over = {}) {
  const reset: OwnerPasswordResetDeps | undefined = over.reset === null ? undefined : (over.reset ?? {
    ...(over.mailer === null ? {} : { mailer: over.mailer ?? mailer }),
    publicOrigin: PORTAL_ORIGIN,
    ...(over.addressFor === null ? {} : { addressFor: over.addressFor ?? ((id: string) => store.addressFor(id)) }),
    emailLog: (line) => logLines.push(line),
  });
  const owner: OwnerDependencies = {
    db: pool, origin: ORIGIN, host: HOST, secureCookies: true, sessionTtlSeconds: 3600, log: (line) => logLines.push(line), now: () => clock,
    ...(reset ? { passwordReset: reset } : {}),
  };
  const portal: PortalDependencies = {
    db: pool,
    google: { clientId: "test-client.apps.googleusercontent.com", verify: async () => ({ subject: "g", displayName: "G", emailVerified: false }) },
    runtimeAccounts: { participantExists: async () => true, provisionParticipant: async () => {} },
    publicOrigin: PORTAL_ORIGIN, runtimeOrigin: "http://runtime.example.test", runtimeExchangeKey: "exchange-key",
    runtimeUpstreamHostSuffixes: ["internal"], telegramBotUsername: "kinerary_bot", sessionTtlSeconds: 3600,
    enrollmentTtlSeconds: 3600, approvalTtlSeconds: 3600, mailer, emailAuthLog: (line) => logLines.push(line),
  };
  const app = buildApp(profile, { owner, portal, log: (line: string) => logLines.push(line), admin: { db: pool, apiKey: ADMIN_KEY } });
  apps.push(app);
  return app;
}
type App = ReturnType<typeof appWith>;
const onHost = (extra: Record<string, string> = {}) => ({ host: HOST, "x-kinerary-owner-vhost": "1", ...extra });
const json = { "content-type": "application/json" };
interface Session { ownerId: string; cookies: string; csrf: string }
async function freshOwner(app: App, username: string): Promise<Session> {
  const created = await createOwnerAccount(pool, username, PASSWORD);
  assert.equal(created.ok, true);
  const enrolmentToken = (created as { enrolmentToken: string }).enrolmentToken;
  const start = await app.inject({ method: "POST", url: "/v1/owner/auth/enrol/start", headers: onHost(json), payload: { username, password: PASSWORD, enrolmentToken } });
  assert.equal(start.statusCode, 200, start.body);
  const confirm = await app.inject({
    method: "POST", url: "/v1/owner/auth/enrol/confirm", headers: onHost(json),
    payload: { username, password: PASSWORD, enrolmentToken, code: totpCode((start.json() as { secret: string }).secret, clock) },
  });
  assert.equal(confirm.statusCode, 200, confirm.body);
  const raw = confirm.headers["set-cookie"];
  const set = Object.fromEntries((Array.isArray(raw) ? raw : [String(raw)]).map((line) => {
    const pair = line.split(";")[0]!; const at = pair.indexOf("=");
    return [pair.slice(0, at), decodeURIComponent(pair.slice(at + 1))];
  }));
  const id = await pool.query<{ id: string }>("SELECT id FROM control_plane.owner_accounts WHERE username = $1", [username]);
  return {
    ownerId: id.rows[0]!.id,
    cookies: `kit_owner_session=${encodeURIComponent(set.kit_owner_session!)}; kit_owner_csrf=${encodeURIComponent(set.kit_owner_csrf!)}`, csrf: set.kit_owner_csrf!,
  };
}
const asSession = (s: Session, extra: Record<string, string> = {}) => onHost({ cookie: s.cookies, "x-csrf-token": s.csrf, origin: ORIGIN, ...json, ...extra });
async function ownerKey(app: App, s: Session, scope: "read" | "act"): Promise<string> {
  const made = await app.inject({ method: "POST", url: "/v1/owner/keys", headers: asSession(s), payload: { name: `k-${scope}`, scope } });
  assert.equal(made.statusCode, 201, made.body);
  return (made.json() as { secret: string }).secret;
}
async function send(app: App, method: "GET" | "POST", url: string, headers: Record<string, string>, payload?: unknown) {
  const sent = { ...headers };
  if (payload === undefined) delete sent["content-type"];
  const response = await app.inject({ method, url, headers: sent, ...(payload !== undefined ? { payload: payload as object } : {}) });
  bodies.push(response.body, JSON.stringify(response.headers));
  return response;
}
const resetUrl = (userId: string) => `/v1/owner/accounts/${userId}/password-reset`;
const reset = (app: App, s: Session, userId: string) => send(app, "POST", resetUrl(userId), asSession(s));

/** A real account: created the way the sign-up creates one, with a known password, and (for an organizer) its address captured by the real store. */
async function account(email: string, kind: "organizer" | "member" | "no_trip" | "identity_only"): Promise<string> {
  const client = await pool.connect();
  let userId: string;
  try {
    await client.query("BEGIN");
    userId = await resolveOrCreateEmailAccount(client, email);
    if (kind === "identity_only") await client.query("DELETE FROM control_plane.password_credentials WHERE user_id = $1", [userId]);
    else {
      await client.query(
        `INSERT INTO control_plane.password_credentials(user_id,email_digest,password_hash) VALUES ($1,$2,$3)
         ON CONFLICT (user_id) DO UPDATE SET password_hash = EXCLUDED.password_hash`, [userId, digestEmail(email), await hashPassword(PASSWORD)]);
    }
    await client.query("COMMIT");
  } finally { client.release(); }
  made.push(userId);
  await pool.query("UPDATE control_plane.users SET given_name = 'Dana' WHERE id = $1", [userId]);
  if (kind === "organizer" || kind === "member") {
    const tripId = `trip_${suffix}${hex(5)}`;
    await pool.query("INSERT INTO control_plane.trips(id,slug,lifecycle_state) VALUES ($1,$2,'active')", [tripId, `f8-${suffix}${hex(3)}`]);
    await pool.query(
      "INSERT INTO control_plane.trip_memberships(id,trip_id,user_id,role,status,dashboard_access,runtime_access) VALUES ($1,$2,$3,$4,'active',$5,true)",
      [`mbr_${hex(10)}`, tripId, userId, kind === "organizer" ? "owner" : "member", kind === "organizer"],
    );
  }
  await store.capture(userId, email);
  return userId;
}
const tokenRows = async (userId: string) => Number((await pool.query("SELECT count(*) AS n FROM control_plane.email_action_tokens WHERE user_id = $1", [userId])).rows[0]!.n);
const auditRows = async (target: string) =>
  (await pool.query<{ action: string; actor_ref: string; evidence: J }>(
    "SELECT action, actor_ref, evidence FROM control_plane.audit_events WHERE action = 'owner.accounts.password_reset' AND target_ref = $1 ORDER BY occurred_at, id", [target])).rows;
const everyAuditRow = async () => (await pool.query("SELECT row_to_json(a)::text AS r FROM control_plane.audit_events a")).rows.map((r) => r.r as string).join("\n");
const tokenIn = (message: MailMessage | undefined) => {
  assert.ok(message, "a message was handed over");
  const found = message.text.match(/#token=(pr_[A-Za-z0-9_-]{43})/);
  assert.ok(found, "the reset link is in the message");
  return found[1]!;
};
const stripToken = (text: string) => text.replace(/pr_[A-Za-z0-9_-]{43}/g, "TOKEN");

describe("owner dashboard F8: password reset for a person", { skip: skip ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  before(async () => {
    pool = testPool({ max: 8 });
    store = createOrganizerAddressStore(pool, async () => KEY, (line) => logLines.push(line));
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
      await applyMigrations(client, migrationsDir);
    } finally { client.release(); }
  });
  after(async () => {
    await portalMailIdle();
    for (const app of apps) await app.close().catch(() => {});
    await pool.end();
  });
  beforeEach(async () => {
    await portalMailIdle();
    await pool.query("DELETE FROM control_plane.owner_accounts");
    await pool.query("DELETE FROM control_plane.email_action_tokens");
    mailer = new LogMailer({ log: () => {} });
    logLines.length = 0; bodies.length = 0;
    clock = Date.now();
  });

  test("the auth matrix: no credential, an organizer's session, the agent key and the ADMIN key are 401; another host and no owner vhost are the 404 of an unknown path; a read key and an act key are 403 and hand nothing over (AC-F8-2); a session without CSRF and a foreign origin are 403; a session with both is 202", async () => {
    const app = appWith();
    const s = await freshOwner(app, "dror");
    const readKey = await ownerKey(app, s, "read");
    const actKey = await ownerKey(app, s, "act");
    const userId = await account(addr("dana"), "organizer");
    const url = resetUrl(userId);
    const nothingSent = async (why: string) => {
      assert.equal(mailer.outbox.length, 0, `${why}: nothing was handed to the mailer`);
      assert.equal(await tokenRows(userId), 0, `${why}: no reset token was written`);
      assert.equal((await auditRows(userId)).filter((r) => r.evidence.outcome === "started").length, 0, `${why}: no started row`);
    };
    const unknown = (await send(app, "POST", "/v1/owner/no-such-route", { host: "organizer.example.test", ...json }, {})).body;
    const elsewhere = await send(app, "POST", url, { host: "organizer.example.test", ...json }, {});
    assert.equal(elsewhere.statusCode, 404);
    assert.equal(elsewhere.body.replace(url, "/v1/owner/no-such-route"), unknown, "another host is told what an unknown path is told");
    assert.equal((await send(app, "POST", url, { host: HOST, cookie: s.cookies, "x-csrf-token": s.csrf, origin: ORIGIN, ...json }, {})).statusCode, 404, "no owner vhost header");
    for (const [who, headers] of [
      ["no credential", onHost(json)], ["a wrong owner key", onHost({ authorization: `Bearer kok_${hex(24)}`, ...json })],
      ["an organizer's session", onHost({ cookie: "kit_session=an-organizer-session", ...json })], ["the agent key", onHost({ "x-api-key": "the-agent-key", ...json })],
      ["the ADMIN key", onHost({ "x-api-key": ADMIN_KEY, ...json })], ["the ADMIN key as a bearer", onHost({ authorization: `Bearer ${ADMIN_KEY}`, ...json })],
    ] as const) {
      const response = await send(app, "POST", url, headers, {});
      assert.equal(response.statusCode, 401, who);
      assert.deepEqual(response.json(), { error: "AUTHENTICATION_REQUIRED" });
      await nothingSent(who);
    }
    for (const [who, key] of [["a read key", readKey], ["an act key", actKey]] as const) {
      const response = await send(app, "POST", url, onHost({ authorization: `Bearer ${key}`, ...json }), {});
      assert.equal(response.statusCode, 403, who);
      assert.deepEqual(response.json(), { error: "SESSION_REQUIRED" });
      await nothingSent(who);
    }
    assert.equal((await send(app, "POST", url, onHost({ cookie: s.cookies, ...json }), {})).statusCode, 403, "a session with no CSRF header");
    assert.equal((await send(app, "POST", url, onHost({ cookie: s.cookies, "x-csrf-token": "nope", origin: ORIGIN, ...json }), {})).statusCode, 403, "a wrong CSRF token");
    assert.equal((await send(app, "POST", url, onHost({ cookie: s.cookies, "x-csrf-token": s.csrf, origin: "https://elsewhere.example.test", ...json }), {})).statusCode, 403, "a foreign origin");
    assert.equal((await send(app, "POST", url, onHost({ cookie: s.cookies, "x-csrf-token": s.csrf, origin: "null", ...json }), {})).statusCode, 403, "origin null");
    await nothingSent("a refused session request");
    const ok = await reset(app, s, userId);
    assert.equal(ok.statusCode, 202, ok.body);
    assert.deepEqual(ok.json(), { started: true });
    assert.equal(mailer.outbox.length, 1);
    assert.ok(!bodies.some((b) => b.includes(ADMIN_KEY)), "the admin key is not echoed");
  });

  test("rule 1: 202 hands ONE message to the mailer, to the account's own address; its link works as a self-service reset link and sets a password that signs the person in", async () => {
    const app = appWith();
    const s = await freshOwner(app, "dror");
    const email = addr("dana");
    const userId = await account(email, "organizer");
    const response = await reset(app, s, userId);
    assert.deepEqual([response.statusCode, response.json()], [202, { started: true }]);
    assert.equal(mailer.outbox.length, 1);
    const message = mailer.outbox[0]!;
    assert.equal(message.to, email);
    assert.match(message.text, new RegExp(`^[\\s\\S]*${PORTAL_ORIGIN.replace(/\./g, "\\.")}/reset-password#token=pr_`), "the link's base is the configured public origin");
    assert.equal(await tokenRows(userId), 1);
    // The token is the self-service one: the portal's own reset route spends it.
    const spent = await app.inject({
      method: "POST", url: "/v1/auth/password/reset", headers: { ...json, origin: PORTAL_ORIGIN },
      payload: JSON.stringify({ token: tokenIn(message), password: NEW_PASSWORD }),
    });
    assert.equal(spent.statusCode, 200, spent.body);
    const signedIn = await app.inject({ method: "POST", url: "/v1/auth/email-password", headers: { ...json, origin: PORTAL_ORIGIN }, payload: JSON.stringify({ email, password: NEW_PASSWORD }) });
    assert.equal(signedIn.statusCode, 200, signedIn.body);
  });

  test("rule 4: the mail is the SAME mail the portal's own forgot-password route sends for that address (compared after the token), and a hostile Host or Accept-Language on the owner request changes nothing in it", async () => {
    const app = appWith();
    const s = await freshOwner(app, "dror");
    const email = addr("dana");
    const userId = await account(email, "organizer");
    const forgot = await app.inject({ method: "POST", url: "/v1/auth/password/forgot", headers: { ...json, origin: PORTAL_ORIGIN }, payload: JSON.stringify({ email, language: "en" }) });
    assert.equal(forgot.statusCode, 202);
    await portalMailIdle();
    assert.equal(mailer.outbox.length, 1, "the self-service mail");
    const hostile = await send(app, "POST", resetUrl(userId), asSession(s, { "accept-language": "he", "x-forwarded-host": "evil.example.test", "x-forwarded-proto": "http", origin: ORIGIN }));
    assert.equal(hostile.statusCode, 202, hostile.body);
    assert.equal(mailer.outbox.length, 2);
    const [own, owners] = mailer.outbox as [MailMessage, MailMessage];
    assert.equal(owners.to, own.to);
    assert.equal(owners.subject, own.subject);
    assert.equal(stripToken(owners.text), stripToken(own.text));
    assert.equal(stripToken(owners.html), stripToken(own.html));
    assert.ok(!owners.text.includes("evil.example.test") && !owners.html.includes("evil.example.test"), "no header of the owner's request reached the link");
    assert.notEqual(tokenIn(owners), tokenIn(own), "a fresh token, as a second self-service request would make");
    // Only the newest link works (the self-service rule), so the first one is spent.
    const old = await app.inject({ method: "POST", url: "/v1/auth/password/reset", headers: { ...json, origin: PORTAL_ORIGIN }, payload: JSON.stringify({ token: tokenIn(own), password: NEW_PASSWORD }) });
    assert.equal(old.statusCode, 400);
  });

  test("AC-F8-1: no response, header, audit row or log line carries the address, its local part, a token or a link", async () => {
    const app = appWith();
    const s = await freshOwner(app, "dror");
    const email = addr("dana");
    const userId = await account(email, "organizer");
    const probes = [email, email.split("@")[0]!, "reset-password", "#token=", "pr_"];
    const first = await reset(app, s, userId);
    assert.equal(first.statusCode, 202);
    const again = await reset(app, s, userId);
    assert.equal(again.statusCode, 429);
    const token = tokenIn(mailer.outbox[0]);
    const other = await account(addr("lee"), "member");
    assert.equal((await reset(app, s, other)).statusCode, 409);
    assert.equal((await reset(app, s, "user_doesnotexist01")).statusCode, 404);
    const account_ = await send(app, "GET", `/v1/owner/accounts/${userId}`, onHost({ cookie: s.cookies }));
    assert.equal(account_.statusCode, 200);
    const everything = [...bodies, ...logLines, await everyAuditRow()].join("\n");
    for (const needle of [...probes, token]) assert.ok(!everything.includes(needle), `${needle.slice(0, 12)}... appears in a response, header, log line or audit row`);
    const rows = await auditRows(userId);
    assert.deepEqual(rows.map((r) => [r.actor_ref, r.evidence]), [
      [`owner:${s.ownerId}`, { via: "session", outcome: "started" }],
      [`owner:${s.ownerId}`, { via: "session", outcome: "too_soon" }],
    ]);
  });

  test("rule 2: 409 NO_EMAIL_SIGN_IN for an account whose address cannot be read (a member, a person who has not signed in since the key, an identity with no password credential) and for one that is not active; 404 for an unknown, a malformed and a deleted account; nothing is sent in any of them", async () => {
    const app = appWith();
    const s = await freshOwner(app, "dror");
    const member = await account(addr("member"), "member");
    const noTrip = await account(addr("notrip"), "no_trip");
    const identityOnly = await account(addr("google"), "identity_only");
    const suspended = await account(addr("suspended"), "organizer");
    await pool.query("UPDATE control_plane.users SET status = 'suspended' WHERE id = $1", [suspended]);
    const wrongAddress = await account(addr("moved"), "organizer");
    // A stored address that is not this account's own sign-in address must never start a reset (the self-service function looks the account
    // up by the address's digest, so it would start somebody else's). Seal a different address under this account's id and key.
    await pool.query("UPDATE control_plane.organizer_addresses SET ciphertext = $2 WHERE user_id = $1", [wrongAddress, sealAddress(KEY, "someone.else@mail.example.test", wrongAddress)]);
    for (const [who, id] of [["a member", member], ["an account with no trip", noTrip], ["an identity without a password credential", identityOnly], ["a suspended account", suspended]] as const) {
      const response = await reset(app, s, id);
      assert.equal(response.statusCode, 409, who);
      assert.deepEqual(response.json(), { error: "NO_EMAIL_SIGN_IN" });
      assert.equal((await auditRows(id))[0]!.evidence.outcome, "no_email_sign_in", who);
    }
    // The identity-only account must still not be reachable through the self-service function with its own address.
    assert.equal(mailer.outbox.length, 0);
    const deleted = await account(addr("deleted"), "organizer");
    await pool.query("UPDATE control_plane.users SET status = 'deleted' WHERE id = $1", [deleted]);
    for (const [who, id] of [["an unknown account", "user_doesnotexist01"], ["a malformed id", "not-a-user"], ["a deleted account", deleted]] as const) {
      const response = await reset(app, s, id);
      assert.equal(response.statusCode, 404, who);
      assert.deepEqual(response.json(), { error: "ACCOUNT_NOT_FOUND" });
    }
    assert.ok((await auditRows("invalid_id")).some((r) => r.evidence.outcome === "unknown_account"));
    assert.equal(mailer.outbox.length, 0, "nothing was handed over for any of them");
    for (const id of [member, noTrip, identityOnly, suspended, wrongAddress, deleted]) assert.equal(await tokenRows(id), 0);
    assert.equal((await reset(app, s, wrongAddress)).statusCode, 409, "an address whose digest is not this account's sign-in is refused, not mailed");
    assert.equal(mailer.outbox.length, 0);
  });

  test("rule 2 and F8-3: a second request inside fifteen minutes is 429 too_soon and sends nothing; a refused click does not extend the window; the window is read from the audit table, so a new API process (a restart) still refuses; after fifteen minutes it is 202 again", async () => {
    const app = appWith();
    const s = await freshOwner(app, "dror");
    const userId = await account(addr("dana"), "organizer");
    assert.equal((await reset(app, s, userId)).statusCode, 202);
    for (let i = 0; i < 3; i += 1) {
      const refused = await reset(app, s, userId);
      assert.deepEqual([refused.statusCode, refused.json()], [429, { error: "too_soon" }]);
    }
    assert.equal(mailer.outbox.length, 1);
    // A restart: a new app (a new process's memory) over the same database.
    const restarted = appWith();
    const s2 = await freshOwner(restarted, "dror2");
    const afterRestart = await reset(restarted, s2, userId);
    assert.deepEqual([afterRestart.statusCode, afterRestart.json()], [429, { error: "too_soon" }]);
    assert.equal(mailer.outbox.length, 1);
    // The refused clicks above were audited but must not extend the window, which runs from the ACCEPTED one. (audit_events rows cannot be
    // changed, so the owner clock moves instead.)
    const accepted = clock;
    clock = accepted + 14 * 60_000;
    assert.equal((await reset(restarted, s2, userId)).statusCode, 429, "14 minutes is still too soon");
    clock = accepted + 16 * 60_000;
    const later = await reset(restarted, s2, userId);
    assert.deepEqual([later.statusCode, later.json()], [202, { started: true }], "16 minutes after the accepted one, though refused clicks happened since");
    assert.equal(mailer.outbox.length, 2);
  });

  test("two clicks at once send one mail", async () => {
    const app = appWith();
    const s = await freshOwner(app, "dror");
    const userId = await account(addr("dana"), "organizer");
    const both = await Promise.all([reset(app, s, userId), reset(app, s, userId)]);
    assert.deepEqual(both.map((r) => r.statusCode).sort(), [202, 429]);
    assert.equal(mailer.outbox.length, 1);
    assert.equal(await tokenRows(userId), 1);
  });

  test("the self-service limits still bind: an address already at its hourly send budget gets 429 too_soon and nothing is sent", async () => {
    const app = appWith();
    const s = await freshOwner(app, "dror");
    const email = addr("dana");
    const userId = await account(email, "organizer");
    for (let i = 0; i < ADDRESS_HOURLY_SEND_CAP; i += 1) {
      await pool.query(
        `INSERT INTO control_plane.email_action_tokens(id, purpose, token_digest, email_digest, expires_at, consumed_at) VALUES ($1, 'existing_notice', $2, $3, now(), now())`,
        [`eat_${hex(16)}`, `sha256:${hex(32)}`, digestEmail(email)],
      );
    }
    const response = await reset(app, s, userId);
    assert.deepEqual([response.statusCode, response.json()], [429, { error: "too_soon" }]);
    assert.equal(mailer.outbox.length, 0);
    assert.equal(await tokenRows(userId), 0);
    assert.equal((await auditRows(userId))[0]!.evidence.outcome, "too_soon");
  });

  test("rule 2: 503 unavailable with no mailer, with no address reader, and when the provider refuses the message (the token row is the self-service function's; the answer never says why); an unexpected failure is a fixed 500 and a code-only log line", async () => {
    const s0 = appWith();
    const s = await freshOwner(s0, "dror");
    const userId = await account(addr("dana"), "organizer");
    for (const [who, over] of [["no mailer", { mailer: null }], ["no address reader", { addressFor: null }]] as const) {
      const app = appWith(over);
      const response = await reset(app, s, userId);
      assert.deepEqual([response.statusCode, response.json()], [503, { error: "unavailable" }], who);
      assert.equal(mailer.outbox.length, 0);
      assert.equal(await tokenRows(userId), 0);
    }
    const refusing: Mailer = { async send() { throw new MailSendError(502); } };
    const failing = appWith({ mailer: refusing });
    const failed = await reset(failing, s, userId);
    assert.deepEqual([failed.statusCode, failed.json()], [503, { error: "unavailable" }]);
    assert.ok(logLines.some((l) => l.includes("email_auth.send_failed") && l.includes("502")), "the self-service function logged the provider status");
    const rows = await auditRows(userId);
    assert.equal(rows[rows.length - 1]!.evidence.outcome, "send_failed");
    // Boundary review L2: a failed send starts the 15 minutes too, so clicks during a provider failure cannot use up the person's own budget.
    assert.deepEqual([(await reset(s0, s, userId)).statusCode, (await reset(s0, s, userId)).json()], [429, { error: "too_soon" }]);
    clock += 16 * 60_000;
    assert.equal((await reset(s0, s, userId)).statusCode, 202);
    const boom = appWith({ addressFor: async () => { throw Object.assign(new Error("driver text with an address nobody@secret.example.test"), { code: "XX000" }); } });
    logLines.length = 0;
    const broken = await reset(boom, s, userId);
    assert.deepEqual([broken.statusCode, broken.json()], [500, { error: "unavailable" }]);
    assert.ok(logLines.some((l) => l.includes("owner.password_reset_failed") && l.includes("XX000")));
    assert.ok(!logLines.join("\n").includes("nobody@secret.example.test"), "the driver's text is not logged");
  });

  test("the switch: unset, the route answers exactly as an unknown owner path does for every caller, no mail is sent, and the account answer says enabled false", async () => {
    const off = appWith({ reset: null });
    const s = await freshOwner(off, "dror");
    const readKey = await ownerKey(off, s, "read");
    const actKey = await ownerKey(off, s, "act");
    const userId = await account(addr("dana"), "organizer");
    const url = resetUrl(userId);
    const madeUp = `/v1/owner/accounts/${userId}/no-such-action`;
    for (const [who, headers] of [
      ["no credential", onHost(json)], ["an organizer's session", onHost({ cookie: "kit_session=x", ...json })], ["the ADMIN key", onHost({ "x-api-key": ADMIN_KEY, ...json })],
      ["a read key", onHost({ authorization: `Bearer ${readKey}`, ...json })], ["an act key", onHost({ authorization: `Bearer ${actKey}`, ...json })],
      ["the owner session", asSession(s)], ["another host", { host: "organizer.example.test", ...json }], ["no owner vhost", { host: HOST, cookie: s.cookies, "x-csrf-token": s.csrf, origin: ORIGIN, ...json }],
    ] as const) {
      const real = await send(off, "POST", url, headers, {});
      const unknown = await send(off, "POST", madeUp, headers, {});
      assert.equal(real.statusCode, 404, who);
      assert.equal(real.body.replace(userId, "X").replace("password-reset", "no-such-action"), unknown.body.replace(userId, "X"), `${who}: the body of an unknown path`);
      assert.equal(real.headers["cache-control"], unknown.headers["cache-control"], `${who}: and its headers`);
    }
    assert.equal(mailer.outbox.length, 0);
    const answer = await send(off, "GET", `/v1/owner/accounts/${userId}`, onHost({ cookie: s.cookies }));
    assert.deepEqual(answer.json().passwordReset, { enabled: false, available: false });
    for (const raw of ["0", "true", "yes", " 1", "1 ", "on", ""]) {
      const lines: string[] = [];
      assert.equal(announceOwnerPasswordReset({ OWNER_PASSWORD_RESET_ENABLED: raw }, (l) => lines.push(l), true, {}), false, JSON.stringify(raw));
      assert.equal(ownerPasswordResetSetting({ OWNER_PASSWORD_RESET_ENABLED: raw }).enabled, false);
      assert.equal(lines.length === 1, raw !== "", "a value that is set but is not 1 says so once");
    }
    const lines: string[] = [];
    assert.equal(announceOwnerPasswordReset({ OWNER_PASSWORD_RESET_ENABLED: "1" }, (l) => lines.push(l), true, {}), true);
    assert.deepEqual(lines.map((l) => /"event":"([a-z_.]+)"/.exec(l)?.[1]), ["owner_password_reset.enabled", "owner_password_reset.no_mailer", "owner_password_reset.no_address_store"]);
    assert.equal(announceOwnerPasswordReset({ OWNER_PASSWORD_RESET_ENABLED: "1" }, () => {}, false, {}), false, "no owner block: nothing to mount on");
  });

  test("the account answer: `passwordReset` is the only thing added; available is true exactly where the route would not answer 409 or 503", async () => {
    const on = appWith();
    const s = await freshOwner(on, "dror");
    const organizer = await account(addr("dana"), "organizer");
    const member = await account(addr("lee"), "member");
    const identityOnly = await account(addr("google"), "identity_only");
    const off = appWith({ reset: null });
    const noMailer = appWith({ mailer: null });
    const get = async (app: App, id: string) => (await send(app, "GET", `/v1/owner/accounts/${id}`, onHost({ cookie: s.cookies }))).json() as J;
    const baseline = await get(off, organizer);
    const { passwordReset: _off, ...baselineRest } = baseline;
    const answer = await get(on, organizer);
    assert.deepEqual(answer.passwordReset, { enabled: true, available: true });
    const { passwordReset: _on, ...rest } = answer;
    assert.deepEqual(Object.keys(rest).sort(), Object.keys(baselineRest).sort(), "no other field was added");
    assert.deepEqual(rest.id, baselineRest.id);
    assert.deepEqual((await get(on, member)).passwordReset, { enabled: true, available: false });
    assert.deepEqual((await get(on, identityOnly)).passwordReset, { enabled: true, available: false });
    assert.deepEqual((await get(noMailer, organizer)).passwordReset, { enabled: true, available: false });
    // And "available" agrees with the route.
    for (const [id, status] of [[organizer, 202], [member, 409], [identityOnly, 409]] as const) assert.equal((await reset(on, s, id)).statusCode, status);
    // A list read is unchanged: the new field is on the one account's answer only.
    const list = (await send(on, "GET", "/v1/owner/accounts", onHost({ cookie: s.cookies }))).json() as J;
    assert.ok(!JSON.stringify(list).includes("passwordReset"));
  });
});
