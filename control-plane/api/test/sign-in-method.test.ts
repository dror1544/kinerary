/**
 * How a web session was signed in (docs/specs/sprint-10/x-trip-delete.md, "Who may press it"; AC-3).
 *
 * `web_sessions.sign_in_method` is written by EVERY `createWebSession` caller, and only 'password' and 'google' are a full session.
 * Each of the seven callers is driven through its real route here and the stored method is read back; a source scan is the backstop that
 * a new caller cannot be added without naming its method; and the rule is a pure function whose every non-full case, including NULL and a
 * value this release does not know, is on the table.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { LogMailer, type MailMessage } from "../src/mailer.js";
import { createOrVerifyPasswordIdentity } from "../src/password-identity.js";
import { sha256, type GoogleIdentity, type PortalDependencies } from "../src/portal.js";
import { portalMailIdle } from "../src/portal-email-auth.js";
import { sessionDigests } from "../src/portal-scope.js";
import { FULL_SIGN_IN_METHODS, isFullSignInMethod, readSignInMethod, SIGN_IN_METHODS } from "../src/sign-in-method.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { ORIGIN, profile, sessionWith, telegramMintedSession } from "./support/trip-delete-fixture.js";
import { freshDatabase, mkMember, mkTrip, mkUser } from "./support/whatsapp-fixture.js";
import { TEST_BOT_TOKEN } from "./support/mini-app-init-data.js";

const SKIP = !testDatabaseUrl();
const suffix = `${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
let counter = 0;
const addr = (label: string) => `${label}-${suffix}-${++counter}@mail.example.test`;
const PASSWORD = "correct horse battery";

describe("sign-in method: the rule", () => {
  test("the seven methods are the spec's seven, in the column's own list, and exactly two are full", () => {
    assert.deepEqual([...SIGN_IN_METHODS], ["password", "google", "email_link", "password_reset", "invite", "trip_password", "telegram"]);
    assert.deepEqual([...FULL_SIGN_IN_METHODS], ["password", "google"]);
    // The migration's CHECK lists the same seven: a method in one and not the other is refused at the first INSERT.
    const sql = readFileSync(fileURLToPath(new URL("../../db/migrations/20261225100000_trip_delete.sql", import.meta.url)), "utf8");
    const listed = /sign_in_method text CHECK \(sign_in_method IN\s*\(([^)]*)\)\)/.exec(sql)?.[1];
    assert.ok(listed, "the migration declares the column with a CHECK list");
    assert.deepEqual([...listed.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]), [...SIGN_IN_METHODS]);
  });

  test("password and google are full; every other method is not", () => {
    assert.equal(isFullSignInMethod("password"), true);
    assert.equal(isFullSignInMethod("google"), true);
    for (const method of ["email_link", "password_reset", "invite", "trip_password", "telegram"]) assert.equal(isFullSignInMethod(method), false, method);
  });

  test("AC-3, fail safe: NULL, undefined and anything this release does not know is NOT full", () => {
    for (const value of [null, undefined, "", " ", "Password", "PASSWORD", "password ", " google", "google\n", "passwords", "oauth", "sso", "admin", "full",
      0, 1, true, false, {}, [], ["password"], { toString: () => "password" }, Symbol("password")]) {
      assert.equal(isFullSignInMethod(value), false, String(typeof value === "symbol" ? "symbol" : JSON.stringify(value)));
      assert.equal(readSignInMethod(value), null);
    }
  });
});

describe("sign-in method: every createWebSession caller writes its method", () => {
    test("a source scan: every call of createWebSession in portal.ts names a method from the list, and there are exactly seven", () => {
      const source = readFileSync(fileURLToPath(new URL("../src/portal.ts", import.meta.url)), "utf8");
      const calls = [...source.matchAll(/createWebSession\(([^;]*?)\);/g)].map((m) => m[1]!);
      const callers = calls.filter((args) => !/^client: pg\.PoolClient/.test(args));
      assert.equal(callers.length, 7, `the seven sign-in doors: ${callers.join(" | ")}`);
      const named = callers.map((args) => /,\s*"([a-z_]+)"/.exec(args)?.[1]);
      assert.deepEqual(named.slice().sort(), [...SIGN_IN_METHODS].slice().sort(), "each door names a different method, from the closed list");
      // The method is a required parameter with no default, so a caller that forgets it does not compile.
      assert.match(source, /async function createWebSession\(client: pg\.PoolClient, userId: string, ttlSeconds: number, signInMethod: SignInMethod,/);
    });

    test("no other file creates a web session or writes the column", () => {
      for (const file of ["portal-email-auth.ts", "telegram-mini-app.ts", "secondary-organizers.ts", "member-removal.ts", "password-identity.ts"]) {
        const text = readFileSync(fileURLToPath(new URL(`../src/${file}`, import.meta.url)), "utf8");
        assert.ok(!/INSERT INTO control_plane\.web_sessions/.test(text), `${file} must not insert web sessions: go through createWebSession`);
      }
    });
});

describe("sign-in method: each door, through its real route", { skip: SKIP }, () => {
  let pool: pg.Pool;
  let app: ReturnType<typeof buildApp>;
  const mailer = new LogMailer({ log: () => {} });
  const google = { next: { subject: "g-unset", displayName: "G", emailVerified: false } as GoogleIdentity };

  before(async () => {
    pool = await freshDatabase();
    const portal: PortalDependencies = {
      db: pool,
      google: { clientId: "test-client.apps.googleusercontent.com", verify: async () => google.next },
      runtimeAccounts: { participantExists: async () => true, provisionParticipant: async () => {} },
      publicOrigin: ORIGIN, runtimeOrigin: "http://runtime.example.test", runtimeExchangeKey: "exchange-key",
      runtimeUpstreamHostSuffixes: ["internal"], telegramBotUsername: "kinerary_bot", sessionTtlSeconds: 3600,
      enrollmentTtlSeconds: 3600, approvalTtlSeconds: 3600, mailer, emailAuthLog: () => {},
      telegramMiniApp: { botToken: TEST_BOT_TOKEN, maxAgeSeconds: 300, enabled: () => true },
    };
    app = buildApp(profile, { portal });
  });
  after(async () => { await portalMailIdle(); await app.close(); await pool.end(); });

  const post = (url: string, payload: unknown, headers: Record<string, string> = {}) => app.inject({
    method: "POST", url, payload: JSON.stringify(payload), headers: { "content-type": "application/json", origin: ORIGIN, ...headers },
  });
  const cookiesOf = (response: { headers: Record<string, unknown> }) => {
    const set = ([] as string[]).concat((response.headers["set-cookie"] as string[] | string | undefined) ?? []);
    const pick = (name: string) => { const hit = set.find((c) => c.startsWith(`${name}=`)); return hit ? decodeURIComponent(hit.split(";")[0]!.slice(name.length + 1)) : undefined; };
    const session = pick("kit_session"), csrf = pick("kit_csrf");
    return session && csrf ? { cookie: `kit_session=${session}; kit_csrf=${csrf}`, csrf, session } : undefined;
  };
  /** The method stored for the session this cookie opens. */
  async function methodOf(rawSession: string): Promise<string | null> {
    const r = await pool.query<{ sign_in_method: string | null }>("SELECT sign_in_method FROM control_plane.web_sessions WHERE token_digest = ANY($1::text[])", [sessionDigests(rawSession)]);
    assert.equal(r.rowCount, 1, "exactly one session row for the cookie");
    return r.rows[0]!.sign_in_method;
  }
  const lastTo = (email: string): MailMessage | undefined => [...mailer.outbox].reverse().find((m) => m.to === email);
  const tokenIn = (message: MailMessage | undefined, prefix: "ev" | "pr") => {
    assert.ok(message, "a message was sent");
    const found = message.text.match(new RegExp(`#token=(${prefix}_[A-Za-z0-9_-]{43})`));
    assert.ok(found, `the ${prefix} link is in the message`);
    return found[1]!;
  };

  test("POST /v1/auth/email-password writes 'password'", async () => {
    const email = addr("pw");
    assert.ok((await createOrVerifyPasswordIdentity(pool, { email, password: PASSWORD })).ok);
    const r = await post("/v1/auth/email-password", { email, password: PASSWORD });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(await methodOf(cookiesOf(r)!.session), "password");
  });

  test("POST /v1/auth/verify-email (the emailed sign-up link) writes 'email_link'", async () => {
    const email = addr("ev");
    assert.equal((await post("/v1/auth/sign-up", { email })).statusCode, 202);
    await portalMailIdle();
    const r = await post("/v1/auth/verify-email", { token: tokenIn(lastTo(email), "ev"), password: PASSWORD, displayName: "Dana Organizer" });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(await methodOf(cookiesOf(r)!.session), "email_link");
  });

  test("POST /v1/auth/password/reset writes 'password_reset'", async () => {
    const email = addr("pr");
    assert.ok((await createOrVerifyPasswordIdentity(pool, { email, password: PASSWORD })).ok);
    assert.equal((await post("/v1/auth/password/forgot", { email })).statusCode, 202);
    await portalMailIdle();
    const r = await post("/v1/auth/password/reset", { token: tokenIn(lastTo(email), "pr"), password: "a brand new passphrase" });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(await methodOf(cookiesOf(r)!.session), "password_reset");
  });

  test("POST /v1/auth/google writes 'google'", async () => {
    const issued = await app.inject({ method: "GET", url: "/v1/auth/google/nonce" });
    google.next = { subject: `g-${suffix}-1`, displayName: "Gina", email: addr("g"), emailVerified: true, hd: "mail.example.test", nonce: issued.json().nonce };
    const nonceCookie = ([] as string[]).concat(issued.headers["set-cookie"] as string[]).find((c) => c.startsWith("kit_gnonce="))!.split(";")[0]!;
    const r = await post("/v1/auth/google", { credential: "stub-credential" }, { cookie: nonceCookie });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(await methodOf(cookiesOf(r)!.session), "google");
  });

  test("POST /v1/auth/telegram-mini-app writes 'telegram', and that session is scoped as well", async () => {
    const userId = await mkUser(pool, "Tess"); const tripId = await mkTrip(pool); await mkMember(pool, tripId, userId, "owner");
    const session = await telegramMintedSession(pool, app, userId, tripId);
    const raw = /kit_session=([^;]+)/.exec(session.cookie)![1]!;
    assert.equal(await methodOf(raw), "telegram");
    const row = await pool.query("SELECT telegram_link_id FROM control_plane.web_sessions WHERE token_digest = ANY($1::text[])", [sessionDigests(raw)]);
    assert.ok(row.rows[0].telegram_link_id, "and it carries its link, which is what scopes it");
  });

  test("redeeming a site invite writes 'invite'; signing in with that trip's password writes 'trip_password'", async () => {
    const tripId = await mkTrip(pool); const ownerId = await mkUser(pool, "Owner"); await mkMember(pool, tripId, ownerId, "owner");
    const owner = await sessionWith(pool, ownerId, "password");
    const made = await app.inject({ method: "POST", url: `/v1/trips/${tripId}/site-invites`, headers: { cookie: owner.cookie, "x-csrf-token": owner.csrf, origin: ORIGIN }, payload: { displayName: "Eli", runtimeUsername: "eli" } });
    assert.equal(made.statusCode, 201, made.body);
    const token = new URL(made.json().joinUrl).hash.slice("#token=".length);
    const redeemed = await post("/v1/site-invites/redeem", { token, method: "password", password: "eli-trip-secret" });
    assert.equal(redeemed.statusCode, 200, redeemed.body);
    assert.equal(await methodOf(cookiesOf(redeemed)!.session), "invite");
    const signedIn = await post("/v1/auth/password", { tripId, runtimeUsername: "eli", password: "eli-trip-secret" });
    assert.equal(signedIn.statusCode, 200, signedIn.body);
    assert.equal(await methodOf(cookiesOf(signedIn)!.session), "trip_password");
  });

  test("a session row made before the column existed reads as NOT full: NULL stays NULL, and nothing back-fills it", async () => {
    const userId = await mkUser(pool, "Old Session");
    const old = await sessionWith(pool, userId, null);
    const raw = /kit_session=([^;]+)/.exec(old.cookie)![1]!;
    assert.equal(await methodOf(raw), null);
    assert.equal(isFullSignInMethod(await methodOf(raw)), false);
    // It still works as a session for everything that is not a full-session route.
    assert.equal((await app.inject({ method: "GET", url: "/v1/me", headers: { cookie: old.cookie } })).statusCode, 200);
  });

  test("the database refuses a method outside the list: a typo in a caller is an error, not a session of unknown method", async () => {
    const userId = await mkUser(pool, "Typo");
    for (const method of ["Password", "passwd", "full", ""]) {
      await assert.rejects(
        pool.query("INSERT INTO control_plane.web_sessions(id,user_id,token_digest,csrf_digest,expires_at,sign_in_method) VALUES ($1,$2,$3,$4,now() + interval '1 hour',$5)",
          [`wsess_${randomBytes(8).toString("hex")}`, userId, sha256(`t-${method}-${suffix}`), sha256("c"), method]),
        /sign_in_method/, method);
    }
  });
});
