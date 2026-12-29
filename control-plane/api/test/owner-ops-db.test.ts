/**
 * Owner dashboard F7, operations over the owner API (docs/specs/sprint-10/x-owner-f7-operations.md, sections 3 to 5 and 8).
 *   AC-27    retry, suspend, resume and switch: the owner route and the admin route, given the same trip state, answer the same code and status,
 *            and one owner audit row is written per action. (Twin trips, one per door: calling both on one trip changes the state under the second.)
 *   AC-28    a read key reads all five GET routes and is refused on all five POST routes; nothing changes when refused.
 *   AC-29    no owner request changes a switch for more than one trip: a body naming a scope, a trip or "all" is refused (400), and a trip in use
 *            without `live: true` is refused.
 *   AC-F7-1  with the switch unset every route answers as an unknown owner path, for every caller.
 *   AC-F7-2  a sign-up decided from the page ends in the same rows as one decided from Telegram, and a second decision from either door is refused.
 * Also: the auth matrix of all nine routes, what `pending` carries, the embedded shapes, the retry advice pinned to the real retry, a database
 * failure (fixed 500, code-only log), no free text in an audit row.
 * Test credentials are built at run time: a source literal that looks like a key is refused by the commit hook's secret scan.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { getFunnelSummary, listRedactedFailures, listReleasesForAdmin } from "../src/admin-dashboard.js";
import { retryTripViaAdmin } from "../src/admin-mutations.js";
import { buildApp } from "../src/app.js";
import { validateArchitectureProfile } from "../src/config.js";
import { listFeatureSwitches } from "../src/feature-switches.js";
import { digestTelegramId, type VerifiedTelegramIdentity } from "../src/identity.js";
import { applyMigrations } from "../src/migrations.js";
import { createOwnerAccount } from "../src/owner-auth.js";
import { RETRY_ADVICE_STATES } from "../src/owner-ops.js";
import type { OwnerDependencies } from "../src/owner-routes.js";
import { totpCode } from "../src/owner-totp.js";
import { decideSignupRequest, processApprovalCallback, startSignup, type NotificationAdapter, type SignupConfig } from "../src/signup.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

process.env.CONTROL_PLANE_ALLOW_UNSEALED_RELEASE = "1";
const skip = !testDatabaseUrl();
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const HOST = "owner.example.test";
const ORIGIN = `https://${HOST}`;
const PASSWORD = "correct horse battery staple";
const suffix = randomBytes(4).toString("hex");
const ADMIN_KEY = ["adm", "key", "f7ops", randomBytes(6).toString("hex")].join("-");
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
const logLines: string[] = [];
const bodies: string[] = [];
const kicks: Array<string | null> = [];
const apps: Array<ReturnType<typeof buildApp>> = [];
const SWITCH = listFeatureSwitches()[0]!.name;
const SWITCH_2 = listFeatureSwitches()[1]!.name;

interface Over { ops?: OwnerDependencies["ops"] | null; planner?: boolean; revision?: string; kick?: (id: string | null) => void }
function appWith(over: Over = {}) {
  const ops: OwnerDependencies["ops"] | undefined = over.ops === null ? undefined : (over.ops ?? {
    ...(over.planner === false ? {} : { planner: { approvalTtlSeconds: 3600 } }),
    kick: over.kick ?? ((id) => { kicks.push(id); }),
    ...(over.revision !== undefined ? { revision: over.revision } : {}),
  });
  const owner: OwnerDependencies = {
    db: pool, origin: ORIGIN, host: HOST, secureCookies: true, sessionTtlSeconds: 3600, log: (line) => logLines.push(line), now: () => clock,
    ...(ops ? { ops } : {}),
  };
  const app = buildApp(profile, {
    owner, log: (line: string) => logLines.push(line),
    admin: { db: pool, apiKey: ADMIN_KEY },
    planner: { db: pool, config: { approvalTtlSeconds: 3600 } },
    ...(over.revision !== undefined ? { revision: over.revision } : {}),
    featurePush: { kick: (id) => { kicks.push(id); } },
  });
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
  bodies.push(response.body);
  return response;
}
const admin = (app: App, method: "GET" | "POST", url: string, payload?: unknown) =>
  app.inject({ method, url, headers: { "x-api-key": ADMIN_KEY, ...(payload !== undefined ? json : {}) }, ...(payload !== undefined ? { payload: payload as object } : {}) });

const id = (prefix: string) => `${prefix}_${suffix}${randomBytes(6).toString("hex")}`;
const hex = (n: number) => randomBytes(n).toString("hex");
async function trip(state: string, slug?: string): Promise<string> {
  const tripId = id("trip");
  await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state) VALUES ($1, $2, $3)", [tripId, slug ?? `f7-${tripId.replace(/_/g, "-").toLowerCase()}`, state]);
  return tripId;
}
/** A trip in `intake_confirmed` with a confirmed intake and an available release: `retryProvision` can succeed on it (admin-mutations.test.ts's fixture). */
async function retryable(state = "intake_confirmed", slug?: string): Promise<string> {
  const tripId = await trip(state, slug);
  const userId = id("user");
  await pool.query("INSERT INTO control_plane.users(id, status, display_name) VALUES ($1, 'active', 'Owner')", [userId]);
  await pool.query("INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1, $2, $3, 'owner', 'active')", [id("memb"), tripId, userId]);
  await pool.query(
    "INSERT INTO control_plane.intake_versions(id, trip_id, version, artifact_ref, digest, confirmed_at, schema_version) VALUES ($1, $2, 1, 'intake:sessions:sess_test:v1', $3, now(), 1)",
    [id("intk"), tripId, `sha256:${hex(32)}`],
  );
  return tripId;
}
async function release(status = "available"): Promise<string> {
  const releaseId = id("rls");
  await pool.query(
    `INSERT INTO control_plane.releases(id, source_revision, artifact_digest, application_schema, data_schema_min, data_schema_max, status, promoted_to_available_at, promoted_by)
     VALUES ($1, $2, $3, 1, 1, 1, $4, ${status === "available" ? "now()" : "NULL"}, ${status === "available" ? "'test:fixture'" : "NULL"})`,
    [releaseId, hex(20), `sha256:${hex(32)}`, status],
  );
  return releaseId;
}
const opsAudit = async (target: string) =>
  (await pool.query<{ action: string; actor_ref: string; evidence: J }>("SELECT action, actor_ref, evidence FROM control_plane.audit_events WHERE action LIKE 'owner.ops.%' AND target_ref = $1 ORDER BY occurred_at, id", [target])).rows;
const switchRows = async () => (await pool.query("SELECT switch, scope, trip_id, enabled FROM control_plane.feature_switch_settings ORDER BY switch, scope, trip_id")).rows;
const historyCount = async () => Number((await pool.query("SELECT count(*) AS n FROM control_plane.feature_switch_history")).rows[0]!.n);

// A sign-up, made the way a real one is (startSignup), so the request, the user and the outbox row are what production has.
const ACTION_SECRET = "f7ops-action-secret";
const SUPER_ADMIN_ID = "100000777";
const signupConfig: SignupConfig = {
  superAdminSubjectDigest: digestTelegramId(SUPER_ADMIN_ID), actionSecret: ACTION_SECRET, actionTtlSeconds: 3600, messagingAdapter: "fake", signupRateLimitCooldownSeconds: 0,
};
interface Sent { requestId: string; displayName: string; tripNameRequest: string; approveToken: string; rejectToken: string }
const sentApprovals: Sent[] = [];
const notifier = {
  async sendApprovalRequest(p: Sent) { sentApprovals.push(p); },
  async sendMessage() {},
} as unknown as NotificationAdapter;
let telegramSeq = 1;
async function signup(displayName: string): Promise<{ requestId: string; telegramId: string; approveToken: string; rejectToken: string }> {
  const telegramId = String(900_000_000 + telegramSeq++ * 7 + Math.floor(Math.random() * 5));
  const identity: VerifiedTelegramIdentity = { provider: "telegram", providerSubjectDigest: digestTelegramId(telegramId), providerSubjectId: telegramId, displayName };
  const result = await startSignup(pool, identity, "Hidden trip name request", signupConfig, notifier);
  assert.equal(result.status, "awaiting_approval");
  const sent = sentApprovals[sentApprovals.length - 1]!;
  assert.equal(sent.requestId, result.requestId);
  return { requestId: result.requestId!, telegramId, approveToken: sent.approveToken, rejectToken: sent.rejectToken };
}
const telegramTap = (token: string) => processApprovalCallback(pool, token, signupConfig.superAdminSubjectDigest, signupConfig);
const requestRow = async (requestId: string) => (await pool.query("SELECT state, trip_id, decided_at FROM control_plane.signup_approval_requests WHERE id = $1", [requestId])).rows[0];

