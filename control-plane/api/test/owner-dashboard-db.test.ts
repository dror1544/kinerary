/**
 * The owner dashboard, slice S1 (docs/specs/sprint-10/x-owner-dashboard.md): host gating, the separate credential (password + TOTP,
 * lockout, recovery codes), session isolation from the organizer side, owner API keys and their scopes, the audit trail, and the three
 * read queries against a seeded database.
 *
 * A controllable clock is handed to the routes so authenticator codes for different 30-second steps can be used inside one test run
 * (a code is single-use: replaying one is refused, and that is asserted too).
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { listAuditEvents } from "../src/admin-dashboard.js";
import { validateArchitectureProfile } from "../src/config.js";
import { applyMigrations } from "../src/migrations.js";
import { createOwnerAccount, PhantomLockout, setOwnerDisabled, signIn } from "../src/owner-auth.js";
import { generateTotpSecret, totpCode } from "../src/owner-totp.js";
import { hashPassword } from "../src/password-identity.js";
import type { OwnerDependencies } from "../src/owner-routes.js";
import type { PortalDependencies } from "../src/portal.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const skip = !testDatabaseUrl();
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const HOST = "owner.example.test";
const ORIGIN = `https://${HOST}`;
const PASSWORD = "correct horse battery staple";
const suffix = randomBytes(4).toString("hex");
const id = (prefix: string) => `${prefix}_${suffix}${randomBytes(6).toString("hex")}`;

const baseProfile = {
  version: 1, environment: "test", public_api: { bind_host: "127.0.0.1", port: 4310 },
  worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: 4311 },
  database: { connection_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
  adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" },
  test_resources: { enabled: false },
};
const profile = validateArchitectureProfile(baseProfile);
const proxyProfile = validateArchitectureProfile({ ...baseProfile, public_api: { ...baseProfile.public_api, trust_proxy: ["127.0.0.1"] } });

let pool: pg.Pool;
let clock = 1_800_000_000_000;
const tick = () => { clock += 31_000; return clock; };

function ownerDeps(): OwnerDependencies {
  return { db: pool, origin: ORIGIN, host: HOST, secureCookies: true, sessionTtlSeconds: 3600, log: () => {}, now: () => clock };
}
const portalDeps = (): PortalDependencies => ({
  db: pool, runtimeAccounts: { participantExists: async () => true, provisionParticipant: async () => {} },
  publicOrigin: "https://organizer.example.test", runtimeOrigin: "http://runtime.example.test", runtimeExchangeKey: "exchange-key",
  runtimeUpstreamHostSuffixes: ["internal"], telegramBotUsername: "kinerary_bot", sessionTtlSeconds: 3600, enrollmentTtlSeconds: 3600, approvalTtlSeconds: 3600,
} as PortalDependencies);

const apps: Array<ReturnType<typeof buildApp>> = [];
function appWith(extra: Parameters<typeof buildApp>[1] = {}, p = profile) {
  const app = buildApp(p, { owner: ownerDeps(), ...extra });
  apps.push(app);
  return app;
}
type App = ReturnType<typeof appWith>;

/** What the owner server block of web/nginx.owner.conf adds to a request it proxies (and the organizer block strips). */
const VHOST_HEADER = "x-kinerary-owner-vhost";
const onHost = (extra: Record<string, string> = {}) => ({ host: HOST, [VHOST_HEADER]: "1", ...extra });
const json = { "content-type": "application/json" };

function cookiesFrom(response: { headers: Record<string, unknown> }): Record<string, string> {
  const raw = response.headers["set-cookie"];
  const list = Array.isArray(raw) ? raw as string[] : raw ? [String(raw)] : [];
  return Object.fromEntries(list.map((line) => {
    const [pair] = line.split(";");
    const index = pair!.indexOf("=");
    return [pair!.slice(0, index), decodeURIComponent(pair!.slice(index + 1))];
  }));
}

async function freshOwner(app: App, username: string): Promise<{ username: string; secret: string; cookies: string; csrf: string; recoveryCodes: string[] }> {
  const created = await createOwnerAccount(pool, username, PASSWORD);
  assert.equal(created.ok, true);
  const enrolmentToken = (created as { enrolmentToken: string }).enrolmentToken;
  const start = await app.inject({ method: "POST", url: "/v1/owner/auth/enrol/start", headers: onHost(json), payload: { username, password: PASSWORD, enrolmentToken } });
  assert.equal(start.statusCode, 200, start.body);
  const { secret } = start.json() as { secret: string };
  const confirm = await app.inject({
    method: "POST", url: "/v1/owner/auth/enrol/confirm", headers: onHost(json),
    payload: { username, password: PASSWORD, enrolmentToken, code: totpCode(secret, clock) },
  });
  assert.equal(confirm.statusCode, 200, confirm.body);
  const set = cookiesFrom(confirm);
  return {
    username, secret, recoveryCodes: (confirm.json() as { recoveryCodes: string[] }).recoveryCodes,
    cookies: `kit_owner_session=${encodeURIComponent(set.kit_owner_session!)}; kit_owner_csrf=${encodeURIComponent(set.kit_owner_csrf!)}`, csrf: set.kit_owner_csrf!,
  };
}

async function login(app: App, who: { username: string; secret: string }, extra: Record<string, unknown> = {}) {
  return app.inject({
    method: "POST", url: "/v1/owner/auth/login", headers: onHost(json),
    payload: { username: who.username, password: PASSWORD, code: totpCode(who.secret, tick()), ...extra },
  });
}

