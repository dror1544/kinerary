/**
 * Owner dashboard F3, part B (docs/specs/sprint-10/x-owner-f3-scoped-bindings.md, "Owner API"): a model chain per trip and per account.
 * AC-F3-3 a write is refused without act scope, for an unknown trip or account, for a chain a global save would refuse, and over the rate
 * limit; each accepted write leaves one audit row and one history row. The reads say where each chain in force comes from, computed from
 * the database. No response, log line or audit row carries a Hermes profile name or an account's display name.
 *
 * THE MARKER. Every profile name and display name in this file contains `PROFMARK`: the sweep at the end looks for it everywhere it must not be.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { validateArchitectureProfile } from "../src/config.js";
import { applyMigrations } from "../src/migrations.js";
import { createOwnerAccount, sha256 } from "../src/owner-auth.js";
import { totpCode } from "../src/owner-totp.js";
import { writeRuntimeReport } from "../src/model-credentials.js";
import { ATTACHMENT_RUNNERS } from "../src/model-runner.js";
import type { OwnerDependencies } from "../src/owner-routes.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const skip = !testDatabaseUrl();
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const HOST = "owner.example.test";
const ORIGIN = `https://${HOST}`;
const PASSWORD = "correct horse battery staple";
const suffix = randomBytes(4).toString("hex");
const id = (prefix: string) => `${prefix}_${suffix}${randomBytes(6).toString("hex")}`;
const profile = validateArchitectureProfile({
  version: 1, environment: "test", public_api: { bind_host: "127.0.0.1", port: 4310 },
  worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: 4311 },
  database: { connection_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
  adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" },
  test_resources: { enabled: false },
});

let pool: pg.Pool;
let clock = 1_800_000_000_000;
const logLines: string[] = [];
const bodies: string[] = [];
const apps: Array<ReturnType<typeof buildApp>> = [];
function appOnce(planReview?: { provider: string; model: string }) {
  const owner: OwnerDependencies = {
    db: pool, origin: ORIGIN, host: HOST, secureCookies: true, sessionTtlSeconds: 3600, log: (line) => logLines.push(line), now: () => clock,
    ...(planReview ? { models: { planReview } } : {}),
  };
  const app = buildApp(profile, { owner, log: (line: string) => logLines.push(line) });
  apps.push(app);
  return app;
}
type App = ReturnType<typeof appOnce>;
const onHost = (extra: Record<string, string> = {}) => ({ host: HOST, "x-kinerary-owner-vhost": "1", ...extra });
const json = { "content-type": "application/json" };

interface Session { ownerId: string; cookies: string; csrf: string }
/** The audit table is append-only, so a test reads only the rows of the owner it made. */
let lastOwner = "";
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
  const row = await pool.query<{ id: string }>("SELECT id FROM control_plane.owner_accounts WHERE username = $1", [username]);
  lastOwner = row.rows[0]!.id;
  return {
    ownerId: row.rows[0]!.id,
    cookies: `kit_owner_session=${encodeURIComponent(set.kit_owner_session!)}; kit_owner_csrf=${encodeURIComponent(set.kit_owner_csrf!)}`, csrf: set.kit_owner_csrf!,
  };
}
const asSession = (s: Session, extra: Record<string, string> = {}) => onHost({ cookie: s.cookies, "x-csrf-token": s.csrf, origin: ORIGIN, ...json, ...extra });
async function ownerKey(app: App, s: Session, scope: "read" | "act"): Promise<string> {
  const made = await app.inject({ method: "POST", url: "/v1/owner/keys", headers: asSession(s), payload: { name: `k-${scope}`, scope } });
  assert.equal(made.statusCode, 201, made.body);
  return (made.json() as { secret: string }).secret;
}
/** Every request and its answer, for the transcript the boundary reviewer reads: BINDINGS_TRANSCRIPT=1 prints it. */
const transcript: string[] = [];
async function send(app: App, method: "GET" | "PUT" | "DELETE", url: string, headers: Record<string, string>, payload?: unknown) {
  const sent = { ...headers };
  if (payload === undefined) delete sent["content-type"];
  const response = await app.inject({ method, url, headers: sent, ...(payload !== undefined ? { payload: payload as object } : {}) });
  bodies.push(response.body);
  if (process.env.BINDINGS_TRANSCRIPT === "1") {
    const shown = Object.entries(sent).filter(([name]) => ["host", "x-kinerary-owner-vhost", "origin"].includes(name)).map(([name, value]) => `${name}: ${value}`);
    const cookies = sent.cookie ?? "";
    const csrfCookie = /kit_owner_csrf=([^;]*)/.exec(cookies)?.[1];
    const credential = sent.authorization ? "authorization: Bearer <redacted owner key>"
      : sent["x-api-key"] ? "x-api-key: <the agent key>"
      : cookies.includes("kit_owner_session=") ? `cookie: <owner session>; x-csrf-token: ${sent["x-csrf-token"] === undefined ? "absent" : csrfCookie !== undefined && decodeURIComponent(csrfCookie) === sent["x-csrf-token"] ? "matches the cookie" : "wrong"}`
      : cookies ? "cookie: <an organizer session, not an owner's>" : "no credential";
    transcript.push(`> ${method} ${url} [${[...shown, credential].join("; ")}]${payload !== undefined ? ` body=${JSON.stringify(payload)}` : ""}\n< ${response.statusCode} ${response.body.slice(0, 400)}`);
  }
  return response;
}

const SONNET = { runner: "claude", model: "claude-sonnet-5-5" };
const LUNA = { runner: "codex", model: "gpt-6-luna" };
const HAIKU = { runner: "openrouter", model: "anthropic/claude-haiku-5.5" };
const CHAIN = [SONNET, LUNA, HAIKU];
const MARK_PROFILE = `profmark-companion-${suffix}`;
const MARK_NAME = `PROFMARK-name-${suffix}`;