const GETS = ["/v1/owner/ops/signups", "/v1/owner/ops/failures", "/v1/owner/ops/releases", "/v1/owner/ops/trips/trip_doesnotexist0001"] as const;
const UNKNOWN_TRIP = "trip_doesnotexist0001";
const POSTS: Array<[string, unknown]> = [
  ["/v1/owner/ops/signups/sreq_doesnotexist0001/decide", { decision: "approve" }],
  [`/v1/owner/ops/trips/${UNKNOWN_TRIP}/retry`, {}],
  [`/v1/owner/ops/trips/${UNKNOWN_TRIP}/suspend`, { reason: "testing" }],
  [`/v1/owner/ops/trips/${UNKNOWN_TRIP}/resume`, {}],
  [`/v1/owner/ops/trips/${UNKNOWN_TRIP}/switches`, { switch: SWITCH, on: true }],
];

describe("owner dashboard F7: operations", { skip: skip ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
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
    await pool.query("DELETE FROM control_plane.owner_accounts");
    await pool.query("DELETE FROM control_plane.feature_switch_settings");
    logLines.length = 0; bodies.length = 0; kicks.length = 0; sentApprovals.length = 0;
    clock = Date.now();
  });

  test("the auth matrix, all nine routes: no credential, a wrong key, an organizer's session, the agent key and the ADMIN key are 401; another host and no owner vhost are the 404 of an unknown path; a read key reads and is refused on actions; an act key and a session (with CSRF and our origin) act", async () => {
    const app = appWith();
    const s = await freshOwner(app, "dror");
    const readKey = await ownerKey(app, s, "read");
    const actKey = await ownerKey(app, s, "act");
    const wrongKey = `kok_${randomBytes(24).toString("hex")}`;
    const all: Array<["GET" | "POST", string, unknown]> = [...GETS.map((u) => ["GET", u, undefined] as ["GET", string, undefined]), ...POSTS.map(([u, p]) => ["POST", u, p] as ["POST", string, unknown])];
    for (const [method, url, payload] of all) {
      const unknown = (await send(app, method, "/v1/owner/no-such-route", { host: "organizer.example.test", ...json }, payload)).body;
      const elsewhere = await send(app, method, url, { host: "organizer.example.test", ...json }, payload);
      assert.equal(elsewhere.statusCode, 404, url);
      assert.equal(elsewhere.body.replace(url, "/v1/owner/no-such-route"), unknown, `${url}: another host is told what an unknown path is told`);
      assert.equal((await send(app, method, url, { host: HOST, cookie: s.cookies, "x-csrf-token": s.csrf, origin: ORIGIN, ...json }, payload)).statusCode, 404, `${url}: no owner vhost header`);
      for (const [who, headers] of [
        ["no credential", onHost(json)], ["a wrong owner key", onHost({ authorization: `Bearer ${wrongKey}`, ...json })],
        ["an organizer's session", onHost({ cookie: "kit_session=an-organizer-session", ...json })], ["the agent key", onHost({ "x-api-key": "the-agent-key", ...json })],
        ["the ADMIN key", onHost({ "x-api-key": ADMIN_KEY, ...json })], ["the ADMIN key as a bearer", onHost({ authorization: `Bearer ${ADMIN_KEY}`, ...json })],
      ] as const) {
        const response = await send(app, method, url, headers, payload);
        assert.equal(response.statusCode, 401, `${url}: ${who}`);
        assert.deepEqual(response.json(), { error: "AUTHENTICATION_REQUIRED" });
      }
      if (method === "GET") {
        for (const [who, headers] of [["a read key", onHost({ authorization: `Bearer ${readKey}` })], ["an act key", onHost({ authorization: `Bearer ${actKey}` })], ["a session", onHost({ cookie: s.cookies })]] as const) {
          const response = await send(app, "GET", url, headers);
          assert.ok(response.statusCode === 200 || response.statusCode === 404, `${who} ${url}: ${response.statusCode} ${response.body}`);
          assert.equal(response.headers["cache-control"], "no-store");
        }
      } else {
        const refused = await send(app, "POST", url, onHost({ authorization: `Bearer ${readKey}`, ...json }), payload);
        assert.equal(refused.statusCode, 403, `${url}: a read key`);
        assert.deepEqual(refused.json(), { error: "INSUFFICIENT_SCOPE" });
        assert.equal((await send(app, "POST", url, onHost({ cookie: s.cookies, ...json }), payload)).statusCode, 403, `${url}: a session with no CSRF header`);
        assert.equal((await send(app, "POST", url, onHost({ cookie: s.cookies, "x-csrf-token": s.csrf, origin: "https://elsewhere.example.test", ...json }), payload)).statusCode, 403, `${url}: a foreign origin`);
        assert.equal((await send(app, "POST", url, onHost({ cookie: s.cookies, "x-csrf-token": s.csrf, origin: "null", ...json }), payload)).statusCode, 403, `${url}: origin null`);
        for (const [who, headers] of [["an act key", onHost({ authorization: `Bearer ${actKey}`, ...json })], ["a session", asSession(s)]] as const) {
          const response = await send(app, "POST", url, headers, payload);
          assert.ok(![401, 403].includes(response.statusCode), `${url}: ${who} is let through (${response.statusCode} ${response.body})`);
        }
      }
    }
    assert.ok(!bodies.some((b) => b.includes(ADMIN_KEY)), "the admin key is not echoed");
  });

  test("AC-F7-1: with the switch unset, every route answers as an unknown owner path does, for every caller", async () => {
    const off = appWith({ ops: null });
    const s = await freshOwner(off, "dror");
    const readKey = await ownerKey(off, s, "read");
    const actKey = await ownerKey(off, s, "act");
    const callers: Array<[string, Record<string, string>]> = [
      ["no credential", onHost(json)], ["a session", asSession(s)], ["a read key", onHost({ authorization: `Bearer ${readKey}`, ...json })],
      ["an act key", onHost({ authorization: `Bearer ${actKey}`, ...json })], ["the ADMIN key", onHost({ "x-api-key": ADMIN_KEY, ...json })],
      ["another host", { host: "organizer.example.test", ...json }], ["no vhost header", { host: HOST, cookie: s.cookies, ...json }],
    ];
    const routes: Array<["GET" | "POST", string, unknown]> = [...GETS.map((u) => ["GET", u, undefined] as ["GET", string, undefined]), ...POSTS.map(([u, p]) => ["POST", u, p] as ["POST", string, unknown])];
    routes.push(["GET", "/v1/owner/ops/failures?since=2027-01-01T00:00:00Z", undefined], ["GET", "/v1/owner/ops", undefined]);
    for (const [method, url, payload] of routes) {
      for (const [who, headers] of callers) {
        const unknown = await send(off, method, "/v1/owner/no-such-route", headers, payload);
        const asked = await send(off, method, url, headers, payload);
        assert.equal(asked.statusCode, unknown.statusCode, `${method} ${url} as ${who}`);
        assert.equal(asked.statusCode, 404);
        assert.equal(asked.body.replace(url, "/v1/owner/no-such-route"), unknown.body, `${method} ${url} as ${who}: same body`);
      }
    }
    // Nothing was written by any of the refused-as-unknown calls.
    const written = (ownerId: string) => pool.query("SELECT count(*) AS n FROM control_plane.audit_events WHERE (action LIKE 'owner.ops.%' OR action = 'owner.read.ops') AND actor_ref = $1", [`owner:${ownerId}`]).then((r) => r.rows[0]!.n);
    assert.equal(await written(s.ownerId), "0");
    // Switched on, the very same request is something else (so the comparison above is of a route that exists).
    const on = appWith();
    const s2 = await freshOwner(on, "dror2");
    assert.equal((await send(on, "GET", "/v1/owner/ops/releases", asSession(s2))).statusCode, 200);
    assert.equal(await written(s2.ownerId), "1");
  });

  // ── AC-27 ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  describe("AC-27: the owner door and the admin door answer alike", () => {
    async function pair(label: string, make: () => Promise<string>, run: { admin: (t: string) => Promise<{ statusCode: number; body: string }>; owner: (t: string) => Promise<{ statusCode: number; body: string }> }, action: string) {
      const [forAdmin, forOwner] = [await make(), await make()];
      const a = await run.admin(forAdmin);
      const o = await run.owner(forOwner);
      assert.equal(o.statusCode, a.statusCode, `${label}: status (admin ${a.body} / owner ${o.body})`);
      const [aj, oj] = [JSON.parse(a.body), JSON.parse(o.body)];
      if (a.statusCode >= 400) {
        assert.equal(oj.error, aj.error, `${label}: code`);
        // A refusal carries a message only where the admin route does.
        assert.equal("message" in oj, "message" in aj, `${label}: message presence`);
      } else {
        assert.deepEqual(Object.keys(oj).sort(), Object.keys(aj).sort(), `${label}: success body fields`);
      }
      return { status: a.statusCode, code: aj.error as string | undefined, forAdmin, forOwner, owner: oj as J, adminBody: aj as J, action };
    }
    const outcomeOf = (r: { status: number; code?: string | undefined }) => (r.status < 400 ? "ok" : r.code);
    // An id that named no trip is audited as `not_found`, never as itself.
    const auditKey = (r: { status: number; code?: string | undefined; forOwner: string }) => (r.code === "TRIP_NOT_FOUND" ? "not_found" : r.forOwner);

    test("retry: unknown trip, malformed id, a state that cannot be retried, a retired trip, and a trip it can be", async () => {
      await release();
      const app = appWith();
      const s = await freshOwner(app, "dror");
      const act = (u: string) => send(app, "POST", u, asSession(s), {});
      const cases: Array<[string, () => Promise<string>, number]> = [
        ["unknown trip", async () => `trip_${hex(10)}`, 404],
        ["malformed id", async () => "not-a-trip-id", 404],
        ["a draft trip", () => trip("draft"), 409],
        ["a sealed trip", () => trip("sealed"), 409],
        ["a retired trip", () => retryable("ready_private", `retired-f7-${hex(5)}`), 409],
        ["a retryable trip", () => retryable(), 201],
      ];
      for (const [label, make, expected] of cases) {
        const r = await pair(label, make, {
          admin: (t) => admin(app, "POST", `/v1/admin/trips/${t}/retry`, {}),
          owner: (t) => act(`/v1/owner/ops/trips/${t}/retry`),
        }, "retry");
        assert.equal(r.status, expected, label);
        if (expected === 201) {
          const own = await opsAudit(r.forOwner);
          assert.equal(own.length, 1, "one owner audit row");
          assert.equal(own[0]!.action, "owner.ops.retry");
          assert.equal(own[0]!.actor_ref, `owner:${s.ownerId}`);
          assert.equal(own[0]!.evidence.outcome, "ok");
          assert.equal(own[0]!.evidence.via, "session");
          assert.equal((await opsAudit(r.forAdmin)).length, 0, "the admin door writes no owner row");
          assert.deepEqual(Object.keys(r.owner).sort(), ["jobId", "planDigest", "planId", "releaseId", "supersededPlanId"]);
          assert.equal((await pool.query("SELECT count(*) AS n FROM control_plane.jobs WHERE trip_id = $1 AND state = 'queued'", [r.forOwner])).rows[0]!.n, "1", "the same effect: the plan is approved and its job queued");
        } else if (!r.forOwner.startsWith("trip_") || r.forOwner.length < 40) {
          // A trip id that is not one never reaches the database; the call is still an attempt at the wrapped function and is audited as such.
          const own = await opsAudit(auditKey(r));
          assert.ok(own.some((row) => row.evidence.outcome === outcomeOf(r)), `${label}: audited with its outcome`);
        }
        if (expected !== 201) assert.equal((await opsAudit(auditKey(r))).at(-1)?.evidence.outcome, outcomeOf(r), `${label}: the audit row carries the outcome code`);
      }
    });

    test("suspend and resume: unknown trip, a missing or invalid reason, a trip that is and is not suspended", async () => {
      const app = appWith();
      const s = await freshOwner(app, "dror");
      const act = (u: string, p: unknown) => send(app, "POST", u, asSession(s), p);
      const reason = `pausing for the F7 test ${hex(3)}`;
      for (const [label, make, payload, expected] of [
        ["unknown trip", async () => `trip_${hex(10)}`, { reason }, 404],
        ["no reason", () => trip("ready_private"), {}, 400],
        ["a reason of only spaces", () => trip("ready_private"), { reason: "   " }, 400],
        ["a reason with a control character", () => trip("ready_private"), { reason: "bad\u0085reason" }, 400],
        ["a reason that is too long", () => trip("ready_private"), { reason: "x".repeat(501) }, 400],
        ["a trip that can be suspended", () => trip("ready_private"), { reason }, 200],
      ] as Array<[string, () => Promise<string>, J, number]>) {
        const r = await pair(`suspend: ${label}`, make, {
          admin: (t) => admin(app, "POST", `/v1/admin/trips/${t}/suspend`, payload),
          owner: (t) => act(`/v1/owner/ops/trips/${t}/suspend`, payload),
        }, "suspend");
        assert.equal(r.status, expected, label);
        const own = r.code === "TRIP_NOT_FOUND" ? (await opsAudit("not_found")).slice(-1) : await opsAudit(r.forOwner);
        if (expected === 400) assert.equal(own.length, 0, `${label}: a reason refused before the wrapped function writes no owner row`);
        else {
          assert.equal(own.length, 1, `${label}: one owner audit row`);
          assert.equal(own[0]!.evidence.outcome, outcomeOf(r));
        }
        if (expected === 200) assert.ok(!JSON.stringify(own).includes(reason), "the reason's text is not in the owner audit row");
      }
      // Already suspended / not suspended.
      for (const [label, suspendFirst, route, expected] of [
        ["suspend a suspended trip", true, "suspend", 409], ["resume a trip that is not suspended", false, "resume", 409], ["resume a suspended trip", true, "resume", 200],
      ] as Array<[string, boolean, "suspend" | "resume", number]>) {
        const r = await pair(label, async () => { const t = await trip("ready_private"); if (suspendFirst) await admin(app, "POST", `/v1/admin/trips/${t}/suspend`, { reason: "first" }); return t; }, {
          admin: (t) => admin(app, "POST", `/v1/admin/trips/${t}/${route}`, route === "suspend" ? { reason } : {}),
          owner: (t) => act(`/v1/owner/ops/trips/${t}/${route}`, route === "suspend" ? { reason } : {}),
        }, route);
        assert.equal(r.status, expected, label);
        assert.equal((await opsAudit(auditKey(r))).at(-1)?.evidence.outcome, outcomeOf(r), `${label}: the outcome code is audited`);
        if (route === "resume" && expected === 200) assert.equal(typeof r.owner.reapprovalNeeded, "boolean");
      }
      assert.equal((await pool.query("SELECT count(*) AS n FROM control_plane.audit_events WHERE action = 'owner.ops.suspend' AND actor_ref = $1", [`owner:${s.ownerId}`])).rows[0]!.n !== "0", true);
    });

    test("switch: unknown switch, unknown trip, a bad value, a trip in use with and without live, a draft trip", async () => {
      const app = appWith();
      const s = await freshOwner(app, "dror");
      const act = (u: string, p: unknown) => send(app, "POST", u, asSession(s), p);
      const toAdmin = (t: string, p: J) => admin(app, "POST", "/v1/admin/feature-switches", { switch: p.switch, enabled: p.on, scope: "trip", trip: t, ...(p.live !== undefined ? { live: p.live } : {}), by: "operator:test" });
      for (const [label, make, body, expected] of [
        ["an unregistered switch", () => trip("draft"), { switch: "not_a_registered_switch", on: true }, 422],
        ["a non-boolean value", () => trip("draft"), { switch: SWITCH, on: "yes" }, 400],
        ["no value", () => trip("draft"), { switch: SWITCH }, 400],
        ["a draft trip", () => trip("draft"), { switch: SWITCH, on: true }, 200],
        ["a trip in use, no live", () => trip("ready_private"), { switch: SWITCH, on: true }, 409],
        ["a trip in use, live: false", () => trip("active"), { switch: SWITCH, on: true, live: false }, 409],
        ["a trip in use, live: true", () => trip("ready_private"), { switch: SWITCH, on: true, live: true }, 200],
        ["a trip in a state nobody listed, no live", () => trip("sealed"), { switch: SWITCH, on: false }, 409],
      ] as Array<[string, () => Promise<string>, J, number]>) {
        const r = await pair(label, make, { admin: (t) => toAdmin(t, body), owner: (t) => act(`/v1/owner/ops/trips/${t}/switches`, body) }, "switch");
        assert.equal(r.status, expected, `${label}: ${JSON.stringify(r)}`);
        const own = await opsAudit(r.forOwner);
        assert.equal(own.length, 1, `${label}: one owner audit row`);
        assert.equal(own[0]!.action, "owner.ops.switch");
        assert.equal(own[0]!.evidence.outcome, outcomeOf(r));
        if (expected === 200) {
          assert.deepEqual(Object.keys(r.owner).sort(), ["effectiveFrom", "enabled", "previous", "scope", "switch", "tripId"]);
          assert.equal(r.owner.scope, "trip"); assert.equal(r.owner.tripId, r.forOwner);
        }
      }
      assert.ok(!(JSON.stringify(await pool.query("SELECT changed_by FROM control_plane.feature_switch_history")).includes(s.ownerId)), "who changed it is stored as a digest, never the owner's id");
      // An unknown trip: the admin door names it in the body, the owner door in the URL; both 404.
      const missing = `trip_${hex(10)}`;
      const a = await toAdmin(missing, { switch: SWITCH, on: true }); const o = await act(`/v1/owner/ops/trips/${missing}/switches`, { switch: SWITCH, on: true });
      assert.deepEqual([o.statusCode, o.json().error], [a.statusCode, a.json().error]); assert.equal(o.statusCode, 404);
    });

    test("the retry advice (`can.retry`) is the real retry's state list: for every lifecycle state, advised exactly when the wrapped function does not refuse the state", async () => {
      await release();
      const states = (await pool.query<{ def: string }>(
        "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'control_plane.trips'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%lifecycle_state%'",
      )).rows[0]!.def.match(/'([a-z_]+)'/g)!.map((q) => q.slice(1, -1));
      assert.ok(states.length >= 12 && states.includes("ready_private"));
      for (const state of states) {
        const t = await retryable(state);
        const result = await retryTripViaAdmin(pool, t, 3600, undefined);
        const refusedForState = !result.ok && result.reason === "NOT_RETRYABLE_STATE";
        assert.equal(RETRY_ADVICE_STATES.includes(state), !refusedForState, `${state}: advice and the wrapped function agree`);
      }
    });
  });

  // ── AC-28 ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  test("AC-28: a read key reads all five GET routes (four GET routes here plus the trip) and is refused on all five POST routes, and nothing changes", async () => {
    const app = appWith();
    const s = await freshOwner(app, "dror");
    const readKey = await ownerKey(app, s, "read");
    const readOnly = onHost({ authorization: `Bearer ${readKey}`, ...json });
    const t = await retryable("ready_private"); const pending = await signup("Reader Test");
    for (const url of ["/v1/owner/ops/signups", "/v1/owner/ops/failures", "/v1/owner/ops/releases", `/v1/owner/ops/trips/${t}`]) {
      assert.equal((await send(app, "GET", url, readOnly)).statusCode, 200, url);
    }
    const before = { switches: await switchRows(), history: await historyCount(), trip: (await pool.query("SELECT suspended_at FROM control_plane.trips WHERE id = $1", [t])).rows, req: await requestRow(pending.requestId), jobs: (await pool.query("SELECT count(*) AS n FROM control_plane.jobs")).rows };
    for (const [url, payload] of [
      [`/v1/owner/ops/signups/${pending.requestId}/decide`, { decision: "approve" }], [`/v1/owner/ops/trips/${t}/retry`, {}],
      [`/v1/owner/ops/trips/${t}/suspend`, { reason: "a read key must not" }], [`/v1/owner/ops/trips/${t}/resume`, {}],
      [`/v1/owner/ops/trips/${t}/switches`, { switch: SWITCH, on: true, live: true }],
    ] as Array<[string, J]>) {
      const r = await send(app, "POST", url, readOnly, payload);
      assert.equal(r.statusCode, 403, url);
      assert.deepEqual(r.json(), { error: "INSUFFICIENT_SCOPE" });
    }
    assert.deepEqual({ switches: await switchRows(), history: await historyCount(), trip: (await pool.query("SELECT suspended_at FROM control_plane.trips WHERE id = $1", [t])).rows, req: await requestRow(pending.requestId), jobs: (await pool.query("SELECT count(*) AS n FROM control_plane.jobs")).rows }, before, "nothing changed");
    assert.equal((await opsAudit(t)).length, 0, "no owner.ops row for a caller the guard refused");
    assert.equal((await opsAudit(pending.requestId)).length, 0);
    assert.equal(Number((await pool.query("SELECT count(*) AS n FROM control_plane.audit_events WHERE action = 'owner.key_denied' AND target_ref LIKE 'okey_%'")).rows[0]!.n) >= 0, true);
  });

  // ── AC-29 ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  describe("AC-29: the switch route changes one trip, the one in the URL, and nothing else", () => {
    test("a body naming a scope, a trip or all is refused with 400 SCOPE_NOT_ALLOWED, before the database is touched and with nothing written", async () => {
      const app = appWith();
      const s = await freshOwner(app, "dror");
      const t = await trip("draft"); const other = await trip("draft");
      const before = { rows: await switchRows(), history: await historyCount() };
      const bad: Array<Record<string, unknown>> = [
        { scope: "all_trips" }, { scope: "trip" }, { scope: "new_trips" }, { all: true }, { all: false }, { allTrips: true }, { all_trips: true }, { new_trips: true }, { newTrips: true },
        { trip: other }, { tripId: other }, { trip_id: other }, { trips: [t, other] }, { slug: "anything" }, { scope: "all_trips", live: true },
      ];
      for (const extra of bad) {
        const r = await send(app, "POST", `/v1/owner/ops/trips/${t}/switches`, asSession(s), { switch: SWITCH, on: true, live: true, ...extra });
        assert.equal(r.statusCode, 400, JSON.stringify(extra));
        assert.deepEqual(r.json(), { error: "SCOPE_NOT_ALLOWED" }, JSON.stringify(extra));
      }
      assert.deepEqual({ rows: await switchRows(), history: await historyCount() }, before, "nothing changed");
      assert.equal((await opsAudit(t)).length, 0, "refused before the wrapped function: no owner.ops row");
      assert.deepEqual(kicks, [], "no site was told");
    });

    test("any other key, a body that is not an object, and a value of the wrong type are 400 INVALID_REQUEST and change nothing", async () => {
      const app = appWith();
      const s = await freshOwner(app, "dror");
      const t = await trip("draft");
      const before = { rows: await switchRows(), history: await historyCount() };
      for (const payload of [{ switch: SWITCH, on: true, by: "someone" }, { switch: SWITCH, enabled: true }, { switch: SWITCH, on: true, extra: 1 }, "[]", '"text"', "7", "null"]) {
        const r = await send(app, "POST", `/v1/owner/ops/trips/${t}/switches`, asSession(s), payload);
        assert.equal(r.statusCode, 400, JSON.stringify(payload));
        assert.equal(r.json().error, "INVALID_REQUEST");
      }
      // `live` must be a real boolean: the string "true" is not an acknowledgement. This reaches the wrapped function (and is audited there).
      const strLive = await send(app, "POST", `/v1/owner/ops/trips/${await trip("ready_private")}/switches`, asSession(s), { switch: SWITCH, on: true, live: "true" });
      assert.equal(strLive.statusCode, 400); assert.equal(strLive.json().error, "INVALID_REQUEST");
      assert.deepEqual({ rows: await switchRows(), history: await historyCount() }, before);
    });

    test("one trip changed: exactly one row, scope trip, for the trip in the URL; another trip, every trip and new trips are untouched", async () => {
      const app = appWith();
      const s = await freshOwner(app, "dror");
      const t = await trip("draft"); const other = await trip("draft");
      const r = await send(app, "POST", `/v1/owner/ops/trips/${t}/switches`, asSession(s), { switch: SWITCH, on: true });
      assert.equal(r.statusCode, 200, r.body);
      assert.deepEqual((await switchRows()).map((row) => [row.switch, row.scope, row.trip_id, row.enabled]), [[SWITCH, "trip", t, true]]);
      assert.equal((await pool.query("SELECT control_plane.feature_enabled($1, $2) AS on", [other, SWITCH])).rows[0]!.on, false, "another trip: off");
      assert.equal((await pool.query("SELECT control_plane.feature_enabled($1, $2) AS on", [t, SWITCH])).rows[0]!.on, true);
      assert.deepEqual(kicks, [t], "the site of that one trip is told, once, after the row is committed");
      // A trip in use is refused without live: true, and nothing is written or pushed.
      const inUse = await trip("ready_private");
      const refused = await send(app, "POST", `/v1/owner/ops/trips/${inUse}/switches`, asSession(s), { switch: SWITCH_2, on: true });
      assert.equal(refused.statusCode, 409); assert.equal(refused.json().error, "TRIP_IN_USE");
      assert.equal((await switchRows()).length, 1);
      assert.deepEqual(kicks, [t], "a refusal tells no site");
      const live = await send(app, "POST", `/v1/owner/ops/trips/${inUse}/switches`, asSession(s), { switch: SWITCH_2, on: true, live: true });
      assert.equal(live.statusCode, 200);
      assert.deepEqual(kicks, [t, inUse]);
    });

    test("the URL's id is the trip: a slug, a malformed id and an unknown id are 404 and write nothing", async () => {
      const app = appWith();
      const s = await freshOwner(app, "dror");
      const t = await trip("draft", `f7-slug-${hex(4)}`);
      const slug = (await pool.query("SELECT slug FROM control_plane.trips WHERE id = $1", [t])).rows[0]!.slug;
      for (const ref of [slug, "x", "trip_", `trip_${hex(10)}`, "TRIP_ABC"]) {
        const r = await send(app, "POST", `/v1/owner/ops/trips/${encodeURIComponent(ref)}/switches`, asSession(s), { switch: SWITCH, on: true });
        assert.equal(r.statusCode, 404, ref); assert.equal(r.json().error, "TRIP_NOT_FOUND");
      }
      assert.deepEqual(await switchRows(), []);
    });

    test("a site push that throws changes nothing about the answer: the row stands", async () => {
      const app = appWith({ kick: () => { throw new Error("push is down"); } });
      const s = await freshOwner(app, "dror");
      const t = await trip("draft");
      const r = await send(app, "POST", `/v1/owner/ops/trips/${t}/switches`, asSession(s), { switch: SWITCH, on: true });
      assert.equal(r.statusCode, 200);
      assert.equal((await switchRows()).length, 1);
    });
  });

  // ── Sign-ups ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  describe("sign-ups", () => {
    test("pending carries only what the Telegram approval message shows (the name, and when it expires), plus when it was asked; nothing that identifies the person beyond that", async () => {
      const app = appWith();
      const s = await freshOwner(app, "dror");
      const first = await signup("Dana Cohen"); const second = await signup("Lee Katz");
      const response = await send(app, "GET", "/v1/owner/ops/signups", asSession(s));
      assert.equal(response.statusCode, 200);
      const body = response.json() as J;
      assert.deepEqual(Object.keys(body).sort(), ["decided", "funnel", "pending"]);
      const mine = body.pending.filter((p: J) => [first.requestId, second.requestId].includes(p.id));
      assert.deepEqual(mine.map((p: J) => p.id), [first.requestId, second.requestId], "oldest first");
      for (const p of mine) {
        assert.deepEqual(Object.keys(p).sort(), ["displayName", "expired", "expiresAt", "id", "requestedAt"]);
        assert.equal(p.expired, false);
        assert.match(p.requestedAt, /^\d{4}-\d{2}-\d{2}T/); assert.match(p.expiresAt, /^\d{4}-\d{2}-\d{2}T/);
      }
      assert.deepEqual(mine.map((p: J) => p.displayName), ["Dana Cohen", "Lee Katz"]);
      for (const needle of [first.telegramId, second.telegramId, digestTelegramId(first.telegramId), "Hidden trip name request", "user_", "sha256:"]) {
        assert.ok(!response.body.includes(needle), `no ${needle.slice(0, 12)} in the answer`);
      }
      assert.deepEqual(body.funnel, await getFunnelSummary(pool, {}), "the funnel is getFunnelSummary's own shape, unchanged");
      const rows = (await pool.query("SELECT action, target_ref FROM control_plane.audit_events WHERE action = 'owner.read.ops' AND actor_ref = $1", [`owner:${s.ownerId}`])).rows;
      assert.deepEqual(rows.map((r) => r.target_ref), ["signups"]);
    });

    test("an expired request is listed as expired; the owner can reject it and cannot approve it (nor a person whose account is gone); a made-up id never reaches the audit trail", async () => {
      const app = appWith();
      const s = await freshOwner(app, "dror");
      const old = await signup("Old Request");
      await pool.query("UPDATE control_plane.signup_approval_requests SET action_expires_at = now() - interval '2 days' WHERE id = $1", [old.requestId]);
      const row = (await send(app, "GET", "/v1/owner/ops/signups", asSession(s))).json().pending.find((p: J) => p.id === old.requestId);
      assert.equal(row.expired, true);
      // Boundary review: the page approves only what the Telegram buttons could still approve. An expired request can be cleared, not granted.
      const refused = await send(app, "POST", `/v1/owner/ops/signups/${old.requestId}/decide`, asSession(s), { decision: "approve" });
      assert.equal(refused.statusCode, 409);
      assert.deepEqual(refused.json(), { error: "REQUEST_EXPIRED" });
      assert.deepEqual([(await requestRow(old.requestId)).state, (await requestRow(old.requestId)).trip_id], ["pending", null]);
      // A person whose account is gone is not granted a trip either.
      const gone = await signup("Gone Person");
      await pool.query("UPDATE control_plane.users SET status = 'deleted' WHERE id = (SELECT user_id FROM control_plane.signup_approval_requests WHERE id = $1)", [gone.requestId]);
      const goneAnswer = await send(app, "POST", `/v1/owner/ops/signups/${gone.requestId}/decide`, asSession(s), { decision: "approve" });
      assert.deepEqual([goneAnswer.statusCode, goneAnswer.json()], [409, { error: "ACCOUNT_NOT_ACTIVE" }]);
      // A caller-chosen id that names nothing is never written into the audit trail as itself.
      const madeUp = "trip_DanaCohenLivesAt12MainStreet";
      assert.equal((await send(app, "POST", `/v1/owner/ops/trips/${madeUp}/resume`, asSession(s), {})).statusCode, 404);
      assert.equal((await send(app, "POST", `/v1/owner/ops/signups/sreq_DanaCohenLivesAt12Main/decide`, asSession(s), { decision: "reject" })).statusCode, 404);
      const leaked = await pool.query("SELECT count(*)::int AS n FROM control_plane.audit_events WHERE target_ref LIKE '%DanaCohen%'");
      assert.equal(leaked.rows[0]!.n, 0);
      assert.equal((await send(app, "GET", "/v1/owner/ops/failures?since=-100000-01-01T00:00:00Z", asSession(s))).statusCode, 400);
      assert.equal((await send(app, "POST", `/v1/owner/ops/signups/${old.requestId}/decide`, asSession(s), { decision: "reject" })).statusCode, 200);
      assert.equal((await requestRow(old.requestId)).state, "rejected");
    });

    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

    test("an approval that commits while the same person signs up again is kept: one trip, no second request", async () => {
      const first = await signup("Raced Person");
      await pool.query("UPDATE control_plane.signup_approval_requests SET action_expires_at = now() - interval '1 second' WHERE id = $1", [first.requestId]);
      const identity: VerifiedTelegramIdentity = { provider: "telegram", providerSubjectDigest: digestTelegramId(first.telegramId), providerSubjectId: first.telegramId, displayName: "Raced Person" };
      const holder = await pool.connect();
      let approve: ReturnType<typeof decideSignupRequest>; let again: ReturnType<typeof startSignup>;
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT 1 FROM control_plane.signup_approval_requests WHERE id = $1 FOR UPDATE", [first.requestId]);
        approve = decideSignupRequest(pool, first.requestId, "approve"); approve.catch(() => {});
        await pause(150);
        again = startSignup(pool, identity, "x", signupConfig, notifier); again.catch(() => {});
        await pause(150);
        await holder.query("COMMIT");
      } finally { holder.release(); }
      const [decided, resignup] = [await approve, await again];
      assert.equal(decided.outcome, "approved");
      assert.deepEqual([resignup.status, resignup.requestId], ["approved", first.requestId]);
      const rows = (await pool.query("SELECT id, state FROM control_plane.signup_approval_requests WHERE user_id = (SELECT user_id FROM control_plane.signup_approval_requests WHERE id = $1)", [first.requestId])).rows;
      assert.deepEqual(rows, [{ id: first.requestId, state: "approved" }]);
    });

    test("an account suspended, or a request that expires, while the approval waits for the row is still refused; so is an account that is not active at all", async () => {
      const app = appWith();
      const s = await freshOwner(app, "dror");
      const ask = (requestId: string) => send(app, "POST", `/v1/owner/ops/signups/${requestId}/decide`, asSession(s), { decision: "approve" });
      const setUser = (requestId: string, status: string) => pool.query("UPDATE control_plane.users SET status = $2 WHERE id = (SELECT user_id FROM control_plane.signup_approval_requests WHERE id = $1)", [requestId, status]);
      const person = await signup("Suspended Meanwhile");
      const holder = await pool.connect();
      let answer: ReturnType<typeof ask>;
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT 1 FROM control_plane.signup_approval_requests WHERE id = $1 FOR UPDATE", [person.requestId]);
        answer = ask(person.requestId);
        await pause(250);
        await setUser(person.requestId, "suspended");
        await holder.query("COMMIT");
      } finally { holder.release(); }
      const refused = await answer;
      assert.deepEqual([refused.statusCode, refused.json()], [409, { error: "ACCOUNT_NOT_ACTIVE" }]);
      assert.deepEqual([(await requestRow(person.requestId)).state, (await requestRow(person.requestId)).trip_id], ["pending", null]);
      const pending = await signup("Pending Account");
      await setUser(pending.requestId, "pending");
      assert.deepEqual((await ask(pending.requestId)).json(), { error: "ACCOUNT_NOT_ACTIVE" });
    });

    test("a made-up trip id is not kept by a refusal that never looked the trip up", async () => {
      const app = appWith();
      const s = await freshOwner(app, "dror");
      const madeUp = "trip_DanaCohenHasEpilepsy01";
      for (const body of [{ switch: "nope", on: true }, { switch: "web_chat", on: "x" }, { switch: "web_chat", on: true, live: "yes" }, {}]) {
        const refused = await send(app, "POST", `/v1/owner/ops/trips/${madeUp}/switches`, asSession(s), body);
        assert.ok(refused.statusCode === 400 || refused.statusCode === 422, refused.body);
      }
      assert.deepEqual(await opsAudit(madeUp), []);
      const mine = (await opsAudit("not_found")).filter((r) => r.actor_ref === `owner:${s.ownerId}`);
      assert.equal(mine.length, 4, "each attempt is still recorded");
    });

    test("approve: the draft trip and the owner's membership exist, nothing is provisioned, and the page says which trip; reject: no trip; each is one owner audit row", async () => {
      const app = appWith();
      const s = await freshOwner(app, "dror");
      const a = await signup("To Approve"); const r = await signup("To Reject");
      const jobsBefore = (await pool.query("SELECT count(*) AS n FROM control_plane.jobs")).rows[0]!.n;
      const approved = await send(app, "POST", `/v1/owner/ops/signups/${a.requestId}/decide`, asSession(s), { decision: "approve" });
      assert.equal(approved.statusCode, 200, approved.body);
      const body = approved.json() as J;
      assert.deepEqual(Object.keys(body).sort(), ["id", "state", "tripId"]);
      assert.deepEqual([body.id, body.state], [a.requestId, "approved"]);
      const row = await requestRow(a.requestId);
      assert.deepEqual([row.state, row.trip_id], ["approved", body.tripId]);
      assert.ok(row.decided_at);
      assert.equal((await pool.query("SELECT lifecycle_state FROM control_plane.trips WHERE id = $1", [body.tripId])).rows[0]!.lifecycle_state, "draft");
      const m = (await pool.query("SELECT role, status, dashboard_access, runtime_access FROM control_plane.trip_memberships WHERE trip_id = $1", [body.tripId])).rows;
      assert.deepEqual(m, [{ role: "owner", status: "active", dashboard_access: true, runtime_access: true }]);
      assert.equal((await pool.query("SELECT count(*) AS n FROM control_plane.jobs")).rows[0]!.n, jobsBefore, "approving does not provision");
      const rejected = await send(app, "POST", `/v1/owner/ops/signups/${r.requestId}/decide`, asSession(s), { decision: "reject" });
      assert.deepEqual(rejected.json(), { id: r.requestId, state: "rejected" });
      assert.equal((await requestRow(r.requestId)).trip_id, null);
      assert.deepEqual((await opsAudit(a.requestId)).map((x) => [x.action, x.evidence.outcome, x.evidence.decision]), [["owner.ops.signup_decide", "approved", "approve"]]);
      assert.deepEqual((await opsAudit(r.requestId)).map((x) => [x.action, x.evidence.outcome, x.evidence.decision]), [["owner.ops.signup_decide", "rejected", "reject"]]);
      const listed = (await send(app, "GET", "/v1/owner/ops/signups", asSession(s))).json() as J;
      const byId = Object.fromEntries(listed.decided.map((d: J) => [d.id, d]));
      assert.deepEqual([byId[a.requestId].state, byId[a.requestId].by, byId[r.requestId].state], ["approved", "owner", "rejected"]);
      assert.deepEqual(Object.keys(byId[a.requestId]).sort(), ["by", "decidedAt", "id", "state"]);
    });

    test("a request already decided is 409 ALREADY_DECIDED (and audited as such); an unknown one is 404; a bad decision is 400 and writes nothing", async () => {
      const app = appWith();
      const s = await freshOwner(app, "dror");
      const a = await signup("Decided Once");
      assert.equal((await send(app, "POST", `/v1/owner/ops/signups/${a.requestId}/decide`, asSession(s), { decision: "approve" })).statusCode, 200);
      for (const decision of ["approve", "reject"]) {
        const again = await send(app, "POST", `/v1/owner/ops/signups/${a.requestId}/decide`, asSession(s), { decision });
        assert.equal(again.statusCode, 409); assert.deepEqual(again.json(), { error: "ALREADY_DECIDED" });
      }
      assert.equal((await requestRow(a.requestId)).state, "approved", "a later reject did not undo it");
      assert.equal((await pool.query("SELECT count(*) AS n FROM control_plane.trips WHERE slug = $1", [`draft-${a.requestId.replace(/_/g, "-")}`])).rows[0]!.n, "1");
      assert.deepEqual((await opsAudit(a.requestId)).map((x) => x.evidence.outcome), ["approved", "already_decided", "already_decided"]);
      const unknown = await send(app, "POST", "/v1/owner/ops/signups/sreq_nosuchrequest01/decide", asSession(s), { decision: "approve" });
      assert.equal(unknown.statusCode, 404); assert.deepEqual(unknown.json(), { error: "REQUEST_NOT_FOUND" });
      const pending = await signup("Bad Decision");
      for (const payload of [{}, { decision: "maybe" }, { decision: "APPROVE" }, { decision: true }, { decision: "approve", extra: 1 }, []]) {
        const bad = await send(app, "POST", `/v1/owner/ops/signups/${pending.requestId}/decide`, asSession(s), payload);
        assert.equal(bad.statusCode, 400, JSON.stringify(payload));
      }
      assert.equal((await requestRow(pending.requestId)).state, "pending");
      assert.equal((await opsAudit(pending.requestId)).length, 0);
    });

    test("AC-F7-2: a sign-up decided from the page ends in the same rows as one decided from Telegram, and a second decision from either door is refused", async () => {
      const app = appWith();
      const s = await freshOwner(app, "dror");
      const page = await signup("Via Page"); const tap = await signup("Via Telegram");
      const jobsBefore = (await pool.query("SELECT count(*) AS n FROM control_plane.jobs")).rows[0]!.n;
      const outboxBefore = (await pool.query("SELECT count(*) AS n FROM control_plane.notification_outbox")).rows[0]!.n;
      const viaPage = await send(app, "POST", `/v1/owner/ops/signups/${page.requestId}/decide`, asSession(s), { decision: "approve" });
      const viaTap = await telegramTap(tap.approveToken);
      assert.equal(viaPage.statusCode, 200); assert.equal(viaTap.outcome, "approved");
      const shape = async (requestId: string) => {
        const r = await requestRow(requestId);
        const t = (await pool.query("SELECT lifecycle_state, slug, title, reachability, suspended_at FROM control_plane.trips WHERE id = $1", [r.trip_id])).rows[0]!;
        const m = (await pool.query("SELECT role, status, dashboard_access, runtime_access FROM control_plane.trip_memberships WHERE trip_id = $1", [r.trip_id])).rows;
        return { state: r.state, hasTrip: r.trip_id !== null, decided: r.decided_at !== null, trip: { ...t, slug: t.slug.replace(requestId.replace(/_/g, "-"), "REQ") }, memberships: m };
      };
      assert.deepEqual(await shape(page.requestId), await shape(tap.requestId), "the same state, the same trip, the same membership");
      assert.equal((await pool.query("SELECT count(*) AS n FROM control_plane.jobs")).rows[0]!.n, jobsBefore, "neither door provisions");
      assert.equal((await pool.query("SELECT count(*) AS n FROM control_plane.notification_outbox")).rows[0]!.n, outboxBefore, "neither door queues a message to anyone");
      // A second decision is refused, from either door, either way round.
      assert.deepEqual((await send(app, "POST", `/v1/owner/ops/signups/${tap.requestId}/decide`, asSession(s), { decision: "reject" })).json(), { error: "ALREADY_DECIDED" }, "page after Telegram");
      assert.deepEqual(await telegramTap(page.rejectToken), { outcome: "already_decided" }, "Telegram after the page");
      assert.deepEqual(await telegramTap(tap.approveToken), { outcome: "already_decided" }, "Telegram after Telegram");
      assert.equal((await send(app, "POST", `/v1/owner/ops/signups/${page.requestId}/decide`, asSession(s), { decision: "approve" })).statusCode, 409, "page after the page");
      assert.equal((await requestRow(page.requestId)).state, "approved"); assert.equal((await requestRow(tap.requestId)).state, "approved");
      // The same for a rejection.
      const a = await signup("Reject Page"); const b = await signup("Reject Tap");
      await send(app, "POST", `/v1/owner/ops/signups/${a.requestId}/decide`, asSession(s), { decision: "reject" });
      assert.deepEqual(await telegramTap(b.rejectToken), { outcome: "rejected" });
      assert.deepEqual([await requestRow(a.requestId), await requestRow(b.requestId)].map((r) => [r.state, r.trip_id]), [["rejected", null], ["rejected", null]]);
      // `by` knows only the page's own decision.
      const decided = Object.fromEntries(((await send(app, "GET", "/v1/owner/ops/signups", asSession(s))).json() as J).decided.map((d: J) => [d.id, d.by]));
      assert.deepEqual([decided[page.requestId], decided[tap.requestId], decided[a.requestId], decided[b.requestId]], ["owner", null, "owner", null]);
    });

    test("AC-F7-2, raced: the page against the page, and the page against Telegram, decide once: one trip, one membership, one winner", async () => {
      const app = appWith();
      const s = await freshOwner(app, "dror");
      for (const racer of ["page", "telegram"] as const) {
        const req = await signup(`Race ${racer}`);
        const calls: Array<Promise<string>> = [
          send(app, "POST", `/v1/owner/ops/signups/${req.requestId}/decide`, asSession(s), { decision: "approve" }).then((r) => `${r.statusCode}`),
          racer === "page"
            ? send(app, "POST", `/v1/owner/ops/signups/${req.requestId}/decide`, asSession(s), { decision: "approve" }).then((r) => `${r.statusCode}`)
            : telegramTap(req.approveToken).then((r) => r.outcome),
        ];
        const outcomes = (await Promise.all(calls)).sort();
        const winners = racer === "page" ? [["200", "409"]] : [["200", "already_decided"], ["409", "approved"]];
        assert.ok(winners.some((w) => JSON.stringify(w) === JSON.stringify(outcomes)), `${racer}: exactly one winner, whichever door got the lock first (${outcomes})`);
        assert.equal((await pool.query("SELECT count(*) AS n FROM control_plane.trips WHERE slug = $1", [`draft-${req.requestId.replace(/_/g, "-")}`])).rows[0]!.n, "1", `${racer}: one trip`);
        assert.equal((await pool.query("SELECT count(*) AS n FROM control_plane.trip_memberships m JOIN control_plane.trips t ON t.id = m.trip_id WHERE t.slug = $1", [`draft-${req.requestId.replace(/_/g, "-")}`])).rows[0]!.n, "1", `${racer}: one membership`);
      }
    });
  });

  // ── Failures, releases, one trip ─────────────────────────────────────────────────────────────────────────────────────────────

  test("failures: the redacted failures as listRedactedFailures returns them (nested under `failures`), and the jobs by type and state; a job's result is never served", async () => {
    await release();
    const app = appWith();
    const s = await freshOwner(app, "dror");
    const t = await retryable();
    assert.equal((await retryTripViaAdmin(pool, t, 3600, undefined)).ok, true);
    const MARKER = `result-marker-${hex(4)}`;
    await pool.query("UPDATE control_plane.jobs SET state = 'failed', safe_error_code = 'PROVISION_FAILED', result = $2::jsonb, updated_at = now() WHERE trip_id = $1", [t, JSON.stringify({ detail: MARKER })]);
    const response = await send(app, "GET", "/v1/owner/ops/failures", asSession(s));
    assert.equal(response.statusCode, 200);
    const body = response.json() as J;
    assert.deepEqual(Object.keys(body).sort(), ["failures", "jobs"]);
    assert.deepEqual(body.failures, JSON.parse(JSON.stringify(await listRedactedFailures(pool, {}))), "listRedactedFailures' own shape: { failures: [...], limit }");
    const mine = body.failures.failures.find((f: J) => f.tripId === t);
    assert.equal(mine.safeErrorCode, "PROVISION_FAILED");
    assert.ok(!response.body.includes(MARKER), "a job's result is never in the answer");
    assert.ok(body.jobs.byTypeAndState.some((row: J) => row.jobType === "provision" && row.state === "failed" && row.count >= 1));
    for (const row of body.jobs.byTypeAndState) assert.deepEqual(Object.keys(row).sort(), ["count", "jobType", "state"]);
    // since: a window in the future is empty for both halves; a bad one is 400.
    const future = new Date(Date.now() + 86_400_000).toISOString();
    const empty = (await send(app, "GET", `/v1/owner/ops/failures?since=${encodeURIComponent(future)}`, asSession(s))).json() as J;
    assert.deepEqual([empty.failures.failures, empty.jobs.byTypeAndState], [[], []]);
    assert.equal((await send(app, "GET", "/v1/owner/ops/failures?since=yesterday", asSession(s))).statusCode, 400);
    assert.equal((await send(app, "GET", "/v1/owner/ops/failures?since=", asSession(s))).statusCode, 400);
  });

  test("releases: the commit (only a plain hex revision), the registry as listReleasesForAdmin returns it, and each trip's release, previous release and last rollout (no actor, no steps); a retired trip is left out", async () => {
    const [r1, r2] = [await release(), await release("candidate")];
    const t = await trip("ready_private"); const retired = await trip("ready_private", `retired-f7-${hex(5)}`);
    await pool.query("UPDATE control_plane.trips SET current_release_id = $2, previous_release_id = $3 WHERE id = $1", [t, r2, r1]);
    await pool.query("UPDATE control_plane.trips SET current_release_id = $2 WHERE id = $1", [retired, r1]);
    const rolloutId = `rollout_${hex(8)}`;
    await pool.query(
      `INSERT INTO control_plane.trip_rollouts (id, trip_id, from_release_id, to_release_id, steps, result, failed_step, actor, plan_digest, finished_at)
       VALUES ($1, $2, $3, $4, '["site"]'::jsonb, 'failed', 'site', 'operator:somebody', $5, now())`, [rolloutId, t, r1, r2, `sha256:${hex(32)}`]);
    const sha = hex(20);
    const app = appWith({ revision: sha });
    const s = await freshOwner(app, "dror");
    const response = await send(app, "GET", "/v1/owner/ops/releases", asSession(s));
    assert.equal(response.statusCode, 200);
    const body = response.json() as J;
    assert.deepEqual(Object.keys(body).sort(), ["controlPlane", "releases", "trips"]);
    assert.deepEqual(body.controlPlane, { commit: sha });
    assert.deepEqual(body.releases, JSON.parse(JSON.stringify(await listReleasesForAdmin(pool))), "listReleasesForAdmin's own array");
    const mine = body.trips.find((x: J) => x.tripId === t);
    assert.deepEqual(Object.keys(mine).sort(), ["lastRollout", "previousReleaseId", "releaseId", "slug", "tripId"]);
    assert.deepEqual([mine.releaseId, mine.previousReleaseId], [r2, r1]);
    assert.deepEqual(Object.keys(mine.lastRollout).sort(), ["failedStep", "finishedAt", "fromReleaseId", "id", "result", "startedAt", "toReleaseId"]);
    assert.deepEqual([mine.lastRollout.id, mine.lastRollout.result, mine.lastRollout.failedStep], [rolloutId, "failed", "site"]);
    assert.ok(!response.body.includes("operator:somebody"), "no actor");
    assert.ok(!body.trips.some((x: J) => x.tripId === retired), "a torn-down trip is not listed");
    for (const odd of [undefined, "not-a-sha", "main", "ABCDEF1234", "abc"]) {
      const other = appWith({ ...(odd !== undefined ? { revision: odd } : {}) });
      const s2 = await freshOwner(other, `odd${hex(3)}`);
      assert.deepEqual(((await send(other, "GET", "/v1/owner/ops/releases", asSession(s2))).json() as J).controlPlane, { commit: null }, `${odd}: unknown`);
    }
  });

  test("a trip: its state, suspension (only while suspended), release, companion state and switches, and what can be done (`can`); unknown or malformed is 404", async () => {
    await release();
    const app = appWith();
    const s = await freshOwner(app, "dror");
    const t = await retryable("ready_private");
    const get = async (tripId: string) => send(app, "GET", `/v1/owner/ops/trips/${tripId}`, asSession(s));
    const body = (await get(t)).json() as J;
    assert.deepEqual(Object.keys(body).sort(), ["can", "companion", "release", "slug", "state", "suspended", "suspension", "switches", "tripId"]);
    assert.deepEqual([body.tripId, body.state, body.suspended, body.suspension], [t, "ready_private", false, null]);
    assert.deepEqual(body.can, { retry: true, suspend: true, resume: false });
    assert.deepEqual(body.release, { currentReleaseId: null, previousReleaseId: null, lastRollout: null });
    assert.deepEqual(Object.keys(body.companion).sort(), ["asOf", "line", "rows", "state"]);
    assert.deepEqual(body.switches.map((x: J) => x.name), listFeatureSwitches().map((x) => x.name));
    for (const x of body.switches) { assert.deepEqual(Object.keys(x).sort(), ["enabled", "memberVisible", "name", "source", "summary", "surfaces"]); assert.deepEqual([x.enabled, x.source], [false, "default"]); }
    const reason = `a reason typed by the owner ${hex(3)}`;
    assert.equal((await send(app, "POST", `/v1/owner/ops/trips/${t}/suspend`, asSession(s), { reason })).statusCode, 200);
    const suspended = (await get(t)).json() as J;
    assert.deepEqual([suspended.suspended, suspended.suspension.reason, typeof suspended.suspension.at, suspended.can], [true, reason, "string", { retry: false, suspend: false, resume: true }]);
    assert.equal((await send(app, "POST", `/v1/owner/ops/trips/${t}/resume`, asSession(s), {})).statusCode, 200);
    const resumed = (await get(t)).json() as J;
    assert.deepEqual([resumed.suspended, resumed.suspension], [false, null], "the old reason is not shown once the trip is resumed");
    assert.ok(!(await get(t)).body.includes(reason));
    assert.ok(!JSON.stringify(await opsAudit(t)).includes(reason), "no audit row carries the reason's text");
    assert.equal((await send(app, "POST", `/v1/owner/ops/trips/${t}/switches`, asSession(s), { switch: SWITCH, on: true, live: true })).statusCode, 200);
    const switched = ((await get(t)).json() as J).switches.find((x: J) => x.name === SWITCH);
    assert.deepEqual([switched.enabled, switched.source], [true, "trip"]);
    assert.deepEqual((await get(await trip("draft"))).json().can, { retry: false, suspend: true, resume: false });
    for (const ref of [UNKNOWN_TRIP, "nonsense", `trip_${hex(10)}`]) assert.deepEqual([(await get(ref)).statusCode, (await get(ref)).json()], [404, { error: "TRIP_NOT_FOUND" }]);
  });

  test("without a planner configured, retry is 503 PLANNER_NOT_CONFIGURED (as the admin route) and the advice says it cannot be done", async () => {
    const app = appWith({ planner: false });
    const s = await freshOwner(app, "dror");
    const t = await retryable();
    const r = await send(app, "POST", `/v1/owner/ops/trips/${t}/retry`, asSession(s), {});
    assert.deepEqual([r.statusCode, r.json()], [503, { error: "PLANNER_NOT_CONFIGURED" }]);
    assert.equal(((await send(app, "GET", `/v1/owner/ops/trips/${t}`, asSession(s))).json() as J).can.retry, false);
  });

  test("every read is audited as owner.read.ops with what was read and who read it, and a refused caller leaves none", async () => {
    const app = appWith();
    const s = await freshOwner(app, "dror");
    const readKey = await ownerKey(app, s, "read");
    const t = await trip("draft");
    for (const url of ["/v1/owner/ops/signups", "/v1/owner/ops/failures", "/v1/owner/ops/releases", `/v1/owner/ops/trips/${t}`]) {
      assert.equal((await send(app, "GET", url, onHost({ authorization: `Bearer ${readKey}` }))).statusCode, 200);
    }
    await send(app, "GET", "/v1/owner/ops/releases", onHost({ authorization: `Bearer kok_${hex(24)}` }));
    const rows = (await pool.query("SELECT target_ref, evidence FROM control_plane.audit_events WHERE action = 'owner.read.ops' AND actor_ref = $1 ORDER BY occurred_at, id", [`owner:${s.ownerId}`])).rows;
    assert.deepEqual(rows.map((r) => r.target_ref), ["signups", "failures", "releases", `trip:${t}`]);
    for (const r of rows) assert.deepEqual([r.evidence.via, typeof r.evidence.keyRef], ["key", "string"]);
  });

  test("a database failure is a fixed 500 on every route, none of the driver's words reach the body or the log, and an action that reached its function is audited as unavailable", async () => {
    const app = appWith();
    const s = await freshOwner(app, "dror");
    const t = await trip("draft"); const req = await signup("Unavailable");
    const away = async (table: string, fn: () => Promise<void>) => {
      await pool.query(`ALTER TABLE control_plane.${table} RENAME TO ${table}_away`);
      try { await fn(); } finally { await pool.query(`ALTER TABLE control_plane.${table}_away RENAME TO ${table}`); }
    };
    const expect500 = (r: { statusCode: number; body: string }, what: string) => {
      assert.equal(r.statusCode, 500, what); assert.deepEqual(JSON.parse(r.body), { error: "unavailable" });
      assert.doesNotMatch(r.body, /relation|does not exist|42P01|_away|control_plane/i);
    };
    await away("signup_approval_requests", async () => {
      expect500(await send(app, "GET", "/v1/owner/ops/signups", asSession(s)), "signups");
      expect500(await send(app, "POST", `/v1/owner/ops/signups/${req.requestId}/decide`, asSession(s), { decision: "approve" }), "decide");
    });
    await away("jobs", async () => expect500(await send(app, "GET", "/v1/owner/ops/failures", asSession(s)), "failures"));
    await away("trip_rollouts", async () => {
      expect500(await send(app, "GET", "/v1/owner/ops/releases", asSession(s)), "releases");
      expect500(await send(app, "GET", `/v1/owner/ops/trips/${t}`, asSession(s)), "trip");
    });
    await away("feature_switch_settings", async () => expect500(await send(app, "POST", `/v1/owner/ops/trips/${t}/switches`, asSession(s), { switch: SWITCH, on: true }), "switch"));
    assert.deepEqual((await opsAudit(t)).map((r) => r.evidence.outcome), ["unavailable"], "the switch attempt reached its function and says it failed");
    assert.deepEqual(await opsAudit(req.requestId), [], "an id nobody could look up is not kept");
    assert.ok((await opsAudit("unverified")).some((r) => r.action === "owner.ops.signup_decide" && r.actor_ref === `owner:${s.ownerId}` && r.evidence.outcome === "unavailable"));
    assert.equal((await requestRow(req.requestId)).state, "pending", "nothing was decided");
    assert.ok(logLines.some((l) => l.includes("owner.ops_failed") && l.includes("42P01")), "logged with the code");
    assert.ok(!logLines.some((l) => /signup_approval_requests|feature_switch_settings|trip_rollouts/.test(l)), "no statement or table name in the log");
  });

  test("an owner's id, a request's person and a trip's slug never appear where the spec does not name them: the audit rows of every action hold closed words and ids only", async () => {
    await release();
    const app = appWith();
    const s = await freshOwner(app, "dror");
    const t = await retryable();
    const req = await signup("Name Never In Audit");
    await send(app, "POST", `/v1/owner/ops/trips/${t}/retry`, asSession(s), {});
    await send(app, "POST", `/v1/owner/ops/trips/${t}/suspend`, asSession(s), { reason: "reason text stays out" });
    await send(app, "POST", `/v1/owner/ops/trips/${t}/resume`, asSession(s), {});
    await send(app, "POST", `/v1/owner/ops/trips/${t}/switches`, asSession(s), { switch: SWITCH, on: true, live: true });
    await send(app, "POST", `/v1/owner/ops/trips/${t}/switches`, asSession(s), { switch: "free text from a person", on: true });
    await send(app, "POST", `/v1/owner/ops/signups/${req.requestId}/decide`, asSession(s), { decision: "approve" });
    const rows = (await pool.query("SELECT action, target_ref, evidence FROM control_plane.audit_events WHERE action LIKE 'owner.ops.%' AND actor_ref = $1", [`owner:${s.ownerId}`])).rows;
    assert.equal(rows.length, 6);
    const text = JSON.stringify(rows);
    for (const needle of ["reason text stays out", "Name Never In Audit", "free text from a person", "Hidden trip name request"]) assert.ok(!text.includes(needle), needle);
    for (const r of rows) for (const [k, v] of Object.entries(r.evidence as J)) assert.ok(["via", "outcome", "decision", "switch", "enabled", "live", "keyRef"].includes(k) && ["string", "boolean"].includes(typeof v), `${r.action}: ${k}`);
  });
});