describe("owner dashboard S1", { skip: skip ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  before(async () => {
    pool = testPool();
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
      await applyMigrations(client, migrationsDir);
    } finally { client.release(); }
  });
  after(async () => {
    for (const app of apps) await app.close().catch(() => {});
    await pool.end();
  });
  beforeEach(async () => {
    // audit_events is append-only: tests that read it compare rows by their own owner ids.
    await pool.query("DELETE FROM control_plane.owner_accounts");
  });

  // ── S1-1: the surface exists only where it is configured ─────────────────────

  describe("host gating", () => {
    const paths: Array<[string, string]> = [
      ["GET", "/v1/owner/session"], ["GET", "/v1/owner/accounts"], ["GET", "/v1/owner/accounts/user_abcdefgh"], ["GET", "/v1/owner/trips"],
      ["GET", "/v1/owner/keys"], ["POST", "/v1/owner/keys"], ["DELETE", "/v1/owner/keys/okey_00000000000000000000000000000000"],
      ["POST", "/v1/owner/auth/login"], ["POST", "/v1/owner/auth/enrol/start"], ["POST", "/v1/owner/auth/enrol/confirm"], ["POST", "/v1/owner/auth/logout"],
    ];

    /** What a caller can observe of an answer: status, which headers, and the body with the route's own name taken out. */
    const fingerprint = (r: { statusCode: number; headers: Record<string, unknown>; body: string }) => ({
      status: r.statusCode,
      headers: Object.keys(r.headers).filter((name) => !["date", "content-length", "connection"].includes(name)).sort(),
      body: r.body.replace(/Route \S+ not found/, "Route R not found"),
    });
    const shapes: Array<{ name: string; headers: Record<string, string>; payload?: string }> = [
      { name: "plain", headers: {} },
      { name: "json body", headers: json, payload: "{}" },
      { name: "malformed json body", headers: json, payload: "{not json" },
      { name: "empty json body", headers: json },
    ];

    test("no owner block: every owner route answers exactly as a path that was never there", async () => {
      const app = buildApp(profile, {});
      apps.push(app);
      for (const shape of shapes) {
        for (const [method, url] of paths) {
          const owner = await app.inject({ method: method as "GET", url, headers: onHost(shape.headers), payload: shape.payload });
          const unknown = await app.inject({ method: method as "GET", url: "/v1/owner/nothing-here", headers: onHost(shape.headers), payload: shape.payload });
          assert.deepEqual(fingerprint(owner), fingerprint(unknown), `${method} ${url} (${shape.name})`);
        }
      }
      assert.equal((await app.inject({ method: "GET", url: "/v1/owner/accounts", headers: onHost() })).statusCode, 404);
    });

    test("configured, wrong host or no host: the same answer as an unknown route (status, headers, body), for every owner route and request shape", async () => {
      const app = appWith();
      for (const host of ["organizer.example.test", `${HOST}.evil.test`, `evil.${HOST}`, `${HOST}:8443`, ""]) {
        for (const shape of shapes) {
          for (const [method, url] of paths) {
            const headers = host ? { host, ...shape.headers } : shape.headers;
            const owner = await app.inject({ method: method as "GET", url, headers, payload: shape.payload });
            const unknown = await app.inject({ method: method as "GET", url: "/v1/not-a-route", headers, payload: shape.payload });
            assert.deepEqual(fingerprint(owner), fingerprint(unknown), `${method} ${url} on ${JSON.stringify(host)} (${shape.name})`);
          }
        }
      }
      const wrong = await app.inject({ method: "GET", url: "/v1/owner/accounts", headers: { host: "organizer.example.test" } });
      assert.equal(wrong.statusCode, 404);
      assert.equal(wrong.headers["cache-control"], undefined, "nothing owner-specific on a turned-away request");
    });

    test("a forged X-Forwarded-Host does not move a request onto the owner host, even with trust_proxy on", async () => {
      const app = appWith({}, proxyProfile);
      const response = await app.inject({ method: "GET", url: "/v1/owner/session", headers: { host: "organizer.example.test", "x-forwarded-host": HOST }, remoteAddress: "127.0.0.1" });
      assert.equal(response.statusCode, 404);
      const right = await app.inject({ method: "GET", url: "/v1/owner/session", headers: onHost(), remoteAddress: "127.0.0.1" });
      assert.equal(right.statusCode, 401);
    });

    test("the owner host WITHOUT nginx's vhost header (or with any value but 1) answers exactly as an unknown route, for every owner route and request shape", async () => {
      // The api profile may name the owner origin while the portal's OWNER_HOST is still its `owner.invalid` default: then the organizer
      // server block proxies a request whose Host is the owner host. It strips the header; the api must not serve it.
      const app = appWith();
      for (const value of [undefined, "", "0", "true", "1, 1", " 2"]) {
        for (const shape of shapes) {
          for (const [method, url] of paths) {
            const headers: Record<string, string> = { host: HOST, ...shape.headers, ...(value === undefined ? {} : { [VHOST_HEADER]: value }) };
            const owner = await app.inject({ method: method as "GET", url, headers, payload: shape.payload });
            const unknown = await app.inject({ method: method as "GET", url: "/v1/not-a-route", headers, payload: shape.payload });
            assert.deepEqual(fingerprint(owner), fingerprint(unknown), `${method} ${url} with header ${JSON.stringify(value)} (${shape.name})`);
          }
        }
      }
      const without = await app.inject({ method: "GET", url: "/v1/owner/session", headers: { host: HOST } });
      assert.equal(without.statusCode, 404);
      assert.equal(without.headers["cache-control"], undefined, "nothing owner-specific on a turned-away request");
      assert.equal((await app.inject({ method: "GET", url: "/v1/owner/session", headers: onHost() })).statusCode, 401, "positive control: with the header it is the owner API");
    });

    test("the route list GET / serves does not advertise the owner API", async () => {
      const app = appWith();
      const body = (await app.inject({ method: "GET", url: "/", headers: { host: "organizer.example.test" } })).json() as { endpoints: string[] };
      assert.equal(body.endpoints.some((path) => path.includes("/owner")), false);
    });

    test("answers carry Cache-Control: no-store", async () => {
      const app = appWith();
      const response = await app.inject({ method: "GET", url: "/v1/owner/session", headers: onHost() });
      assert.equal(response.headers["cache-control"], "no-store");
    });
  });

  // ── S1-2: password + authenticator, enrolment, lockout, recovery codes ───────

  describe("sign-in", () => {
    test("the password hashing is the repository's own: a hash from password-identity.ts signs in", async () => {
      const username = `legacy${suffix}`;
      const secret = generateTotpSecret();
      await pool.query(
        "INSERT INTO control_plane.owner_accounts(id, username, password_hash, totp_secret, totp_enrolled_at) VALUES ($1,$2,$3,$4,now())",
        [`ownr_${randomBytes(16).toString("hex")}`, username, await hashPassword(PASSWORD), secret],
      );
      const wrong = await signIn(pool, new PhantomLockout(), { username, password: "not the password at all", code: totpCode(secret, clock) }, clock);
      assert.equal((wrong as { error?: string }).error, "INVALID_CREDENTIALS");
      const result = await signIn(pool, new PhantomLockout(), { username, password: PASSWORD, code: totpCode(secret, tick()) }, clock);
      assert.equal(result.ok, true, "the password verified, so the whole sign-in succeeded");
    });

    test("an account with no authenticator yet answers a RIGHT password exactly as a wrong one (401, same body, no cookie), counts it, and never resets the count", async () => {
      // Finding 4 of the boundary review: a 409 for the right password was an oracle, and the reset let a guesser keep guessing.
      const app = appWith();
      await createOwnerAccount(pool, "alice", PASSWORD);
      const ask = (password: string) => app.inject({ method: "POST", url: "/v1/owner/auth/login", headers: onHost(json), payload: { username: "alice", password, code: "000000" } });
      const attempts = async () => (await pool.query("SELECT failed_attempts FROM control_plane.owner_accounts WHERE username = 'alice'")).rows[0].failed_attempts as number;
      const wrong = await ask("not the password at all");
      assert.equal(await attempts(), 1);
      const right = await ask(PASSWORD);
      assert.equal(right.statusCode, 401);
      assert.deepEqual(right.json(), { error: "INVALID_CREDENTIALS" });
      assert.deepEqual([right.statusCode, right.json(), right.headers["set-cookie"]], [wrong.statusCode, wrong.json(), undefined]);
      assert.equal(await attempts(), 2, "the right password did not reset the counter");
      // Five in all lock it, whichever password was typed: the fifth answers as a lock either way.
      await ask(PASSWORD); await ask("another wrong password");
      const fifth = await ask(PASSWORD);
      assert.deepEqual([fifth.statusCode, fifth.json()], [429, { error: "OWNER_LOCKED" }]);
      // Same through the function the route calls, for the record.
      await pool.query("UPDATE control_plane.owner_accounts SET failed_attempts = 0, locked_until = NULL");
      const result = await signIn(pool, new PhantomLockout(), { username: "alice", password: PASSWORD, code: "000000" }, clock);
      assert.deepEqual([result.ok, (result as { error?: string }).error], [false, "INVALID_CREDENTIALS"]);
    });

    test("enrolment: seed shown once, a wrong code refused, the right one turns it on, ten recovery codes shown once, a session opens", async () => {
      const app = appWith();
      const enrolmentToken = ((await createOwnerAccount(pool, "alice", PASSWORD)) as { enrolmentToken: string }).enrolmentToken;
      const start = await app.inject({ method: "POST", url: "/v1/owner/auth/enrol/start", headers: onHost(json), payload: { username: "alice", password: PASSWORD, enrolmentToken } });
      const { secret, otpauthUri } = start.json() as { secret: string; otpauthUri: string };
      assert.match(secret, /^[A-Z2-7]{32}$/);
      assert.ok(otpauthUri.startsWith("otpauth://totp/") && otpauthUri.includes(`secret=${secret}`));
      const bad = await app.inject({ method: "POST", url: "/v1/owner/auth/enrol/confirm", headers: onHost(json), payload: { username: "alice", password: PASSWORD, enrolmentToken, code: "000000" } });
      assert.equal(bad.statusCode, 401);
      assert.equal((await pool.query("SELECT totp_enrolled_at FROM control_plane.owner_accounts WHERE username='alice'")).rows[0].totp_enrolled_at, null);
      const good = await app.inject({ method: "POST", url: "/v1/owner/auth/enrol/confirm", headers: onHost(json), payload: { username: "alice", password: PASSWORD, enrolmentToken, code: totpCode(secret, clock) } });
      assert.equal(good.statusCode, 200);
      const { recoveryCodes } = good.json() as { recoveryCodes: string[] };
      assert.equal(recoveryCodes.length, 10);
      assert.equal(new Set(recoveryCodes).size, 10);
      for (const code of recoveryCodes) assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      const cookies = cookiesFrom(good);
      assert.ok(cookies.kit_owner_session && cookies.kit_owner_csrf);
      const setCookie = (good.headers["set-cookie"] as string[]).join("\n");
      assert.match(setCookie, /kit_owner_session=[^;]+; Path=\/v1\/owner; SameSite=Strict; Secure; HttpOnly/);
      assert.match(setCookie, /kit_owner_csrf=[^;]+; Path=\/; SameSite=Strict; Secure; Max-Age/);
      assert.doesNotMatch(setCookie, /kit_owner_csrf[^\n]*HttpOnly/, "the page must be able to read the CSRF cookie");
      // Stored as digests, never as the codes themselves.
      const stored = await pool.query<{ code_digest: string }>("SELECT code_digest FROM control_plane.owner_recovery_codes");
      assert.equal(stored.rowCount, 10);
      for (const row of stored.rows) assert.ok(!recoveryCodes.some((code) => row.code_digest.includes(code.replace(/-/g, ""))));
      // Once enrolled the seed cannot be shown or replaced again, even with the password.
      const again = await app.inject({ method: "POST", url: "/v1/owner/auth/enrol/start", headers: onHost(json), payload: { username: "alice", password: PASSWORD } });
      assert.equal(again.statusCode, 401);
      assert.deepEqual(again.json(), { error: "INVALID_CREDENTIALS" }, "no hint that the password was right");
      const confirmAgain = await app.inject({ method: "POST", url: "/v1/owner/auth/enrol/confirm", headers: onHost(json), payload: { username: "alice", password: PASSWORD, code: totpCode(secret, tick()) } });
      assert.deepEqual([confirmAgain.statusCode, confirmAgain.json()], [401, { error: "INVALID_CREDENTIALS" }]);
      const seed = (await pool.query("SELECT totp_secret FROM control_plane.owner_accounts WHERE username='alice'")).rows[0].totp_secret;
      assert.equal(seed, secret);
    });

    test("login needs the password AND a code: wrong password, wrong code, missing code and replayed code are all 401", async () => {
      const app = appWith();
      const alice = await freshOwner(app, "alice");
      const wrongPassword = await app.inject({ method: "POST", url: "/v1/owner/auth/login", headers: onHost(json), payload: { username: "alice", password: "not the password!", code: totpCode(alice.secret, tick()) } });
      assert.equal(wrongPassword.statusCode, 401);
      const missing = await app.inject({ method: "POST", url: "/v1/owner/auth/login", headers: onHost(json), payload: { username: "alice", password: PASSWORD } });
      assert.equal(missing.statusCode, 401);
      assert.deepEqual(missing.json(), { error: "INVALID_CREDENTIALS" }, "no hint that the password was right");
      const wrongCode = await app.inject({ method: "POST", url: "/v1/owner/auth/login", headers: onHost(json), payload: { username: "alice", password: PASSWORD, code: "123456" } });
      assert.equal(wrongCode.statusCode, 401);
      const ok = await login(app, alice);
      assert.equal(ok.statusCode, 200, ok.body);
      // The same code, again: single use, even though it is still inside its window.
      const code = totpCode(alice.secret, clock);
      const replay = await app.inject({ method: "POST", url: "/v1/owner/auth/login", headers: onHost(json), payload: { username: "alice", password: PASSWORD, code } });
      assert.equal(replay.statusCode, 401, "a code already used cannot be used again");
    });

    test("the code window is one step either side: two steps early or late is refused", async () => {
      const app = appWith();
      const alice = await freshOwner(app, "alice");
      tick();
      const target = tick(); // two ticks on: one step back is still later than the step enrolment used
      for (const offset of [-120_000, 120_000]) {
        const response = await app.inject({ method: "POST", url: "/v1/owner/auth/login", headers: onHost(json), payload: { username: "alice", password: PASSWORD, code: totpCode(alice.secret, target + offset) } });
        assert.equal(response.statusCode, 401, `offset ${offset}`);
      }
      const early = await app.inject({ method: "POST", url: "/v1/owner/auth/login", headers: onHost(json), payload: { username: "alice", password: PASSWORD, code: totpCode(alice.secret, target - 30_000) } });
      assert.equal(early.statusCode, 200, "one step back is within the window");
    });

    test("a recovery code works once and only once", async () => {
      const app = appWith();
      const alice = await freshOwner(app, "alice");
      const [first, second] = alice.recoveryCodes;
      const used = await app.inject({ method: "POST", url: "/v1/owner/auth/login", headers: onHost(json), payload: { username: "alice", password: PASSWORD, recoveryCode: first!.toLowerCase().replace(/-/g, " ") } });
      assert.equal(used.statusCode, 200, used.body);
      const twice = await app.inject({ method: "POST", url: "/v1/owner/auth/login", headers: onHost(json), payload: { username: "alice", password: PASSWORD, recoveryCode: first } });
      assert.equal(twice.statusCode, 401);
      const other = await app.inject({ method: "POST", url: "/v1/owner/auth/login", headers: onHost(json), payload: { username: "alice", password: PASSWORD, recoveryCode: second } });
      assert.equal(other.statusCode, 200);
      // Two requests racing for the same code: exactly one wins.
      const third = alice.recoveryCodes[2]!;
      const race = await Promise.all([1, 2, 3].map(() => app.inject({ method: "POST", url: "/v1/owner/auth/login", headers: onHost(json), payload: { username: "alice", password: PASSWORD, recoveryCode: third } })));
      assert.equal(race.filter((r) => r.statusCode === 200).length, 1);
    });

    test("five failures lock the account for 15 minutes; a correct sign-in is refused while locked; it opens again afterwards", async () => {
      const app = appWith();
      const alice = await freshOwner(app, "alice");
      const statuses: number[] = [];
      for (let i = 0; i < 5; i += 1) {
        statuses.push((await app.inject({ method: "POST", url: "/v1/owner/auth/login", headers: onHost(json), payload: { username: "alice", password: "wrong wrong wrong!", code: "000000" } })).statusCode);
      }
      assert.deepEqual(statuses, [401, 401, 401, 401, 429], "the fifth failure is the one that locks");
      const row = (await pool.query("SELECT failed_attempts, locked_until > now() + interval '14 minutes' AS long_lock FROM control_plane.owner_accounts WHERE username='alice'")).rows[0];
      assert.equal(row.long_lock, true);
      const whileLocked = await login(app, alice);
      assert.equal(whileLocked.statusCode, 429);
      assert.deepEqual(whileLocked.json(), { error: "OWNER_LOCKED" });
      assert.equal(whileLocked.headers["set-cookie"], undefined);
      await pool.query("UPDATE control_plane.owner_accounts SET locked_until = now() - interval '1 second' WHERE username='alice'");
      const after = await login(app, alice);
      assert.equal(after.statusCode, 200, after.body);
      assert.equal((await pool.query("SELECT failed_attempts FROM control_plane.owner_accounts WHERE username='alice'")).rows[0].failed_attempts, 0, "a success resets the count");
    });

    test("parallel guesses cannot out-run the lockout: of ten at once, at most five are ever checked", async () => {
      const app = appWith();
      await freshOwner(app, "alice");
      const results = await Promise.all(Array.from({ length: 10 }, () => app.inject({ method: "POST", url: "/v1/owner/auth/login", headers: onHost(json), payload: { username: "alice", password: "wrong wrong wrong!", code: "000000" } })));
      assert.equal(results.filter((r) => r.statusCode === 401).length, 4);
      assert.equal(results.filter((r) => r.statusCode === 429).length, 6);
    });

    test("an unknown username behaves exactly like a known one, lockout included", async () => {
      const app = appWith();
      const statuses: number[] = [];
      for (let i = 0; i < 6; i += 1) statuses.push((await app.inject({ method: "POST", url: "/v1/owner/auth/login", headers: onHost(json), payload: { username: "nobody-here", password: "whatever whatever", code: "000000" } })).statusCode);
      assert.deepEqual(statuses, [401, 401, 401, 401, 429, 429]);
    });

    test("a disabled account cannot sign in, and its session and keys stop working", async () => {
      const app = appWith();
      const alice = await freshOwner(app, "alice");
      const key = await app.inject({ method: "POST", url: "/v1/owner/keys", headers: onHost({ ...json, cookie: alice.cookies, "x-csrf-token": alice.csrf }), payload: { name: "k", scope: "read" } });
      const secret = (key.json() as { secret: string }).secret;
      await pool.query("UPDATE control_plane.owner_accounts SET disabled_at = now() WHERE username='alice'");
      assert.equal((await login(app, alice)).statusCode, 401);
      assert.equal((await app.inject({ method: "GET", url: "/v1/owner/accounts", headers: onHost({ cookie: alice.cookies }) })).statusCode, 401);
      assert.equal((await app.inject({ method: "GET", url: "/v1/owner/accounts", headers: onHost({ authorization: `Bearer ${secret}` }) })).statusCode, 401);
    });

    test("disable ends every session and key FOR GOOD: enabling the account again does not revive them, but a fresh sign-in works", async () => {
      // Finding 1 of the boundary review: disable only set disabled_at, so `enable` brought every old credential back.
      const app = appWith();
      const alice = await freshOwner(app, "alice");
      const mint = async (scope: string) => (await app.inject({ method: "POST", url: "/v1/owner/keys", headers: onHost({ ...json, cookie: alice.cookies, "x-csrf-token": alice.csrf }), payload: { name: scope, scope } })).json() as { secret: string };
      const act = await mint("act");
      const read = await mint("read");
      const status = async (headers: Record<string, string>, url = "/v1/owner/keys") => (await app.inject({ method: "GET", url, headers: onHost(headers) })).statusCode;
      assert.deepEqual([await status({ cookie: alice.cookies }), await status({ authorization: `Bearer ${act.secret}` }), await status({ authorization: `Bearer ${read.secret}` }, "/v1/owner/accounts")], [200, 200, 200]);

      assert.ok(await setOwnerDisabled(pool, "alice", true));
      assert.deepEqual([await status({ cookie: alice.cookies }), await status({ authorization: `Bearer ${act.secret}` })], [401, 401], "disabled: refused");
      assert.equal((await pool.query("SELECT 1 FROM control_plane.owner_sessions WHERE revoked_at IS NULL")).rowCount, 0, "revoked in the table, not merely masked by disabled_at");
      assert.equal((await pool.query("SELECT 1 FROM control_plane.owner_api_keys WHERE revoked_at IS NULL")).rowCount, 0);

      assert.ok(await setOwnerDisabled(pool, "alice", false));
      assert.deepEqual(
        [await status({ cookie: alice.cookies }), await status({ authorization: `Bearer ${act.secret}` }), await status({ authorization: `Bearer ${read.secret}` }, "/v1/owner/accounts")],
        [401, 401, 401], "enabled again: the old session and both old keys stay dead",
      );
      const fresh = await login(app, alice);
      assert.equal(fresh.statusCode, 200, "positive control: the account itself is enabled and a new sign-in works");
      const set = cookiesFrom(fresh);
      assert.equal(await status({ cookie: `kit_owner_session=${encodeURIComponent(set.kit_owner_session!)}` }), 200);
    });

    test("logout ends the session; an expired session is refused", async () => {
      const app = appWith();
      const alice = await freshOwner(app, "alice");
      assert.equal((await app.inject({ method: "GET", url: "/v1/owner/session", headers: onHost({ cookie: alice.cookies }) })).statusCode, 200);
      const noCsrf = await app.inject({ method: "POST", url: "/v1/owner/auth/logout", headers: onHost({ cookie: alice.cookies }) });
      assert.equal(noCsrf.statusCode, 403);
      const out = await app.inject({ method: "POST", url: "/v1/owner/auth/logout", headers: onHost({ cookie: alice.cookies, "x-csrf-token": alice.csrf }) });
      assert.equal(out.statusCode, 200);
      assert.equal((await app.inject({ method: "GET", url: "/v1/owner/session", headers: onHost({ cookie: alice.cookies }) })).statusCode, 401);
      const second = await login(app, alice);
      const cookies = cookiesFrom(second);
      await pool.query("UPDATE control_plane.owner_sessions SET expires_at = now() - interval '1 second'");
      assert.equal((await app.inject({ method: "GET", url: "/v1/owner/session", headers: onHost({ cookie: `kit_owner_session=${cookies.kit_owner_session}` }) })).statusCode, 401);
    });

    test("a sign-in from another origin is refused before anything is checked", async () => {
      const app = appWith();
      const response = await app.inject({ method: "POST", url: "/v1/owner/auth/login", headers: onHost({ ...json, origin: "https://evil.example.test" }), payload: { username: "alice", password: PASSWORD, code: "000000" } });
      assert.equal(response.statusCode, 403);
      assert.deepEqual(response.json(), { error: "ORIGIN_INVALID" });
    });

    test("the sign-in routes are rate limited per address", async () => {
      const app = appWith();
      let limited = 0;
      for (let i = 0; i < 25; i += 1) {
        const r = await app.inject({ method: "POST", url: "/v1/owner/auth/login", headers: onHost(json), payload: { username: `user-${i}-x`, password: "whatever whatever", code: "000000" } });
        if (r.statusCode === 429 && (r.json() as { error: string }).error === "RATE_LIMITED") limited += 1;
      }
      assert.ok(limited >= 4, `limited ${limited}`);
    });
  });

  // ── S1-2: the owner and organizer sides never accept each other's credentials ─

  describe("session isolation", () => {
    async function organizerSession(): Promise<{ cookie: string; csrf: string; userId: string }> {
      const userId = id("user");
      await pool.query("INSERT INTO control_plane.users(id,status,display_name) VALUES ($1,'active','Org')", [userId]);
      const raw = `org-${suffix}${randomBytes(8).toString("hex")}`, csrf = `csrf-${suffix}${randomBytes(8).toString("hex")}`;
      const digest = (v: string) => `sha256:${require_sha(v)}`;
      await pool.query("INSERT INTO control_plane.web_sessions(id,user_id,token_digest,csrf_digest,expires_at) VALUES ($1,$2,$3,$4,now() + interval '1 hour')", [id("wsess"), userId, digest(raw), digest(csrf)]);
      return { cookie: `kit_session=${raw}; kit_csrf=${csrf}`, csrf, userId };
    }
    const require_sha = (v: string) => createHashHex(v);

    test("an organizer session, under its own cookie name or the owner's, gets 401 on every owner route", async () => {
      const app = appWith({ portal: portalDeps() });
      const org = await organizerSession();
      const asOrganizer = await app.inject({ method: "GET", url: "/v1/me", headers: { host: "organizer.example.test", cookie: org.cookie } });
      assert.equal(asOrganizer.statusCode, 200, "the organizer session is real: the organizer route accepts it");
      const raw = org.cookie.split(";")[0]!.split("=")[1]!;
      for (const cookie of [org.cookie, `kit_owner_session=${raw}; kit_owner_csrf=x`]) {
        for (const url of ["/v1/owner/session", "/v1/owner/accounts", "/v1/owner/trips", "/v1/owner/keys"]) {
          const response = await app.inject({ method: "GET", url, headers: onHost({ cookie }) });
          assert.equal(response.statusCode, 401, `${url} with ${cookie.slice(0, 18)}`);
        }
        const mutation = await app.inject({ method: "POST", url: "/v1/owner/keys", headers: onHost({ ...json, cookie, "x-csrf-token": "x" }), payload: { name: "k", scope: "act" } });
        assert.equal(mutation.statusCode, 401);
      }
    });

    test("an owner session gets nothing on organizer routes, under any cookie name", async () => {
      const app = appWith({ portal: portalDeps() });
      const alice = await freshOwner(app, "alice");
      const token = alice.cookies.split(";")[0]!.split("=")[1]!;
      for (const cookie of [alice.cookies, `kit_session=${token}; kit_csrf=${alice.csrf}`]) {
        for (const host of ["organizer.example.test", HOST]) {
          const response = await app.inject({ method: "GET", url: "/v1/me", headers: { host, cookie } });
          assert.equal(response.statusCode, 401, `${host} ${cookie.slice(0, 14)}`);
        }
      }
    });

    test("an owner key and the admin key are not each other's: neither opens the other's routes", async () => {
      const ADMIN = "admin-key-for-isolation-test";
      const app = appWith({ admin: { db: pool, apiKey: ADMIN } });
      const alice = await freshOwner(app, "alice");
      const created = await app.inject({ method: "POST", url: "/v1/owner/keys", headers: onHost({ ...json, cookie: alice.cookies, "x-csrf-token": alice.csrf }), payload: { name: "all", scope: "act" } });
      const ownerKey = (created.json() as { secret: string }).secret;
      // The owner key on the admin API: refused (it goes in X-API-Key there, and is not the admin key in any header).
      for (const headers of [{ "x-api-key": ownerKey }, { authorization: `Bearer ${ownerKey}` }]) {
        const response = await app.inject({ method: "GET", url: "/v1/admin/versions", headers: { host: HOST, ...headers } });
        assert.equal(response.statusCode, 401);
      }
      // The admin key on the owner API: refused as a Bearer, and ignored as X-API-Key.
      assert.equal((await app.inject({ method: "GET", url: "/v1/owner/accounts", headers: onHost({ authorization: `Bearer ${ADMIN}` }) })).statusCode, 401);
      assert.equal((await app.inject({ method: "GET", url: "/v1/owner/accounts", headers: onHost({ "x-api-key": ADMIN }) })).statusCode, 401);
      assert.equal((await app.inject({ method: "GET", url: "/v1/admin/versions", headers: { host: HOST, "x-api-key": ADMIN } })).statusCode, 200, "the admin key still works where it belongs");
    });
  });

  // ── S1-4: owner API keys ─────────────────────────────────────────────────────

  describe("owner API keys", () => {
    const withSession = (who: { cookies: string; csrf: string }, extra: Record<string, string> = {}) => onHost({ ...json, cookie: who.cookies, "x-csrf-token": who.csrf, ...extra });

    test("created named and scoped, shown once, stored hashed, listed without the secret, revocable", async () => {
      const app = appWith();
      const alice = await freshOwner(app, "alice");
      const created = await app.inject({ method: "POST", url: "/v1/owner/keys", headers: withSession(alice), payload: { name: "  nightly export  ", scope: "read" } });
      assert.equal(created.statusCode, 201, created.body);
      const { key, secret } = created.json() as { key: { id: string; name: string; scope: string; prefix: string }; secret: string };
      assert.equal(key.name, "nightly export");
      assert.equal(key.scope, "read");
      assert.match(secret, /^kok_[A-Za-z0-9_-]{43}$/);
      assert.equal(key.prefix, secret.slice(0, 10));
      const rows = await pool.query("SELECT * FROM control_plane.owner_api_keys");
      assert.equal(JSON.stringify(rows.rows).includes(secret), false, "the secret is nowhere in the table");
      assert.match(rows.rows[0].key_digest, /^sha256:[a-f0-9]{64}$/);

      const act = await app.inject({ method: "POST", url: "/v1/owner/keys", headers: withSession(alice), payload: { name: "manager", scope: "act" } });
      const actSecret = (act.json() as { secret: string }).secret;
      const list = await app.inject({ method: "GET", url: "/v1/owner/keys", headers: onHost({ cookie: alice.cookies }) });
      const body = list.json() as { keys: Array<Record<string, unknown>> };
      assert.equal(body.keys.length, 2);
      assert.equal(JSON.stringify(body).includes(secret) || JSON.stringify(body).includes(actSecret), false, "never shown twice");
      assert.ok(body.keys.every((k) => k.lastUsedAt === null));

      assert.equal((await app.inject({ method: "GET", url: "/v1/owner/accounts", headers: onHost({ authorization: `Bearer ${secret}` }) })).statusCode, 200);
      const used = await app.inject({ method: "GET", url: "/v1/owner/keys", headers: onHost({ authorization: `Bearer ${actSecret}` }) });
      const usedKeys = (used.json() as { keys: Array<{ id: string; lastUsedAt: string | null }> }).keys;
      assert.ok(usedKeys.find((k) => k.id === key.id)!.lastUsedAt, "last_used_at is recorded");

      const revoked = await app.inject({ method: "DELETE", url: `/v1/owner/keys/${key.id}`, headers: onHost({ cookie: alice.cookies, "x-csrf-token": alice.csrf }) });
      assert.equal(revoked.statusCode, 200);
      assert.equal((await app.inject({ method: "GET", url: "/v1/owner/accounts", headers: onHost({ authorization: `Bearer ${secret}` }) })).statusCode, 401, "a revoked key stops at once");
      assert.equal((await app.inject({ method: "DELETE", url: `/v1/owner/keys/${key.id}`, headers: onHost({ cookie: alice.cookies, "x-csrf-token": alice.csrf }) })).statusCode, 404);
    });

    test("a control character (NUL) in a key name is a 400 INVALID_NAME, never a database error; an account id with one is a plain 404", async () => {
      const app = appWith();
      const alice = await freshOwner(app, "alice");
      for (const name of ["bad\u0000name", "\u0000", "tab\there", "line\nbreak", "bell\u0007", "del\u007f"]) {
        const response = await app.inject({ method: "POST", url: "/v1/owner/keys", headers: withSession(alice), payload: { name, scope: "read" } });
        assert.equal(response.statusCode, 400, `${JSON.stringify(name)}: ${response.body}`);
        assert.deepEqual(response.json(), { error: "INVALID_NAME" });
      }
      assert.equal((await app.inject({ method: "POST", url: "/v1/owner/keys", headers: withSession(alice), payload: { name: "ordinary name", scope: "read" } })).statusCode, 201);
      for (const id of ["%00", "user_%00x"]) {
        const response = await app.inject({ method: "GET", url: `/v1/owner/accounts/${id}`, headers: onHost({ cookie: alice.cookies }) });
        assert.equal(response.statusCode, 404, `${id}: ${response.body}`);
        assert.deepEqual(response.json(), { error: "ACCOUNT_NOT_FOUND" });
      }
    });

    test("scope: a read key reads, is refused the act route (403) and cannot manage keys; an act key lists keys but cannot create or revoke them", async () => {
      const app = appWith();
      const alice = await freshOwner(app, "alice");
      const make = async (scope: string) => ((await app.inject({ method: "POST", url: "/v1/owner/keys", headers: withSession(alice), payload: { name: scope, scope } })).json() as { secret: string }).secret;
      const read = await make("read");
      const act = await make("act");
      const bearer = (secret: string, extra: Record<string, string> = {}) => onHost({ authorization: `Bearer ${secret}`, ...extra });
      for (const url of ["/v1/owner/session", "/v1/owner/accounts", "/v1/owner/trips"]) {
        assert.equal((await app.inject({ method: "GET", url, headers: bearer(read) })).statusCode, 200, url);
        assert.equal((await app.inject({ method: "GET", url, headers: bearer(act) })).statusCode, 200, url);
      }
      const refused = await app.inject({ method: "GET", url: "/v1/owner/keys", headers: bearer(read) });
      assert.equal(refused.statusCode, 403);
      assert.deepEqual(refused.json(), { error: "INSUFFICIENT_SCOPE" });
      assert.equal((await app.inject({ method: "GET", url: "/v1/owner/keys", headers: bearer(act) })).statusCode, 200);
      for (const secret of [read, act]) {
        const mint = await app.inject({ method: "POST", url: "/v1/owner/keys", headers: bearer(secret, json), payload: { name: "child", scope: "act" } });
        assert.equal(mint.statusCode, 403);
        assert.deepEqual(mint.json(), { error: "SESSION_REQUIRED" });
      }
      assert.equal((await pool.query("SELECT 1 FROM control_plane.owner_api_keys")).rowCount, 2, "no key was minted by a key");
      assert.equal((await app.inject({ method: "GET", url: "/v1/owner/accounts", headers: bearer("kok_" + "A".repeat(43)) })).statusCode, 401);
      assert.equal((await app.inject({ method: "GET", url: "/v1/owner/accounts", headers: onHost({ authorization: "Basic abc" }) })).statusCode, 401);
    });

    test("a state-changing session request needs its CSRF token and our origin", async () => {
      const app = appWith();
      const alice = await freshOwner(app, "alice");
      const payload = { name: "k", scope: "read" };
      assert.equal((await app.inject({ method: "POST", url: "/v1/owner/keys", headers: onHost({ ...json, cookie: alice.cookies }), payload })).statusCode, 403, "no token");
      assert.equal((await app.inject({ method: "POST", url: "/v1/owner/keys", headers: onHost({ ...json, cookie: alice.cookies, "x-csrf-token": "wrong" }), payload })).statusCode, 403, "wrong token");
      assert.equal((await app.inject({ method: "POST", url: "/v1/owner/keys", headers: onHost({ ...json, cookie: alice.cookies, "x-csrf-token": alice.csrf, origin: "https://evil.example.test" }), payload })).statusCode, 403, "foreign origin");
      assert.equal((await app.inject({ method: "POST", url: "/v1/owner/keys", headers: onHost({ ...json, cookie: alice.cookies, "x-csrf-token": alice.csrf, origin: "null" }), payload })).statusCode, 403, "origin null");
      assert.equal((await app.inject({ method: "POST", url: "/v1/owner/keys", headers: onHost({ ...json, cookie: alice.cookies, "x-csrf-token": alice.csrf, origin: ORIGIN }), payload })).statusCode, 201);
      for (const bad of [{ name: "", scope: "read" }, { name: "x".repeat(81), scope: "read" }, { name: "k", scope: "admin" }, { name: "k" }, { name: 5, scope: "read" }]) {
        assert.equal((await app.inject({ method: "POST", url: "/v1/owner/keys", headers: withSession(alice), payload: bad })).statusCode, 400, JSON.stringify(bad));
      }
    });

    test("one owner cannot revoke another owner's key", async () => {
      const app = appWith();
      const alice = await freshOwner(app, "alice");
      const bob = await freshOwner(app, "bobby");
      const made = await app.inject({ method: "POST", url: "/v1/owner/keys", headers: withSession(alice), payload: { name: "mine", scope: "read" } });
      const keyId = (made.json() as { key: { id: string } }).key.id;
      assert.equal((await app.inject({ method: "DELETE", url: `/v1/owner/keys/${keyId}`, headers: onHost({ cookie: bob.cookies, "x-csrf-token": bob.csrf }) })).statusCode, 404);
    });
  });

  // ── S1-5: the read routes ─────────────────────────────────────────────────────

  describe("accounts and trips", () => {
    test("each account with its trip counts and last activity; one account with its trips; every non-retired trip with owner, members and channels", async () => {
      const app = appWith();
      const alice = await freshOwner(app, "alice");
      const asOwner = onHost({ cookie: alice.cookies });
      const mk = async (name: string) => { const userId = id("user"); await pool.query("INSERT INTO control_plane.users(id,status,display_name,given_name) VALUES ($1,'active',$2,$2)", [userId, name]); return userId; };
      const trip = async (slug: string, state: string, extra = "") => {
        const tripId = id("trip");
        await pool.query(`INSERT INTO control_plane.trips(id,slug,lifecycle_state,title) VALUES ($1,$2,$3,'t')`, [tripId, `${slug}-${suffix}`, state]);
        if (extra) await pool.query(extra, [tripId]);
        return tripId;
      };
      const member = (tripId: string, userId: string, role: string, status = "active") =>
        pool.query("INSERT INTO control_plane.trip_memberships(id,trip_id,user_id,role,status) VALUES ($1,$2,$3,$4,$5)", [id("memb"), tripId, userId, role, status]);
      const binding = (tripId: string, platform: "telegram" | "whatsapp" | "web", closed = false) => {
        const chat = platform === "telegram" ? String(-1000000000 - Math.floor(Math.random() * 1e9)) : platform === "whatsapp" ? `wa_${randomBytes(16).toString("hex")}@g` : `web_${randomBytes(16).toString("hex")}@r`;
        return pool.query(
          `INSERT INTO control_plane.telegram_chat_bindings(id,chat_id,trip_id,hermes_profile,platform,closed_at,closed_reason${platform === "whatsapp" && !closed ? ",transport_address" : ""})
           VALUES ($1,$2,$3,'prof',$4,$5,$6${platform === "whatsapp" && !closed ? ",'x'" : ""})`,
          [id("tcb"), chat, tripId, platform, closed ? new Date() : null, closed ? "test" : null]);
      };

      const dana = await mk("Dana Organizer");
      const erin = await mk("Erin Idle");
      const guest = await mk("Gus Guest");
      const live = await trip("alsace-live", "ready_private");
      const draft = await trip("alsace-draft", "intake_in_progress");
      const done = await trip("paris-done", "completed");
      const gone = await trip(`retired-old-${suffix}`.slice(0, 40), "ready_private");
      const suspended = await trip("alsace-paused", "active");
      await pool.query("UPDATE control_plane.trips SET suspended_at = now(), suspended_reason = 'test' WHERE id = $1", [suspended]);
      for (const t of [live, draft, done, gone, suspended]) await member(t, dana, "owner");
      await member(live, guest, "member");
      await member(live, erin, "member", "revoked");
      await binding(live, "telegram"); await binding(live, "whatsapp"); await binding(live, "web"); await binding(live, "telegram", true);
      await pool.query(
        `INSERT INTO control_plane.assistant_events(event_id,trip_id,occurred_at,source_service,event_type,outcome,message_length_bucket)
         VALUES (gen_random_uuid(), $1, '2026-12-01T10:00:00Z', 'relay', 'reply_sent', 'reply_delivered', '1_40')`, [live]);

      await pool.query("UPDATE control_plane.trips SET updated_at = '2026-11-01T00:00:00Z' WHERE id = $1", [live]);
      const accounts = (await app.inject({ method: "GET", url: "/v1/owner/accounts?limit=500", headers: asOwner })).json() as { accounts: Array<Record<string, unknown>> };
      const byId = Object.fromEntries(accounts.accounts.map((a) => [a.id as string, a]));
      assert.equal(byId[dana]!.displayName, "Dana Organizer");
      assert.equal(byId[dana]!.tripCount, 4, "the retired trip is not counted");
      assert.equal(byId[dana]!.activeTripCount, 1, "only the built, unsuspended trip is active");
      assert.ok(byId[dana]!.lastActivityAt, "has a last activity");
      assert.equal(byId[guest]!.tripCount, 1);
      assert.equal(byId[erin]!.tripCount, 0, "a revoked membership is not a trip");
      assert.equal(byId[erin]!.activeTripCount, 0);
      assert.equal(byId[erin]!.lastActivityAt, null);
      assert.ok(typeof byId[dana]!.createdAt === "string");

      const detail = (await app.inject({ method: "GET", url: `/v1/owner/accounts/${dana}`, headers: asOwner })).json() as { id: string; trips: Array<{ slug: string; state: string; role: string; active: boolean; lastActivityAt: string | null }> };
      assert.equal(detail.id, dana);
      assert.deepEqual(detail.trips.map((t) => t.slug).sort(), [`alsace-draft-${suffix}`, `alsace-live-${suffix}`, `alsace-paused-${suffix}`, `paris-done-${suffix}`]);
      const liveRow = detail.trips.find((t) => t.slug.startsWith("alsace-live"))!;
      assert.deepEqual({ state: liveRow.state, role: liveRow.role, active: liveRow.active }, { state: "ready_private", role: "owner", active: true });
      assert.equal(liveRow.lastActivityAt, "2026-12-01T10:00:00.000Z", "the newest companion event outranks the trip own older updated_at");
      assert.equal(detail.trips.find((t) => t.slug.startsWith("alsace-paused"))!.active, false);
      assert.equal((await app.inject({ method: "GET", url: `/v1/owner/accounts/${id("user")}`, headers: asOwner })).statusCode, 404);
      assert.equal((await app.inject({ method: "GET", url: "/v1/owner/accounts/not-an-id", headers: asOwner })).statusCode, 404);

      const trips = (await app.inject({ method: "GET", url: "/v1/owner/trips?limit=500", headers: asOwner })).json() as { trips: Array<Record<string, unknown>> };
      const slugs = trips.trips.map((t) => t.slug as string);
      assert.ok(!slugs.some((s) => s.startsWith("retired-")), "retired trips are not listed");
      const liveTrip = trips.trips.find((t) => t.id === live)!;
      assert.deepEqual(liveTrip.channels, ["telegram", "web", "whatsapp"], "open bindings only, each platform once");
      assert.equal(liveTrip.memberCount, 2, "owner + guest; the revoked member is not counted");
      assert.deepEqual(liveTrip.owner, { id: dana, displayName: "Dana Organizer" });
      assert.equal(liveTrip.state, "ready_private");
      assert.equal(liveTrip.active, true);
      assert.equal(liveTrip.lastActivityAt, "2026-12-01T10:00:00.000Z");
      assert.deepEqual(trips.trips.find((t) => t.id === draft)!.channels, []);

      // Counts and ids only: nothing that looks like message text, chat ids or addresses is anywhere in either answer.
      const everything = JSON.stringify([accounts, detail, trips]);
      assert.doesNotMatch(everything, /transport_address|chat_id|wa_[0-9a-f]{32}|web_[0-9a-f]{32}@r|hermes|"text"|"message"/);
      // Paging is bounded.
      const page = (await app.inject({ method: "GET", url: "/v1/owner/trips?limit=1&offset=1", headers: asOwner })).json() as { trips: unknown[]; limit: number; offset: number };
      assert.equal(page.trips.length, 1);
      assert.deepEqual([page.limit, page.offset], [1, 1]);
      const huge = (await app.inject({ method: "GET", url: "/v1/owner/trips?limit=999999999", headers: asOwner })).json() as { limit: number };
      assert.equal(huge.limit, 500);
    });

    test("every read route needs a credential", async () => {
      const app = appWith();
      for (const url of ["/v1/owner/accounts", `/v1/owner/accounts/${id("user")}`, "/v1/owner/trips", "/v1/owner/session", "/v1/owner/keys"]) {
        assert.equal((await app.inject({ method: "GET", url, headers: onHost() })).statusCode, 401, url);
      }
    });
  });

  // ── S1-7: audit ────────────────────────────────────────────────────────────────

  describe("audit", () => {
    test("login, failed login, lockout and key actions are in the audit log with no secret in any row", async () => {
      const app = appWith();
      const alice = await freshOwner(app, "alice");
      const ownerId = (await pool.query("SELECT id FROM control_plane.owner_accounts WHERE username='alice'")).rows[0].id as string;
      const typedByMistake = "hunter2-typed-in-the-username-box";
      await app.inject({ method: "POST", url: "/v1/owner/auth/login", headers: onHost(json), payload: { username: typedByMistake, password: PASSWORD, code: "000000" } });
      for (let i = 0; i < 5; i += 1) await app.inject({ method: "POST", url: "/v1/owner/auth/login", headers: onHost(json), payload: { username: "alice", password: "wrong wrong wrong!", code: "000000" } });
      await pool.query("UPDATE control_plane.owner_accounts SET locked_until = NULL, failed_attempts = 0 WHERE id = $1", [ownerId]);
      // Signing in again ends the first session, so carry on with the new one.
      const relogin = cookiesFrom(await login(app, alice));
      alice.cookies = `kit_owner_session=${encodeURIComponent(relogin.kit_owner_session!)}; kit_owner_csrf=${encodeURIComponent(relogin.kit_owner_csrf!)}`;
      alice.csrf = relogin.kit_owner_csrf!;
      const made = await app.inject({ method: "POST", url: "/v1/owner/keys", headers: onHost({ ...json, cookie: alice.cookies, "x-csrf-token": alice.csrf }), payload: { name: "audited", scope: "act" } });
      const { key, secret } = made.json() as { key: { id: string }; secret: string };
      await app.inject({ method: "GET", url: "/v1/owner/keys", headers: onHost({ authorization: `Bearer ${secret}` }) });
      const read = (await app.inject({ method: "POST", url: "/v1/owner/keys", headers: onHost({ ...json, cookie: alice.cookies, "x-csrf-token": alice.csrf }), payload: { name: "r", scope: "read" } })).json() as { secret: string };
      await app.inject({ method: "GET", url: "/v1/owner/keys", headers: onHost({ authorization: `Bearer ${read.secret}` }) });
      await app.inject({ method: "DELETE", url: `/v1/owner/keys/${key.id}`, headers: onHost({ cookie: alice.cookies, "x-csrf-token": alice.csrf }) });

      const rows = (await pool.query<{ actor_ref: string; action: string; target_ref: string; evidence: unknown }>(
        "SELECT actor_ref, action, target_ref, evidence FROM control_plane.audit_events WHERE action LIKE 'owner.%' ORDER BY occurred_at")).rows
        .filter((r) => r.actor_ref === `owner:${ownerId}` || r.actor_ref === "owner:anonymous");
      const actions = rows.map((r) => r.action);
      for (const wanted of ["owner.enrol_started", "owner.enrolled", "owner.login", "owner.login_failed", "owner.lockout", "owner.key_created", "owner.key_revoked", "owner.key_denied"]) {
        assert.ok(actions.includes(wanted), `${wanted} is audited; got ${[...new Set(actions)].join(", ")}`);
      }
      assert.equal(actions.filter((a) => a === "owner.lockout").length, 1, "one row per lockout, not one per refused guess");
      const text = JSON.stringify(rows);
      for (const secretValue of [PASSWORD, alice.secret, secret, read.secret, typedByMistake, "wrong wrong wrong!", ...alice.recoveryCodes, alice.csrf, alice.cookies]) {
        assert.equal(text.includes(secretValue), false, `no secret in the audit trail: ${secretValue.slice(0, 6)}...`);
      }
      assert.equal(text.includes("alice"), false, "no username either");
      // And the admin audit route's own reader serves them (their actor/target pass its redaction).
      const served = await listAuditEvents(pool, { action: "owner.login", limit: 200 });
      assert.ok(served.events.some((e) => e.actorRef === `owner:${ownerId}`));
      assert.ok(served.events.every((e) => JSON.stringify(e.evidence) === "{}"), "owner evidence is withheld by the admin allow-list by default");
    });
  });

  // ── owner decisions after the review: the one-time enrolment code, and what a reset or a sign-in ends ──

  describe("enrolment code and session ending", () => {
    const enrol = (app: App, route: "start" | "confirm", payload: Record<string, unknown>) =>
      app.inject({ method: "POST", url: `/v1/owner/auth/enrol/${route}`, headers: onHost(json), payload: { username: "alice", password: PASSWORD, ...payload } });

    test("a password alone cannot start or confirm enrolment: without the code it is refused exactly like a wrong password, and counted", async () => {
      const app = appWith();
      const made = (await createOwnerAccount(pool, "alice", PASSWORD)) as { enrolmentToken: string };
      for (const body of [{}, { enrolmentToken: "" }, { enrolmentToken: "AAAA-BBBB-CCCC-DDDD-EEEE" }, { enrolmentToken: 12345 }]) {
        for (const route of ["start", "confirm"] as const) {
          await pool.query("UPDATE control_plane.owner_accounts SET failed_attempts = 0, locked_until = NULL");
          const response = await enrol(app, route, { ...body, code: "000000" });
          assert.deepEqual([response.statusCode, response.json()], [401, { error: "INVALID_CREDENTIALS" }], `${route} ${JSON.stringify(body)}`);
        }
      }
      assert.equal((await pool.query("SELECT totp_secret FROM control_plane.owner_accounts WHERE username='alice'")).rows[0].totp_secret, null, "no seed was ever made");
      // A refusal is counted like a wrong password: at four earlier failures, the next one is the fifth and locks.
      await pool.query("UPDATE control_plane.owner_accounts SET failed_attempts = 4, locked_until = NULL");
      const fifth = await enrol(app, "start", { enrolmentToken: "AAAA-BBBB-CCCC-DDDD-EEEE" });
      assert.deepEqual([fifth.statusCode, fifth.json()], [429, { error: "OWNER_LOCKED" }]);
      assert.equal((await enrol(app, "start", { enrolmentToken: made.enrolmentToken })).statusCode, 429, "locked even for the right code");
    });

    test("the code is stored hashed, works on any spelling, opens enrolment only (never a session), and is spent by confirming", async () => {
      const app = appWith();
      const made = (await createOwnerAccount(pool, "alice", PASSWORD)) as { enrolmentToken: string };
      assert.match(made.enrolmentToken, /^[A-Z2-9]{4}(-[A-Z2-9]{4}){4}$/);
      const row = (await pool.query("SELECT enrolment_token_digest, enrolment_token_expires_at > now() + interval '23 hours 59 minutes' AS day, enrolment_token_expires_at < now() + interval '24 hours 1 minute' AS ok FROM control_plane.owner_accounts")).rows[0];
      assert.match(row.enrolment_token_digest, /^sha256:[a-f0-9]{64}$/);
      assert.deepEqual([row.day, row.ok], [true, true], "valid for 24 hours");
      assert.equal(JSON.stringify(row).includes(made.enrolmentToken.replace(/-/g, "")), false);
      const spelled = made.enrolmentToken.toLowerCase().replace(/-/g, " ");
      const login = await app.inject({ method: "POST", url: "/v1/owner/auth/login", headers: onHost(json), payload: { username: "alice", password: PASSWORD, code: "000000", recoveryCode: made.enrolmentToken } });
      assert.equal(login.statusCode, 401, "the code is not a login credential: sign-in refuses it like any wrong credential");
      assert.equal(login.headers["set-cookie"], undefined);
      const start = await enrol(app, "start", { enrolmentToken: spelled });
      assert.equal(start.statusCode, 200, start.body);
      const secret = (start.json() as { secret: string }).secret;
      const wrongCode = await enrol(app, "confirm", { enrolmentToken: made.enrolmentToken, code: "000000" });
      assert.equal(wrongCode.statusCode, 401);
      const confirmed = await enrol(app, "confirm", { enrolmentToken: made.enrolmentToken, code: totpCode(secret, clock) });
      assert.equal(confirmed.statusCode, 200, confirmed.body);
      assert.deepEqual((await pool.query("SELECT enrolment_token_digest, enrolment_token_expires_at FROM control_plane.owner_accounts")).rows[0], { enrolment_token_digest: null, enrolment_token_expires_at: null });
      assert.equal((await enrol(app, "start", { enrolmentToken: made.enrolmentToken })).statusCode, 401, "spent");
    });

    test("an expired code is refused like a wrong one", async () => {
      const app = appWith();
      const made = (await createOwnerAccount(pool, "alice", PASSWORD)) as { enrolmentToken: string };
      await pool.query("UPDATE control_plane.owner_accounts SET enrolment_token_expires_at = now() - interval '1 second'");
      const response = await enrol(app, "start", { enrolmentToken: made.enrolmentToken });
      assert.deepEqual([response.statusCode, response.json()], [401, { error: "INVALID_CREDENTIALS" }]);
    });

    test("a successful sign-in ends the owner's other sessions (and only theirs)", async () => {
      const app = appWith();
      const alice = await freshOwner(app, "alice");
      const bob = await freshOwner(app, "bobby");
      const second = await login(app, alice);
      assert.equal(second.statusCode, 200);
      const fresh = cookiesFrom(second);
      assert.equal((await app.inject({ method: "GET", url: "/v1/owner/session", headers: onHost({ cookie: alice.cookies }) })).statusCode, 401, "the earlier session is over");
      assert.equal((await app.inject({ method: "GET", url: "/v1/owner/session", headers: onHost({ cookie: `kit_owner_session=${encodeURIComponent(fresh.kit_owner_session!)}` }) })).statusCode, 200);
      assert.equal((await app.inject({ method: "GET", url: "/v1/owner/session", headers: onHost({ cookie: bob.cookies }) })).statusCode, 200, "another owner's session is untouched");
    });
  });

  // ── findings of the boundary review ──────────────────────────────────────────

  describe("boundary review fixes", () => {
    test("the enrol routes do not tell a right password from a wrong one at the attempt that locks the account", async () => {
      const app = appWith();
      const alice = await freshOwner(app, "alice");
      for (const route of ["start", "confirm"]) {
        await pool.query("UPDATE control_plane.owner_accounts SET failed_attempts = 0, locked_until = NULL WHERE username = 'alice'");
        const seen: Array<Array<number>> = [];
        for (const password of [PASSWORD, "wrong wrong wrong!"]) {
          await pool.query("UPDATE control_plane.owner_accounts SET failed_attempts = 4, locked_until = NULL WHERE username = 'alice'");
          const response = await app.inject({ method: "POST", url: `/v1/owner/auth/enrol/${route}`, headers: onHost(json), payload: { username: "alice", password, code: totpCode(alice.secret, tick()) } });
          seen.push([response.statusCode]);
          assert.deepEqual(response.json(), { error: "OWNER_LOCKED" }, `${route} with ${password === PASSWORD ? "the right" : "a wrong"} password at the fifth attempt`);
        }
        assert.deepEqual(seen, [[429], [429]]);
      }
    });

    test("a flood of distinct addresses cannot lock the owner out: the limiter drops its oldest entry instead of refusing everyone", async () => {
      const app = appWith({}, proxyProfile);
      const alice = await freshOwner(app, "alice");
      for (let i = 0; i < 4200; i += 1) {
        await app.inject({ method: "POST", url: "/v1/owner/auth/login", remoteAddress: "127.0.0.1", headers: onHost({ ...json, "x-forwarded-for": `2001:db8::${i.toString(16)}` }), payload: { username: "!", password: "x" } });
      }
      const real = await app.inject({
        method: "POST", url: "/v1/owner/auth/login", remoteAddress: "127.0.0.1", headers: onHost({ ...json, "x-forwarded-for": "198.51.100.7" }),
        payload: { username: "alice", password: PASSWORD, code: totpCode(alice.secret, tick()) },
      });
      assert.equal(real.statusCode, 200, real.body);
    });

    test("reads of accounts, one account and trips are audited with who and through what, and no secret", async () => {
      const app = appWith();
      const alice = await freshOwner(app, "alice");
      const ownerId = (await pool.query("SELECT id FROM control_plane.owner_accounts WHERE username='alice'")).rows[0].id as string;
      const made = (await app.inject({ method: "POST", url: "/v1/owner/keys", headers: onHost({ ...json, cookie: alice.cookies, "x-csrf-token": alice.csrf }), payload: { name: "reader", scope: "read" } })).json() as { key: { id: string }; secret: string };
      const userId = id("user");
      await pool.query("INSERT INTO control_plane.users(id,status,display_name) VALUES ($1,'active','X')", [userId]);
      const before = (await pool.query("SELECT count(*)::int AS n FROM control_plane.audit_events WHERE actor_ref = $1 AND action LIKE 'owner.read.%'", [`owner:${ownerId}`])).rows[0].n;
      await app.inject({ method: "GET", url: "/v1/owner/accounts", headers: onHost({ authorization: `Bearer ${made.secret}` }) });
      await app.inject({ method: "GET", url: `/v1/owner/accounts/${userId}`, headers: onHost({ cookie: alice.cookies }) });
      await app.inject({ method: "GET", url: "/v1/owner/trips", headers: onHost({ cookie: alice.cookies }) });
      const rows = (await pool.query<{ action: string; target_ref: string; evidence: Record<string, string> }>(
        "SELECT action, target_ref, evidence FROM control_plane.audit_events WHERE actor_ref = $1 AND action LIKE 'owner.read.%' ORDER BY occurred_at", [`owner:${ownerId}`])).rows;
      assert.equal(rows.length - before, 3);
      assert.deepEqual(rows.map((r) => r.action), ["owner.read.accounts", "owner.read.account", "owner.read.trips"]);
      assert.equal(rows[1]!.target_ref, userId);
      assert.deepEqual(rows[0]!.evidence, { via: "key", keyRef: made.key.id });
      assert.deepEqual(rows[2]!.evidence, { via: "session" });
      assert.equal(JSON.stringify(rows).includes(made.secret), false);
    });
  });

  // ── migration constraints ───────────────────────────────────────────────────

  describe("migration 20261204100000", () => {
    test("the constraints hold: shapes of ids, seed and password hash, a unique username, and cascade on delete", async () => {
      const ok = `ownr_${randomBytes(16).toString("hex")}`;
      await pool.query("INSERT INTO control_plane.owner_accounts(id,username,password_hash) VALUES ($1,'carol','scrypt:a:b')", [ok]);
      const bad = (sql: string, params: unknown[], pattern: RegExp) => assert.rejects(pool.query(sql, params), pattern);
      await bad("INSERT INTO control_plane.owner_accounts(id,username,password_hash) VALUES ($1,'carol2','scrypt:a:b')", ["owner_x"], /owner_accounts_id_check/);
      await bad("INSERT INTO control_plane.owner_accounts(id,username,password_hash) VALUES ($1,'carol','scrypt:a:b')", [`ownr_${randomBytes(16).toString("hex")}`], /owner_accounts_username_key/);
      await bad("INSERT INTO control_plane.owner_accounts(id,username,password_hash) VALUES ($1,'Carol Two','scrypt:a:b')", [`ownr_${randomBytes(16).toString("hex")}`], /username_check/);
      await bad("INSERT INTO control_plane.owner_accounts(id,username,password_hash) VALUES ($1,'plain','hunter2')", [`ownr_${randomBytes(16).toString("hex")}`], /password_hash_check/);
      await bad("UPDATE control_plane.owner_accounts SET totp_secret = 'short' WHERE id = $1", [ok], /totp_secret_check/);
      await bad("UPDATE control_plane.owner_accounts SET totp_enrolled_at = now() WHERE id = $1", [ok], /enrolled_has_secret/);
      await pool.query("INSERT INTO control_plane.owner_api_keys(id,owner_id,name,scope,key_digest,key_prefix) VALUES ($1,$2,'k','read',$3,'kok_abcdef')", [`okey_${randomBytes(16).toString("hex")}`, ok, `sha256:${"a".repeat(64)}`]);
      await bad("INSERT INTO control_plane.owner_api_keys(id,owner_id,name,scope,key_digest,key_prefix) VALUES ($1,$2,'k','root',$3,'kok_abcdef')", [`okey_${randomBytes(16).toString("hex")}`, ok, `sha256:${"b".repeat(64)}`], /scope_check/);
      await pool.query("DELETE FROM control_plane.owner_accounts WHERE id = $1", [ok]);
      assert.equal((await pool.query("SELECT 1 FROM control_plane.owner_api_keys")).rowCount, 0, "keys go with their owner");
    });
  });
});

import { createHash } from "node:crypto";
function createHashHex(value: string): string { return createHash("sha256").update(value).digest("hex"); }