interface Fn {
  task: string; label: string; group: string; description: string; editable: boolean; reason?: string; note?: string; allowedRunners: string[]; maxChain: number;
  own: Array<{ runner: string; model: string }> | null; chain: Array<{ runner: string; model: string }> | null; source: string; changedAt: string | null;
}
interface ScopeBody {
  scope: string; id: string; label: string; state?: string; retired?: boolean; limit: number; functions: Fn[];
  runners: Array<{ id: string; label: string; suggestions: string[] }>; recommended: unknown[];
  trips?: Array<{ tripId: string; label: string; task: string; taskLabel: string; chain: unknown }>;
}
interface ListBody { limit: number; bindings: Array<{ scope: string; id: string; label: string; task: string; taskLabel: string; chain: unknown; changedAt: string; live: boolean }> }
const fnOf = (body: ScopeBody, task: string) => body.functions.find((f) => f.task === task)!;

describe("owner dashboard F3: a model chain per trip and per account", { skip: skip ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  let tripId: string; let otherTripId: string; let userId: string; let retiredTripId: string;
  const URLS = () => ({ trip: `/v1/owner/models/bindings/trip/${tripId}`, account: `/v1/owner/models/bindings/account/${userId}` });
  const put = (scope: "trip" | "account", task: string) => `/v1/owner/models/bindings/${scope}/${scope === "trip" ? tripId : userId}/${task}`;
  const rowsOf = async (scope?: string) => (await pool.query<{ scope: string; scope_id: string; task: string; runner: string; model: string; fallbacks: unknown; changed_by: string }>(
    "SELECT scope, scope_id, task, runner, model, fallbacks, changed_by FROM control_plane.model_bindings WHERE ($1::text IS NULL OR scope = $1) ORDER BY scope, scope_id, task", [scope ?? null])).rows;
  const historyOf = async () => (await pool.query<{ scope: string; scope_id: string; task: string; runner: string | null; model: string | null; changed_by: string }>(
    "SELECT scope, scope_id, task, runner, model, changed_by FROM control_plane.model_binding_history WHERE scope_id = ANY($1::text[]) ORDER BY changed_at, id", [[tripId, otherTripId, retiredTripId, userId]])).rows;
  const audits = async (action: string) => (await pool.query<{ target_ref: string; evidence: Record<string, unknown> }>(
    "SELECT target_ref, evidence FROM control_plane.audit_events WHERE action = $1 AND actor_ref = $2 ORDER BY occurred_at, id", [action, `owner:${lastOwner}`])).rows;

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
    if (process.env.BINDINGS_TRANSCRIPT === "1") process.stderr.write(`\n===== TRANSCRIPT =====\n${transcript.join("\n\n")}\n===== END =====\n`);
  });
  beforeEach(async () => {
    await pool.query("DELETE FROM control_plane.owner_accounts");
    await pool.query("DELETE FROM control_plane.model_bindings");
    await pool.query("DELETE FROM control_plane.model_task_settings");
    await pool.query("DELETE FROM control_plane.model_runtime_reports");
    await pool.query("DELETE FROM control_plane.companion_model_desired");
    await pool.query("DELETE FROM control_plane.trip_memberships");
    await pool.query("DELETE FROM control_plane.users WHERE id LIKE $1", [`user_${suffix}%`]);
    await pool.query("DELETE FROM control_plane.trips WHERE slug LIKE '%f3b-%'");
    tripId = id("trip"); otherTripId = id("trip"); userId = id("user"); retiredTripId = id("trip");
    await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state, title, hermes_profile) VALUES ($1, $2, 'active', 't', $3)", [tripId, `f3b-main-${suffix}`, MARK_PROFILE]);
    await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state, title) VALUES ($1, $2, 'active', 't')", [otherTripId, `f3b-other-${suffix}`]);
    await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state, title) VALUES ($1, $2, 'sealed', 't')", [retiredTripId, `retired-f3b-${suffix}`]);
    // `display_name` is what an account creator wrote (for an email account, the address's local part): it is never served.
    await pool.query("INSERT INTO control_plane.users(id, status, display_name, given_name) VALUES ($1, 'active', $2, 'Dana')", [userId, MARK_NAME]);
    for (const trip of [tripId, otherTripId]) {
      await pool.query("INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1, $2, $3, 'member', 'active')", [id("memb"), trip, userId]);
    }
    clock += 120_000;
  });

  // ── Who may do what ────────────────────────────────────────────────────────────

  test("AC-F3-3: PUT and DELETE are for a session with CSRF and Origin, or an act key; every other caller is refused and nothing is stored", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const readKey = await ownerKey(app, s, "read");
    const actKey = await ownerKey(app, s, "act");
    const unknown = await app.inject({ method: "PUT", url: "/v1/owner/no-such-route", headers: { host: "organizer.example.test", ...json }, payload: { chain: CHAIN } });
    const cases: Array<[string, Record<string, string>, number, string | null]> = [
      ["another host", { host: "organizer.example.test", cookie: s.cookies, "x-csrf-token": s.csrf, origin: ORIGIN, ...json }, unknown.statusCode, null],
      ["the owner host, not through the owner server block", { host: HOST, cookie: s.cookies, "x-csrf-token": s.csrf, origin: ORIGIN, ...json }, unknown.statusCode, null],
      ["no credential at all", onHost(json), 401, "AUTHENTICATION_REQUIRED"],
      ["an organizer session cookie", onHost({ cookie: "kit_session=an-organizer-session", "x-csrf-token": "x", origin: ORIGIN, ...json }), 401, "AUTHENTICATION_REQUIRED"],
      ["the agent / admin API key", onHost({ "x-api-key": "the-agent-key", ...json }), 401, "AUTHENTICATION_REQUIRED"],
      ["an organizer bearer token", onHost({ authorization: "Bearer not-an-owner-key", ...json }), 401, "AUTHENTICATION_REQUIRED"],
      ["an owner API key, read scope", onHost({ authorization: `Bearer ${readKey}`, ...json }), 403, "INSUFFICIENT_SCOPE"],
      ["a session with no CSRF header", onHost({ cookie: s.cookies, origin: ORIGIN, ...json }), 403, "CSRF_INVALID"],
      ["a session with a wrong CSRF header", onHost({ cookie: s.cookies, "x-csrf-token": "wrong", origin: ORIGIN, ...json }), 403, "CSRF_INVALID"],
      ["a session from another origin", onHost({ cookie: s.cookies, "x-csrf-token": s.csrf, origin: "https://evil.example", ...json }), 403, "ORIGIN_INVALID"],
    ];
    for (const [name, headers, status, error] of cases) {
      for (const scope of ["trip", "account"] as const) {
        for (const method of ["PUT", "DELETE"] as const) {
          const response = await send(app, method, put(scope, "interpret"), headers, method === "PUT" ? { chain: [SONNET] } : undefined);
          assert.equal(response.statusCode, status, `${name}: ${scope} ${method} -> ${response.body}`);
          if (error) assert.equal((response.json() as { error: string }).error, error, name);
        }
      }
    }
    assert.deepEqual(await rowsOf(), []);
    assert.deepEqual(await historyOf(), []);
    const audit = await pool.query("SELECT 1 FROM control_plane.audit_events WHERE action LIKE 'owner.model_binding.%' AND actor_ref = $1", [`owner:${s.ownerId}`]);
    assert.equal(audit.rowCount, 0, "a refused caller leaves no save or removal row");

    const byKey = await send(app, "PUT", put("trip", "interpret"), onHost({ authorization: `Bearer ${actKey}`, ...json }), { chain: [SONNET] });
    assert.equal(byKey.statusCode, 200, byKey.body);
    assert.equal((await send(app, "DELETE", put("trip", "interpret"), onHost({ authorization: `Bearer ${actKey}` }))).statusCode, 204);
    const bySession = await send(app, "PUT", put("account", "interpret"), asSession(s), { chain: [SONNET] });
    assert.equal(bySession.statusCode, 200, bySession.body);
    assert.equal((await rowsOf()).length, 1);
  });

  test("AC-F3-3: the reads need an owner: another host, no credential, an organizer and the agent key get nothing; a read key may read", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const readKey = await ownerKey(app, s, "read");
    for (const url of ["/v1/owner/models/bindings", URLS().trip, URLS().account]) {
      assert.equal((await send(app, "GET", url, { host: "organizer.example.test" })).statusCode, 404, url);
      assert.equal((await send(app, "GET", url, onHost())).statusCode, 401, url);
      assert.equal((await send(app, "GET", url, onHost({ cookie: "kit_session=an-organizer-session" }))).statusCode, 401, url);
      assert.equal((await send(app, "GET", url, onHost({ "x-api-key": "the-agent-key" }))).statusCode, 401, url);
      assert.equal((await send(app, "GET", url, onHost({ authorization: "Bearer not-an-owner-key" }))).statusCode, 401, url);
      assert.equal((await send(app, "GET", url, onHost({ authorization: `Bearer ${readKey}` }))).statusCode, 200, url);
      assert.equal((await send(app, "GET", url, asSession(s))).statusCode, 200, url);
    }
  });

  // ── Save, read, remove ─────────────────────────────────────────────────────────

  test("a trip's chain is saved, served as the trip's own, and removed; the history keeps both", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const empty = (await send(app, "GET", URLS().trip, asSession(s))).json() as ScopeBody;
    assert.deepEqual([empty.scope, empty.id, empty.label, empty.limit], ["trip", tripId, `f3b-main-${suffix}`, 200]);
    assert.equal(empty.state, "active");
    assert.equal(fnOf(empty, "interpret").own, null);
    assert.equal(fnOf(empty, "interpret").source, "unknown", "no global chain and no relay report");

    const saved = await send(app, "PUT", put("trip", "interpret"), asSession(s), { chain: CHAIN });
    assert.equal(saved.statusCode, 200, saved.body);
    const one = (saved.json() as { function: Fn }).function;
    assert.deepEqual([one.task, one.source, one.own, one.chain], ["interpret", "trip", CHAIN, CHAIN]);
    assert.deepEqual(await rowsOf("trip"), [{ scope: "trip", scope_id: tripId, task: "interpret", runner: "claude", model: "claude-sonnet-5-5", fallbacks: [{ runner: "codex", model: "gpt-6-luna" }, { runner: "openrouter", model: "anthropic/claude-haiku-5.5" }], changed_by: sha256(`owner:${s.ownerId}`) }]);
    const read = (await send(app, "GET", URLS().trip, asSession(s))).json() as ScopeBody;
    assert.equal(fnOf(read, "interpret").source, "trip");
    assert.deepEqual(fnOf(read, "interpret").own, CHAIN);
    assert.ok(fnOf(read, "interpret").changedAt);
    assert.equal(fnOf(read, "extract_intake").own, null, "another functionality is untouched");

    // A second save replaces it: one row, two history rows.
    assert.equal((await send(app, "PUT", put("trip", "interpret"), asSession(s), { chain: [HAIKU] })).statusCode, 200);
    assert.equal((await rowsOf("trip")).length, 1);

    const removed = await send(app, "DELETE", put("trip", "interpret"), asSession(s));
    assert.equal(removed.statusCode, 204);
    assert.equal(removed.body, "");
    assert.deepEqual(await rowsOf(), []);
    assert.equal((await send(app, "DELETE", put("trip", "interpret"), asSession(s))).statusCode, 204, "removing what is not there is not an error");
    const history = await historyOf();
    assert.deepEqual(history.map((h) => [h.scope, h.scope_id, h.task, h.runner, h.model]), [
      ["trip", tripId, "interpret", "claude", "claude-sonnet-5-5"],
      ["trip", tripId, "interpret", "openrouter", "anthropic/claude-haiku-5.5"],
      ["trip", tripId, "interpret", null, null],
    ], "one history row per accepted change; the removal of nothing leaves none");
    assert.ok(history.every((h) => h.changed_by === sha256(`owner:${s.ownerId}`)));
  });

  test("an account's chain is stored as scope 'user', served as 'account', and beats the trip's on the account page", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    assert.equal((await send(app, "PUT", put("trip", "interpret"), asSession(s), { chain: [HAIKU] })).statusCode, 200);
    const saved = await send(app, "PUT", put("account", "interpret"), asSession(s), { chain: [LUNA, SONNET] });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.deepEqual((await rowsOf("user")).map((r) => [r.scope, r.scope_id, r.task]), [["user", userId, "interpret"]]);
    const body = (await send(app, "GET", URLS().account, asSession(s))).json() as ScopeBody;
    assert.deepEqual([body.scope, body.id, body.label], ["account", userId, "Dana"]);
    assert.equal(fnOf(body, "interpret").source, "account");
    assert.deepEqual(fnOf(body, "interpret").chain, [LUNA, SONNET]);
    // The trip level differs per trip, so the account page lists the trips that have their own chain instead of folding them in.
    assert.deepEqual(body.trips, [{ tripId, label: `f3b-main-${suffix}`, task: "interpret", taskLabel: "Interview: understand an answer", chain: [HAIKU] }]);
    assert.equal((await send(app, "DELETE", put("account", "interpret"), asSession(s))).statusCode, 204);
    const after = (await send(app, "GET", URLS().account, asSession(s))).json() as ScopeBody;
    assert.equal(fnOf(after, "interpret").source, "unknown", "back to the next one down: nothing global, nothing reported");
    assert.equal(fnOf(after, "interpret").own, null);
    assert.equal((fnOf((await send(app, "GET", URLS().trip, asSession(s))).json() as ScopeBody, "interpret")).source, "trip", "the trip's own chain is untouched");
  });

  test("source is worked out from the database: the scope's own, then the global chain, then what the relay reports, then none", async () => {
    const app = appOnce({ provider: "claude", model: "claude-sonnet-5-5" });
    const s = await freshOwner(app, "dror");
    const GLOBAL = { runner: "openrouter", model: "vendor/global" };
    await pool.query("INSERT INTO control_plane.model_task_settings(task, runner, model, fallbacks, changed_by) VALUES ('extract_intake', $1, $2, '[]'::jsonb, $3)", [GLOBAL.runner, GLOBAL.model, sha256("owner:x")]);
    await writeRuntimeReport(pool, "relay", { providers: {}, tasks: { read_image: { runner: "claude", model: "env-model", fallbacks: [], source: "environment" } } } as never);
    await send(app, "PUT", put("trip", "interpret"), asSession(s), { chain: [SONNET] });
    const trip = (await send(app, "GET", URLS().trip, asSession(s))).json() as ScopeBody;
    const sources = Object.fromEntries(trip.functions.map((f) => [f.task, f.source]));
    assert.equal(sources.interpret, "trip");
    assert.equal(sources.extract_intake, "global");
    assert.deepEqual(fnOf(trip, "extract_intake").chain, [GLOBAL]);
    assert.equal(fnOf(trip, "extract_intake").own, null);
    assert.equal(sources.read_image, "environment");
    assert.deepEqual(fnOf(trip, "read_image").chain, [{ runner: "claude", model: "env-model" }]);
    assert.equal(sources.extract_itinerary, "none", "the relay has reported and names nothing for it");
    assert.equal(sources.plan_review, "environment");
    assert.deepEqual(fnOf(trip, "plan_review").chain, [{ runner: "claude", model: "claude-sonnet-5-5" }]);
    // On the account page the trip's own chain is not folded in: interpret reads as the global level (here: nothing reported).
    const account = (await send(app, "GET", URLS().account, asSession(s))).json() as ScopeBody;
    assert.equal(fnOf(account, "interpret").source, "none");
    assert.equal(fnOf(account, "extract_intake").source, "global");
  });

  test("what each scope can edit: only the relay's five, the group judge not for an account, and why", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const trip = (await send(app, "GET", URLS().trip, asSession(s))).json() as ScopeBody;
    const account = (await send(app, "GET", URLS().account, asSession(s))).json() as ScopeBody;
    assert.deepEqual(trip.functions.filter((f) => f.editable).map((f) => f.task), ["interpret", "extract_intake", "extract_itinerary", "read_image", "group_judge"]);
    assert.deepEqual(account.functions.filter((f) => f.editable).map((f) => f.task), ["interpret", "extract_intake", "extract_itinerary", "read_image"]);
    assert.match(fnOf(account, "group_judge").reason!, /does not know/i);
    assert.equal(fnOf(trip, "group_judge").reason, undefined, "an editable row carries no reason");
    for (const body of [trip, account]) {
      for (const task of ["plan_review", "companion", "companion_delegation"]) {
        const fn = fnOf(body, task);
        assert.equal(fn.editable, false, task);
        assert.ok(fn.reason && fn.reason.length > 10, `${task} says why`);
        assert.deepEqual(fn.allowedRunners, []);
      }
    }
    assert.equal(fnOf(trip, "group_judge").maxChain, 2, "the editor is told the group judge's shorter limit");
    assert.deepEqual(fnOf(trip, "read_image").allowedRunners, [...ATTACHMENT_RUNNERS], "a functionality's own runner list, as the global save has it");
    assert.ok(trip.runners.some((r) => r.id === "claude") && trip.recommended.length > 0, "the catalogue the editor needs is in the read");
    assert.match(fnOf(trip, "extract_itinerary").note ?? "", /interview service/i);
  });

  // ── What a write refuses ───────────────────────────────────────────────────────

  test("AC-F3-3: a chain a global save would refuse is refused with the same closed word, and nothing is stored", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const global = async (task: string, chain: unknown) => (await send(app, "PUT", `/v1/owner/models/functions/${task}`, asSession(s), { chain }));
    const cases: Array<[string, unknown, string]> = [
      ["interpret", [], "empty"], ["interpret", "x", "empty"],
      ["interpret", [SONNET, LUNA, HAIKU, { runner: "hermes", model: "p1" }, { runner: "claude", model: "haiku" }], "too_long"],
      ["group_judge", [SONNET, LUNA, HAIKU], "too_long"],
      ["interpret", [{ runner: "gemini", model: "g" }], "unknown_runner"],
      ["read_image", [{ runner: "codex", model: "gpt-6-luna" }], "unknown_runner"],
      ["interpret", [{ runner: "claude", model: "a b" }], "bad_model"],
      ["interpret", [{ runner: "hermes", model: "../escape" }], "bad_model"],
      ["interpret", [{ runner: "openrouter", model: "openrouter/auto" }], "forbidden_model"],
      ["interpret", [SONNET, SONNET], "duplicate_entry"],
    ];
    for (const [task, chain, reason] of cases) {
      const expected = { error: "INVALID_REQUEST", reason };
      const viaGlobal = await global(task, chain);
      assert.deepEqual(viaGlobal.json(), expected, `the global save says ${reason}: ${JSON.stringify(chain)}`);
      for (const scope of ["trip", "account"] as const) {
        if (scope === "account" && task === "group_judge") continue;
        const response = await send(app, "PUT", put(scope, task), asSession(s), { chain });
        assert.equal(response.statusCode, 400, `${scope} ${task} ${JSON.stringify(chain)} -> ${response.body}`);
        assert.deepEqual(response.json(), expected, `${scope} ${task}`);
      }
    }
    assert.equal((await send(app, "PUT", put("trip", "interpret"), asSession(s), {})).statusCode, 400, "no chain at all");
    assert.equal((await send(app, "PUT", put("trip", "interpret"), asSession(s), [SONNET])).statusCode, 400, "a bare array is not a body");
    assert.deepEqual(await rowsOf(), []);
    assert.deepEqual(await historyOf(), []);
    // A model that looks like a key is refused by both, by the one shared check. Built at runtime: the literal would read as a real key to a scanner.
    const keylike = [{ runner: "openrouter", model: `vendor/${["sk", "abcdefghijklmnop"].join("-")}` }];
    const globalKey = await global("interpret", keylike);
    assert.deepEqual([globalKey.statusCode, globalKey.json().reason], [400, "bad_model"]);
    const scopedKey = await send(app, "PUT", put("trip", "interpret"), asSession(s), { chain: keylike });
    assert.deepEqual([scopedKey.statusCode, scopedKey.json().reason], [400, "bad_model"]);
    const asFallback = await send(app, "PUT", put("trip", "interpret"), asSession(s), { chain: [{ runner: "claude", model: "claude-sonnet-5-5" }, ...keylike] });
    assert.deepEqual([asFallback.statusCode, asFallback.json().reason], [400, "bad_model"]);
  });

  test("a functionality that cannot be scoped is refused: the group judge for an account, plan review and the companions for both", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const refused = [["account", "group_judge"], ["trip", "plan_review"], ["account", "plan_review"], ["trip", "companion"], ["account", "companion_delegation"]] as const;
    for (const [scope, task] of refused) {
      const response = await send(app, "PUT", put(scope, task), asSession(s), { chain: [SONNET] });
      assert.deepEqual([response.statusCode, response.json()], [400, { error: "INVALID_REQUEST", reason: "not_editable" }], `${scope} ${task}`);
    }
    // The removal of a functionality that has no chain to remove is refused as the global removal refuses it, not answered with a quiet 204.
    for (const [scope, task] of [["trip", "plan_review"], ["account", "companion"], ["trip", "interview_agent"]] as const) {
      const response = await send(app, "DELETE", put(scope, task), asSession(s));
      assert.deepEqual([response.statusCode, response.json()], [400, { error: "INVALID_REQUEST", reason: "not_editable" }], `${scope} ${task}`);
    }
    assert.equal((await send(app, "PUT", put("trip", "group_judge"), asSession(s), { chain: [{ runner: "claude", model: "haiku" }] })).statusCode, 200);
    assert.deepEqual((await rowsOf()).map((r) => `${r.scope}:${r.task}`), ["trip:group_judge"]);
  });

  test("AC-F3-3: an unknown scope word, functionality, trip or account is a 404; so is an id of the wrong shape", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const hdr = asSession(s);
    const base = "/v1/owner/models/bindings";
    const cases: Array<[string, "PUT" | "DELETE", string]> = [
      ["the stored word for an account is not a URL word", "PUT", `${base}/user/${userId}/interpret`],
      ["an unknown scope word", "PUT", `${base}/team/${tripId}/interpret`],
      ["an unknown functionality", "PUT", `${base}/trip/${tripId}/no_such_task`],
      ["an unknown trip", "PUT", `${base}/trip/${id("trip")}/interpret`],
      ["an unknown account", "PUT", `${base}/account/${id("user")}/interpret`],
      ["a trip id under account", "PUT", `${base}/account/${tripId}/interpret`],
      ["a user id under trip", "PUT", `${base}/trip/${userId}/interpret`],
      ["an id of the wrong shape", "PUT", `${base}/trip/not-an-id/interpret`],
      ["an id with a control character", "PUT", `${base}/trip/trip_%00%0a%0d%1fabcdefgh/interpret`],
      ["an unknown trip on removal", "DELETE", `${base}/trip/${id("trip")}/interpret`],
      ["an unknown account on removal", "DELETE", `${base}/account/${id("user")}/interpret`],
      ["an unknown functionality on removal", "DELETE", `${base}/trip/${tripId}/no_such_task`],
      ["an unknown scope word on removal", "DELETE", `${base}/user/${userId}/interpret`],
    ];
    for (const [name, method, url] of cases) {
      const response = await send(app, method, url, hdr, method === "PUT" ? { chain: [SONNET] } : undefined);
      assert.equal(response.statusCode, 404, `${name}: ${response.body}`);
    }
    for (const url of [`${base}/trip/${id("trip")}`, `${base}/account/${id("user")}`, `${base}/trip/not-an-id`, `${base}/account/user_%00%0a%0d%1fabcdefgh`, `${base}/user/${userId}`]) {
      assert.equal((await send(app, "GET", url, hdr)).statusCode, 404, url);
    }
    assert.deepEqual((await send(app, "GET", `${base}/trip/${id("trip")}`, hdr)).json(), { error: "TRIP_NOT_FOUND" });
    assert.deepEqual((await send(app, "GET", `${base}/account/${id("user")}`, hdr)).json(), { error: "ACCOUNT_NOT_FOUND" });
    assert.deepEqual((await send(app, "PUT", `${base}/trip/${tripId}/no_such_task`, hdr, { chain: [SONNET] })).json(), { error: "FUNCTION_NOT_FOUND" });
    assert.deepEqual(await rowsOf(), []);
    assert.equal((await audits("owner.model_binding.set")).length + (await audits("owner.model_binding.cleared")).length, 0, "a refusal is not a change");
  });

  test("a retired trip and a deleted account cannot be given a chain; one they already have can still be read and removed", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const hdr = asSession(s);
    const retiredUrl = (task: string) => `/v1/owner/models/bindings/trip/${retiredTripId}/${task}`;
    assert.equal((await send(app, "PUT", retiredUrl("interpret"), hdr, { chain: [SONNET] })).statusCode, 404, "no new chain for a torn-down trip");
    await pool.query("INSERT INTO control_plane.model_bindings(scope, scope_id, task, runner, model, changed_by) VALUES ('trip', $1, 'interpret', 'claude', 'haiku', $2)", [retiredTripId, sha256("owner:x")]);
    const list = (await send(app, "GET", "/v1/owner/models/bindings", hdr)).json() as ListBody;
    assert.deepEqual(list.bindings.map((b) => [b.id, b.live]), [[retiredTripId, false]], "the chain is listed, so it is not a silent use of the 200");
    const read = (await send(app, "GET", `/v1/owner/models/bindings/trip/${retiredTripId}`, hdr)).json() as ScopeBody;
    assert.equal(read.retired, true);
    assert.ok(read.functions.every((f) => !f.editable), "nothing is editable on a retired trip");
    assert.equal(fnOf(read, "interpret").own?.[0]?.model, "haiku", "but what it has is shown, so it can be removed");
    assert.equal((await send(app, "DELETE", retiredUrl("interpret"), hdr)).statusCode, 204);
    assert.deepEqual(await rowsOf(), []);
    assert.equal((await audits("owner.model_binding.cleared")).length, 1);

    // A deleted account keeps its chains in the table (and in the 200), so the list shows them, without the name the person gave.
    await pool.query("INSERT INTO control_plane.model_bindings(scope, scope_id, task, runner, model, changed_by) VALUES ('user', $1, 'read_image', 'claude', 'haiku', $2)", [userId, sha256("owner:x")]);
    await pool.query("UPDATE control_plane.users SET status = 'deleted' WHERE id = $1", [userId]);
    const gone = (await send(app, "GET", "/v1/owner/models/bindings", hdr)).json() as ListBody;
    assert.deepEqual(gone.bindings.map((b) => [b.scope, b.label, b.live]), [["account", "(deleted account)", false]]);
    assert.ok(!JSON.stringify(gone).includes("Dana"), "the accounts list serves nothing for a deleted account; neither does this");
    assert.equal((await send(app, "DELETE", put("account", "read_image"), hdr)).statusCode, 204, "its chain can still be removed, so it does not hold a place for ever");
    assert.deepEqual(await rowsOf("user"), []);
    assert.equal((await send(app, "PUT", put("account", "interpret"), hdr, { chain: [SONNET] })).statusCode, 404);
    assert.equal((await send(app, "GET", URLS().account, hdr)).statusCode, 404, "the account page does not know a deleted account either");
  });

  // ── The limit ──────────────────────────────────────────────────────────────────

  test("AC-F3-3: the 201st chain is a 409 too_many_bindings and stores nothing; replacing one at the limit is still allowed", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    // 200 rows by SQL (200 PUTs would meet the rate limit first): synthetic functionality names satisfy the table's own checks.
    await pool.query(
      `INSERT INTO control_plane.model_bindings(scope, scope_id, task, runner, model, changed_by)
       SELECT 'trip', $1, 'filler_' || chr(97 + (g / 26)) || chr(97 + (g % 26)), 'claude', 'haiku', $2 FROM generate_series(0, 198) g`,
      [tripId, sha256("owner:x")],
    );
    assert.equal((await send(app, "PUT", put("trip", "interpret"), asSession(s), { chain: [SONNET] })).statusCode, 200, "the 200th");
    assert.equal((await rowsOf()).length, 200);
    const refused = await send(app, "PUT", put("account", "interpret"), asSession(s), { chain: [SONNET] });
    assert.deepEqual([refused.statusCode, refused.json()], [409, { error: "too_many_bindings" }]);
    assert.equal((await rowsOf()).length, 200);
    assert.equal((await rowsOf("user")).length, 0);
    assert.equal((await audits("owner.model_binding.set")).length, 1, "the refused one leaves no audit row");
    // Refusals spend none of the minute's six: eight more refused saves, and eight removals of nothing, then a real write still goes through.
    for (let i = 0; i < 8; i += 1) {
      assert.equal((await send(app, "PUT", put("account", "interpret"), asSession(s), { chain: [SONNET] })).statusCode, 409, `refused save ${i + 1}`);
      assert.equal((await send(app, "DELETE", put("account", "read_image"), asSession(s))).statusCode, 204, `removal of nothing ${i + 1}`);
    }
    assert.equal((await audits("owner.model_binding.cleared")).length, 0);
    assert.equal((await send(app, "PUT", put("trip", "interpret"), asSession(s), { chain: [HAIKU] })).statusCode, 200, "a replacement is not a new chain");
    assert.equal((await send(app, "DELETE", put("trip", "interpret"), asSession(s))).statusCode, 204);
    assert.equal((await send(app, "PUT", put("account", "interpret"), asSession(s), { chain: [SONNET] })).statusCode, 200, "room again after a removal");
  });

  // ── Audit and the rate limit ───────────────────────────────────────────────────

  test("AC-F3-3: one audit row and one history row per accepted write; a removal is audited only when it removed something", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const actKey = await ownerKey(app, s, "act");
    assert.equal((await send(app, "PUT", put("trip", "interpret"), asSession(s), { chain: CHAIN })).statusCode, 200);
    assert.equal((await send(app, "PUT", put("account", "read_image"), onHost({ authorization: `Bearer ${actKey}`, ...json }), { chain: [SONNET] })).statusCode, 200);
    assert.equal((await send(app, "DELETE", put("trip", "interpret"), asSession(s))).statusCode, 204);
    assert.equal((await send(app, "DELETE", put("trip", "interpret"), asSession(s))).statusCode, 204, "nothing left to remove");
    await send(app, "PUT", put("trip", "interpret"), asSession(s), { chain: [] });                       // refused: no row
    const sets = await audits("owner.model_binding.set");
    assert.equal(sets.length, 2);
    assert.deepEqual(sets[0], { target_ref: `trip:${tripId}`, evidence: { via: "session", task: "interpret", entries: 3, chain: "claude:claude-sonnet-5-5,codex:gpt-6-luna,openrouter:anthropic/claude-haiku-5.5" } });
    assert.equal(sets[1]!.target_ref, `account:${userId}`);
    assert.equal(sets[1]!.evidence.via, "key");
    assert.ok(typeof sets[1]!.evidence.keyRef === "string");
    const clears = await audits("owner.model_binding.cleared");
    assert.deepEqual(clears, [{ target_ref: `trip:${tripId}`, evidence: { via: "session", task: "interpret" } }], "the second removal removed nothing, so it is not a change");
    assert.equal((await historyOf()).length, 3, "audit rows and history rows agree: two saves and one removal");
    const actor = await pool.query("SELECT DISTINCT actor_ref FROM control_plane.audit_events WHERE action LIKE 'owner.model_binding.%' AND actor_ref = $1", [`owner:${s.ownerId}`]);
    assert.deepEqual(actor.rows.map((r) => r.actor_ref), [`owner:${s.ownerId}`], "the owner who made the change is the actor");
  });

  test("a model the audit table would refuse as a path or an address (legal for a save) still leaves its audit row", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    let n = 0;
    for (const model of ["a/home/b", "v-10.2.3", "m/Users/x", "vendor/model-192.168.1.5"]) {
      const saved = await send(app, "PUT", put("trip", "interpret"), asSession(s), { chain: [{ runner: "openrouter", model }] });
      assert.equal(saved.statusCode, 200, `${model}: ${saved.body}`);
      n += 1;
      clock += 61_000;
    }
    assert.equal((await audits("owner.model_binding.set")).length, n, "every save has its row");
  });

  test("AC-F3-3: the seventh write in a minute is a 429 and stores nothing; a removal shares the budget; companions and credentials keep their own", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    for (let i = 0; i < 6; i += 1) {
      assert.equal((await send(app, "PUT", put("trip", "interpret"), asSession(s), { chain: [{ runner: "openrouter", model: `vendor/m${i}` }] })).statusCode, 200, `write ${i + 1}`);
    }
    const seventh = await send(app, "PUT", put("trip", "interpret"), asSession(s), { chain: [{ runner: "openrouter", model: "vendor/seventh" }] });
    assert.deepEqual([seventh.statusCode, seventh.json()], [429, { error: "TOO_SOON" }]);
    assert.equal((await rowsOf("trip"))[0]!.model, "vendor/m5");
    assert.equal((await send(app, "DELETE", put("trip", "interpret"), asSession(s))).statusCode, 429, "a removal shares the budget");
    assert.equal((await rowsOf("trip")).length, 1);
    // The companions' save is another budget (and so is a credential's).
    assert.equal((await send(app, "PUT", "/v1/owner/models/companions", asSession(s), { chain: [{ provider: "anthropic", model: "claude-sonnet-5-5" }] })).statusCode, 200, "the companions' own budget");
    clock += 61_000;
    assert.equal((await send(app, "DELETE", put("trip", "interpret"), asSession(s))).statusCode, 204);
    // The other way round: six companion saves leave the scoped budget whole.
    for (let i = 0; i < 6; i += 1) await send(app, "PUT", "/v1/owner/models/companions", asSession(s), { chain: [{ provider: "openrouter", model: `vendor/c${i}` }] });
    assert.equal((await send(app, "PUT", "/v1/owner/models/companions", asSession(s), { chain: [{ provider: "openrouter", model: "vendor/c-over" }] })).statusCode, 429);
    assert.equal((await send(app, "PUT", put("account", "interpret"), asSession(s), { chain: [SONNET] })).statusCode, 200, "the scoped budget is not the companions'");
  });

  // ── The list ───────────────────────────────────────────────────────────────────

  test("the list names every scoped chain by the trip's slug or the account's given name, and says the limit", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const empty = (await send(app, "GET", "/v1/owner/models/bindings", asSession(s))).json() as ListBody;
    assert.deepEqual([empty.bindings, empty.limit], [[], 200]);
    await send(app, "PUT", put("trip", "interpret"), asSession(s), { chain: CHAIN });
    await send(app, "PUT", put("account", "read_image"), asSession(s), { chain: [SONNET] });
    await pool.query("INSERT INTO control_plane.model_bindings(scope, scope_id, task, runner, model, changed_by) VALUES ('trip', $1, 'interpret', 'claude', 'a b c', $2)", [otherTripId, sha256("owner:x")]);
    await pool.query("INSERT INTO control_plane.model_bindings(scope, scope_id, task, runner, model, changed_by) VALUES ('trip', $1, 'not_a_function', 'claude', 'haiku', $2)", [otherTripId, sha256("owner:x")]);
    const body = (await send(app, "GET", "/v1/owner/models/bindings", asSession(s))).json() as ListBody;
    assert.equal(body.bindings.length, 3, "a row for a functionality that does not exist is not listed");
    const by = (scope: string, bid: string, task: string) => body.bindings.find((b) => b.scope === scope && b.id === bid && b.task === task)!;
    assert.deepEqual(
      { ...by("trip", tripId, "interpret"), changedAt: "x" },
      { scope: "trip", id: tripId, label: `f3b-main-${suffix}`, task: "interpret", taskLabel: "Interview: understand an answer", chain: CHAIN, changedAt: "x", live: true },
    );
    assert.deepEqual([by("account", userId, "read_image").label, by("account", userId, "read_image").live], ["Dana", true]);
    assert.deepEqual(by("trip", otherTripId, "interpret").chain, [{ runner: "claude", model: "unreadable" }], "a stored model that is not shaped like one is shown as a placeholder");
    // The scope-level read shows it the same way.
    const trip = (await send(app, "GET", `/v1/owner/models/bindings/trip/${otherTripId}`, asSession(s))).json() as ScopeBody;
    assert.deepEqual(fnOf(trip, "interpret").own, [{ runner: "claude", model: "unreadable" }]);
  });

  // ── Nothing that is not the owner's own reaches a response, a log or an audit row ──

  test("no response, log line or audit row carries a companion profile name or an account's display name; each read is audited as a models read", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const readKey = await ownerKey(app, s, "read");
    await pool.query("INSERT INTO control_plane.companion_model_states (profile, trip_id, status, chain, read_at) VALUES ($1, $2, 'ok', $3::jsonb, now())", [MARK_PROFILE, tripId, JSON.stringify([{ provider: "anthropic", model: "claude-sonnet-5-5" }])]);
    await send(app, "PUT", put("trip", "interpret"), asSession(s), { chain: CHAIN });
    await send(app, "PUT", put("account", "interpret"), asSession(s), { chain: [SONNET] });
    for (const url of ["/v1/owner/models/bindings", URLS().trip, URLS().account, `/v1/owner/models/bindings/trip/${otherTripId}`]) {
      assert.equal((await send(app, "GET", url, onHost({ authorization: `Bearer ${readKey}` }))).statusCode, 200, url);
    }
    // Refusals and errors too: a 400, a 404 and a limit hit.
    await send(app, "PUT", put("trip", "interpret"), asSession(s), { chain: [{ runner: "claude", model: MARK_PROFILE + " bad" }] });
    await send(app, "PUT", `/v1/owner/models/bindings/trip/${id("trip")}/interpret`, asSession(s), { chain: [SONNET] });
    await send(app, "DELETE", put("trip", "interpret"), asSession(s));
    const everything = [
      ...bodies, ...logLines,
      JSON.stringify((await pool.query("SELECT * FROM control_plane.audit_events WHERE actor_ref = $1", [`owner:${s.ownerId}`])).rows),
      JSON.stringify((await pool.query("SELECT * FROM control_plane.model_binding_history WHERE scope_id = ANY($1::text[])", [[tripId, otherTripId, userId]])).rows),
    ].join("\n");
    assert.ok(!/profmark-companion/i.test(everything), "the companion's profile name never leaves the database");
    assert.ok(!everything.includes(MARK_NAME), "an account's display name is not served: only the name the person chose");
    assert.ok(everything.includes("Dana"), "the given name is");
    const reads = await audits("owner.read.models");
    assert.ok(reads.some((r) => r.target_ref === "bindings"));
    assert.ok(reads.some((r) => r.target_ref === `bindings:trip:${tripId}`));
    assert.ok(reads.some((r) => r.target_ref === `bindings:account:${userId}`));
  });
});
