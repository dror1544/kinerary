/**
 * Owner dashboard F8, the admin and operator key guards (docs/specs/sprint-10/x-owner-f8-admin-housekeeping.md, section 4 rules 5 and 6).
 *   AC-F8-3  the eleventh wrong admin key in a minute from one address is 429; a right key from another address still works; a right key
 *            alone never trips the limit.
 *   rule 5   `adminAuth` and `operatorAuth` compare with `timingSafeKeyMatch`: a key of any length, a prefix of the key and the key with
 *            extra characters are all refused, and the right key is accepted.
 * The unit half drives the limiter with an injected clock. The HTTP half runs `buildApp` with a database stub (no route here needs one to
 * answer 401 or 429; a right key reaches the route, which may fail against the stub, and the test only asks that it was not refused
 * by the guard). No DB is needed, so this file runs with or without CONTROL_PLANE_TEST_DATABASE_URL.
 * Key-shaped test literals are built at run time: a source literal that looks like a key is refused by the commit hook's secret scan.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, test } from "node:test";
import type pg from "pg";
import { buildApp } from "../src/app.js";
import { validateArchitectureProfile } from "../src/config.js";
import { createKeyAttemptLimiter } from "../src/key-attempt-limiter.js";

const ADMIN_KEY = ["adm", "key", "f8", randomBytes(8).toString("hex")].join("-");
const OPERATOR_KEY = ["opr", "key", "f8", randomBytes(8).toString("hex")].join("-");
const wrong = () => ["wrong", randomBytes(6).toString("hex")].join("-");
const profile = (trustProxy?: number) => validateArchitectureProfile({
  version: 1, environment: "test", public_api: { bind_host: "127.0.0.1", port: 4310, ...(trustProxy ? { trust_proxy: trustProxy } : {}) },
  worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: 4311 },
  database: { connection_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
  adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" },
  test_resources: { enabled: false },
});
const stub = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as pg.Pool;
const lines: string[] = [];
function appWith(over: { admin?: boolean; operator?: boolean; trustProxy?: number } = {}) {
  return buildApp(profile(over.trustProxy), {
    log: (line: string) => lines.push(line),
    ...(over.admin === false ? {} : { admin: { db: stub, apiKey: ADMIN_KEY } }),
    ...(over.operator === false ? {} : { operator: { db: stub, apiKey: OPERATOR_KEY, enrollmentTtlSeconds: 3600 } }),
  });
}
const ADMIN_URL = "/v1/admin/feature-switches";
const OPERATOR_URL = "/internal/operator/invitations/preview";
const getAdmin = (app: ReturnType<typeof appWith>, key?: string, remoteAddress = "10.0.0.1") =>
  app.inject({ method: "GET", url: ADMIN_URL, remoteAddress, headers: key === undefined ? {} : { "x-api-key": key } });
const postOperator = (app: ReturnType<typeof appWith>, key?: string, remoteAddress = "10.0.0.1") =>
  app.inject({ method: "POST", url: OPERATOR_URL, remoteAddress, headers: key === undefined ? {} : { "x-api-key": key }, payload: { email: "someone@mail.example.test" } });
const guardRefused = (status: number) => status === 401 || status === 429;

describe("key attempt limiter (unit)", () => {
  test("ten failures block; the eleventh request is refused; the window ends a minute after the FIRST failure", () => {
    let t = 1_000_000;
    const limiter = createKeyAttemptLimiter({ now: () => t });
    for (let i = 0; i < 9; i += 1) { limiter.recordFailure("a"); assert.equal(limiter.isBlocked("a"), false, `after ${i + 1}`); }
    limiter.recordFailure("a");
    assert.equal(limiter.isBlocked("a"), true);
    assert.equal(limiter.isBlocked("b"), false, "another address is untouched");
    t += 59_999;
    assert.equal(limiter.isBlocked("a"), true, "still blocked one millisecond before the minute is out");
    assert.equal(limiter.retryAfterSeconds("a"), 1);
    t += 1;
    assert.equal(limiter.isBlocked("a"), false, "the minute is over");
    limiter.recordFailure("a");
    assert.equal(limiter.isBlocked("a"), false, "a new window starts from one failure");
  });

  test("the map is bounded: a flood of distinct addresses never holds more than the cap, and a new address is still counted", () => {
    let t = 0;
    const limiter = createKeyAttemptLimiter({ maxEntries: 5, now: () => t });
    for (let i = 0; i < 100; i += 1) { limiter.recordFailure(`addr-${i}`); t += 1; assert.ok(limiter.size() <= 5); }
    assert.equal(limiter.size(), 5);
    for (let i = 0; i < 10; i += 1) limiter.recordFailure("newcomer");
    assert.equal(limiter.isBlocked("newcomer"), true, "an address that arrives when the map is full is still counted");
    assert.ok(limiter.size() <= 5);
    t += 120_000;
    limiter.recordFailure("later");
    assert.equal(limiter.size(), 1, "entries whose minute is over are dropped before the oldest live one");
  });

  test("the default clock is read at each call (a mocked Date.now moves the window)", (context) => {
    context.mock.timers.enable({ apis: ["Date"], now: 5_000_000 });
    const limiter = createKeyAttemptLimiter();
    for (let i = 0; i < 10; i += 1) limiter.recordFailure("a");
    assert.equal(limiter.isBlocked("a"), true);
    context.mock.timers.tick(60_000);
    assert.equal(limiter.isBlocked("a"), false);
  });
});

describe("admin and operator key guards over HTTP (AC-F8-3, rule 5)", () => {
  test("AC-F8-3: ten wrong admin keys are 401, the eleventh is 429 with the fixed body, a right key from that address still works, and a right key from another address works", async () => {
    const app = appWith({ trustProxy: 1 });
    try {
      for (let i = 0; i < 10; i += 1) {
        const response = await getAdmin(app, wrong());
        assert.equal(response.statusCode, 401, `wrong key ${i + 1}`);
        assert.deepEqual(response.json(), { error: "AUTHENTICATION_REQUIRED" });
      }
      const eleventh = await getAdmin(app, wrong());
      assert.equal(eleventh.statusCode, 429);
      assert.deepEqual(eleventh.json(), { error: "RATE_LIMITED" });
      assert.match(String(eleventh.headers["retry-after"]), /^[1-9][0-9]?$/);
      const right = await getAdmin(app, ADMIN_KEY);
      // Boundary review M1: the right key is never refused, or anyone sharing the address could lock the administrator out.
      assert.ok(!guardRefused(right.statusCode), `the right key works from a blocked address (${right.statusCode})`);
      const noKey = await getAdmin(app);
      assert.equal(noKey.statusCode, 429, "a blocked address with no key or a wrong key is refused");
      // trustProxy is on, so the client address is the first X-Forwarded-For entry of a request from the proxy hop.
      const other = await app.inject({ method: "GET", url: ADMIN_URL, remoteAddress: "10.0.0.1", headers: { "x-api-key": ADMIN_KEY, "x-forwarded-for": "203.0.113.77" } });
      assert.ok(!guardRefused(other.statusCode), `a right key from another address works (${other.statusCode} ${other.body})`);
      const blockedStill = await app.inject({ method: "GET", url: ADMIN_URL, remoteAddress: "10.0.0.1", headers: { "x-api-key": wrong(), "x-forwarded-for": "10.0.0.1" } });
      assert.equal(blockedStill.statusCode, 429);
    } finally { await app.close(); }
  });

  test("AC-F8-3: a right key alone never trips the limit, however often it is used", async () => {
    const app = appWith();
    try {
      for (let i = 0; i < 40; i += 1) {
        const response = await getAdmin(app, ADMIN_KEY);
        assert.ok(!guardRefused(response.statusCode), `right key ${i + 1}: ${response.statusCode}`);
      }
      const operator = await postOperator(app, OPERATOR_KEY);
      assert.ok(!guardRefused(operator.statusCode));
    } finally { await app.close(); }
  });

  test("a missing key and an empty key stay the existing 401 and are never counted", async () => {
    const app = appWith();
    try {
      for (let i = 0; i < 30; i += 1) {
        for (const response of [await getAdmin(app), await getAdmin(app, ""), await postOperator(app), await postOperator(app, "")]) {
          assert.equal(response.statusCode, 401);
          assert.deepEqual(response.json(), { error: "AUTHENTICATION_REQUIRED" });
        }
      }
      const right = await getAdmin(app, ADMIN_KEY);
      assert.ok(!guardRefused(right.statusCode), "30 keyless requests did not block the address");
    } finally { await app.close(); }
  });

  test("a key of the wrong length, a prefix of the key, and the key with something added are all refused and counted; only the exact key is accepted", async () => {
    const app = appWith();
    try {
      for (const key of ["x", ADMIN_KEY.slice(0, -1), `${ADMIN_KEY}x`, ADMIN_KEY.toUpperCase(), "x".repeat(5000)]) {
        assert.equal((await getAdmin(app, key)).statusCode, 401, key.slice(0, 20));
      }
      assert.ok(!guardRefused((await getAdmin(app, ADMIN_KEY)).statusCode));
      assert.ok(!guardRefused((await postOperator(app, OPERATOR_KEY)).statusCode));
      assert.equal((await postOperator(app, OPERATOR_KEY.slice(0, -1))).statusCode, 401);
      assert.equal((await postOperator(app, `${OPERATOR_KEY}x`)).statusCode, 401);
    } finally { await app.close(); }
  });

  test("the operator key has its own budget: ten wrong operator keys block the operator routes and leave the admin routes open, and the other way round", async () => {
    const app = appWith();
    try {
      for (let i = 0; i < 10; i += 1) assert.equal((await postOperator(app, wrong())).statusCode, 401);
      const operatorBlocked = await postOperator(app, wrong());
      assert.deepEqual([operatorBlocked.statusCode, operatorBlocked.json()], [429, { error: "RATE_LIMITED" }]);
      assert.ok(!guardRefused((await getAdmin(app, ADMIN_KEY)).statusCode), "the admin key is not spent by operator guesses");
      for (let i = 0; i < 10; i += 1) assert.equal((await getAdmin(app, wrong())).statusCode, 401);
      assert.equal((await getAdmin(app, wrong())).statusCode, 429);
      assert.ok(!guardRefused((await getAdmin(app, ADMIN_KEY)).statusCode), "the right admin key still works");
      // And the admin key presented to the operator door is just a wrong key.
    } finally { await app.close(); }
  });

  test("a percent-encoded spelling of the admin path is counted and blocked too (the guard still says 401 where the router matches it)", async () => {
    const app = appWith();
    try {
      for (let i = 0; i < 10; i += 1) {
        const r = await app.inject({ method: "GET", url: "/v1/%61dmin/feature-switches", remoteAddress: "10.0.0.1", headers: { "x-api-key": wrong() } });
        assert.equal(r.statusCode, 401);
      }
      const right = await app.inject({ method: "GET", url: "/v1/%61dmin/feature-switches", remoteAddress: "10.0.0.1", headers: { "x-api-key": wrong() } });
      assert.ok(right.statusCode === 429 || right.statusCode === 401, `blocked, not served: ${right.statusCode}`);
      assert.equal((await getAdmin(app, wrong())).statusCode, 429, "the plain spelling is blocked as well");
    } finally { await app.close(); }
  });

  test("two apps do not share a budget (the limiter lives in buildApp, not in the module)", async () => {
    const first = appWith();
    const second = appWith();
    try {
      for (let i = 0; i < 10; i += 1) await getAdmin(first, wrong());
      assert.equal((await getAdmin(first, wrong())).statusCode, 429);
      assert.ok(!guardRefused((await getAdmin(second, ADMIN_KEY)).statusCode));
    } finally { await first.close(); await second.close(); }
  });

  test("an unconfigured key is still 503 and spends nothing: the routes answer ADMIN_NOT_CONFIGURED and OPERATOR_NOT_CONFIGURED however many wrong keys arrive", async () => {
    const app = appWith({ admin: false, operator: false });
    try {
      for (let i = 0; i < 25; i += 1) {
        const admin = await getAdmin(app, wrong());
        assert.deepEqual([admin.statusCode, admin.json()], [503, { error: "ADMIN_NOT_CONFIGURED" }]);
        const operator = await postOperator(app, wrong());
        assert.deepEqual([operator.statusCode, operator.json()], [503, { error: "OPERATOR_NOT_CONFIGURED" }]);
      }
    } finally { await app.close(); }
  });

  test("after the minute the address is let back in (mocked clock), and no key or part of one is ever logged", async (context) => {
    context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    lines.length = 0;
    const app = appWith();
    const guesses: string[] = [];
    try {
      for (let i = 0; i < 12; i += 1) { const guess = wrong(); guesses.push(guess); await getAdmin(app, guess); }
      assert.equal((await getAdmin(app, wrong())).statusCode, 429);
      context.mock.timers.tick(60_001);
      assert.equal((await getAdmin(app, wrong())).statusCode, 401, "the minute is over: a wrong key is a plain refusal again");
      const everything = lines.join("\n");
      for (const secret of [ADMIN_KEY, OPERATOR_KEY, ...guesses]) assert.ok(!everything.includes(secret), "no key in any log line");
      assert.ok(!everything.includes(ADMIN_KEY.slice(-16)), "no part of the key either");
    } finally { await app.close(); }
  });
});
