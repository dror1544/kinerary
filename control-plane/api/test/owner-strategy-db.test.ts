/**
 * Owner dashboard F4 (docs/specs/sprint-10/x-owner-f4-strategy-profiles.md, "Owner API"): strategy profiles and limits over the owner API.
 * AC-F4-6 a read key, an organizer session, the agent key, the admin key and an anonymous caller are refused on every mutation and nothing is stored.
 * Every refusal and every no-op leaves the minute's six saves whole. Each accepted mutation leaves one audit row and one history row. The account page
 * says where each limit comes from (the person's own over the profile's, one switched off) and this period's use, and never another person's.
 *
 * THE MARKER. Every display name in this file contains `PROFMARK`: the sweep at the end looks for it everywhere it must not be.
 * Test key literals are built at run time: a source literal that looks like a key is refused by the host's push protection.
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
import type { OwnerDependencies } from "../src/owner-routes.js";
import { LIMIT_PERIODS, LIMIT_SERVICES, LIMIT_UNITS, recordLimitEvent, saveProfile, setAccountLimits, setAccountProfile, type ProfileDocument, type StrategyLimit } from "../src/strategy-profiles.js";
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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type J = any;
let pool: pg.Pool;
let clock = 1_800_000_000_000; // 2027-01-15T08:00:00Z
const logLines: string[] = [];
const bodies: string[] = [];
const apps: Array<ReturnType<typeof buildApp>> = [];
function appOnce() {
  const owner: OwnerDependencies = { db: pool, origin: ORIGIN, host: HOST, secureCookies: true, sessionTtlSeconds: 3600, log: (line) => logLines.push(line), now: () => clock };
  const app = buildApp(profile, { owner, log: (line: string) => logLines.push(line) });
  apps.push(app);
  return app;
}
type App = ReturnType<typeof appOnce>;
const onHost = (extra: Record<string, string> = {}) => ({ host: HOST, "x-kinerary-owner-vhost": "1", ...extra });
const json = { "content-type": "application/json" };

interface Session { ownerId: string; cookies: string; csrf: string }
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
/** Every request and its answer, for the transcript the boundary reviewer reads: STRATEGY_TRANSCRIPT=1 prints it. */
const transcript: string[] = [];
async function send(app: App, method: "GET" | "POST" | "PUT" | "DELETE", url: string, headers: Record<string, string>, payload?: unknown) {
  const sent = { ...headers };
  if (payload === undefined) delete sent["content-type"];
  const response = await app.inject({ method, url, headers: sent, ...(payload !== undefined ? { payload: payload as object } : {}) });
  bodies.push(response.body);
  if (process.env.STRATEGY_TRANSCRIPT === "1") {
    const shown = Object.entries(sent).filter(([name]) => ["host", "x-kinerary-owner-vhost", "origin"].includes(name)).map(([name, value]) => `${name}: ${value}`);
    const cookies = sent.cookie ?? "";
    const csrfCookie = /kit_owner_csrf=([^;]*)/.exec(cookies)?.[1];
    const credential = sent.authorization ? "authorization: Bearer <redacted owner key>"
      : sent["x-api-key"] ? "x-api-key: <the agent key>"
      : cookies.includes("kit_owner_session=") ? `cookie: <owner session>; x-csrf-token: ${sent["x-csrf-token"] === undefined ? "absent" : csrfCookie !== undefined && decodeURIComponent(csrfCookie) === sent["x-csrf-token"] ? "matches the cookie" : "wrong"}`
      : cookies ? "cookie: <an organizer session, not an owner's>" : "no credential";
    transcript.push(`> ${method} ${url} [${[...shown, credential].join("; ")}]${payload !== undefined ? ` body=${JSON.stringify(payload)}` : ""}\n< ${response.statusCode} ${response.body.slice(0, 600)}`);
  }
  return response;
}

const WHO = sha256("owner:seed");
const SONNET = { runner: "claude", model: "claude-sonnet-5-5" };
const LUNA = { runner: "codex", model: "gpt-6-luna" };
const HAIKU = { runner: "openrouter", model: "anthropic/claude-haiku-5.5" };
const MARK_NAME = `PROFMARK-name-${suffix}`;
const stop = (over: Partial<StrategyLimit> = {}): StrategyLimit => ({ service: "all", subject: "user", unit: "tokens", period: "day", amount: 1000, atLimit: "stop", ...over });
const doc = (over: Partial<ProfileDocument> = {}): ProfileDocument => ({ name: `P${randomBytes(4).toString("hex")}`, isDefault: false, unpricedUsdPerMillion: null, chains: {}, limits: [], ...over });
/** A profile body as the API takes it: chains as arrays of entries, all five keys present. */
const body = (over: Record<string, unknown> = {}): J => ({ name: `B${randomBytes(4).toString("hex")}`, isDefault: false, unpricedUsdPerMillion: null, chains: {}, limits: [], ...over });
const wire = (over: Record<string, unknown> = {}) => ({ service: "all", subject: "user", unit: "tokens", period: "day", amount: 1000, atLimit: "stop", ...over });

interface Use { at: Date; service?: string; trip?: string | null; user?: string | null; in?: number | null; out?: number | null; total?: number | null; cost?: number | null; calls?: number }
async function used(row: Use): Promise<void> {
  await pool.query(
    `INSERT INTO control_plane.model_usage_events (id, occurred_at, trip_id, user_id, service, provider, model, input_tokens, output_tokens, total_tokens, outcome, calls, reported_cost_usd, cost_source)
     VALUES ($1, $2, $3, $4, $5, 'nobody', 'unpriced-model', $6, $7, $8, 'ok', $9, $10, $11)`,
    [`usg_${randomBytes(12).toString("hex")}`, row.at, row.trip ?? null, row.user ?? null, row.service ?? "relay.interpret", row.in ?? null, row.out ?? null, row.total ?? null, row.calls ?? 1,
      row.cost ?? null, row.cost != null ? "reported" : null],
  );
}
const hoursAgo = (hours: number) => new Date(clock - hours * 3_600_000);
async function enforcementRow(over: { enabled?: boolean; ledgerOn?: boolean; checkedAgoMs?: number; error?: string | null; errorAgoMs?: number } = {}) {
  await pool.query("DELETE FROM control_plane.limit_enforcement_state");
  await pool.query(
    "INSERT INTO control_plane.limit_enforcement_state (process, checked_at, enabled, ledger_on, last_error, last_error_at) VALUES ('relay', $1, $2, $3, $4, $5)",
    [new Date(clock - (over.checkedAgoMs ?? 5_000)), over.enabled ?? true, over.ledgerOn ?? true, over.error ?? null, over.error ? new Date(clock - (over.errorAgoMs ?? 10_000)) : null],
  );
}

describe("owner dashboard F4: strategy profiles and limits over the owner API", { skip: skip ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  let userId: string; let otherUserId: string; let tripId: string; let otherTripId: string; let retiredTripId: string; let deletedUserId: string;
  const audits = async (action: string) => (await pool.query<{ target_ref: string; evidence: J }>(
    "SELECT target_ref, evidence FROM control_plane.audit_events WHERE action = $1 AND actor_ref = $2 ORDER BY occurred_at, id", [action, `owner:${lastOwner}`])).rows;
  const strategyAudits = async () => (await pool.query<{ action: string }>(
    "SELECT action FROM control_plane.audit_events WHERE (action LIKE 'owner.strategy_profile.%' OR action LIKE 'owner.account_strategy.%' OR action LIKE 'owner.account_limits.%') AND actor_ref = $1", [`owner:${lastOwner}`])).rows;
  const profileRows = async () => (await pool.query<{ id: string; name: string }>("SELECT id, name FROM control_plane.strategy_profiles ORDER BY name")).rows;
  const assignments = async () => (await pool.query<{ user_id: string; profile_id: string }>("SELECT user_id, profile_id FROM control_plane.account_strategy ORDER BY user_id")).rows;
  const ownLimits = async () => (await pool.query("SELECT * FROM control_plane.strategy_limits WHERE owner_kind = 'user'")).rows;
  const historyCount = async () => ((await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM control_plane.strategy_history")).rows[0]!.n);
  const seed = async (over: Partial<ProfileDocument> = {}) => saveProfile(pool, null, doc(over), WHO);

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
    if (process.env.STRATEGY_TRANSCRIPT === "1") process.stderr.write(`\n===== TRANSCRIPT =====\n${transcript.join("\n\n")}\n===== END =====\n`);
  });
  beforeEach(async () => {
    await pool.query("DELETE FROM control_plane.owner_accounts");
    await pool.query("DELETE FROM control_plane.account_strategy");
    await pool.query("DELETE FROM control_plane.strategy_limits");
    await pool.query("DELETE FROM control_plane.strategy_profiles");
    await pool.query("DELETE FROM control_plane.limit_events");
    await pool.query("DELETE FROM control_plane.limit_enforcement_state");
    await pool.query("DELETE FROM control_plane.model_usage_events");
    await pool.query("DELETE FROM control_plane.trip_memberships");
    await pool.query("DELETE FROM control_plane.users WHERE id LIKE $1", [`user_${suffix}%`]);
    await pool.query("DELETE FROM control_plane.trips WHERE slug LIKE '%f4b-%'");
    tripId = id("trip"); otherTripId = id("trip"); retiredTripId = id("trip"); userId = id("user"); otherUserId = id("user"); deletedUserId = id("user");
    await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state, title) VALUES ($1, $2, 'active', 't')", [tripId, `f4b-main-${suffix}`]);
    await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state, title) VALUES ($1, $2, 'active', 't')", [otherTripId, `f4b-other-${suffix}`]);
    await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state, title) VALUES ($1, $2, 'sealed', 't')", [retiredTripId, `retired-f4b-${suffix}`]);
    // `display_name` is what an account creator wrote (for an email account, the address's local part): it is never served.
    await pool.query("INSERT INTO control_plane.users(id, status, display_name, given_name) VALUES ($1, 'active', $2, 'Dana')", [userId, MARK_NAME]);
    await pool.query("INSERT INTO control_plane.users(id, status, display_name, given_name) VALUES ($1, 'active', $2, 'Eli')", [otherUserId, MARK_NAME]);
    await pool.query("INSERT INTO control_plane.users(id, status, display_name, given_name) VALUES ($1, 'deleted', $2, 'Gone')", [deletedUserId, MARK_NAME]);
    await pool.query("INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1, $2, $3, 'owner', 'active')", [id("memb"), tripId, userId]);
    await pool.query("INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1, $2, $3, 'owner', 'active')", [id("memb"), otherTripId, otherUserId]);
    clock += 120_000;
  });

  const URL_PROFILES = "/v1/owner/strategy/profiles";
  const urlAccount = (account = userId) => `/v1/owner/strategy/accounts/${account}`;
  const urlTrip = (trip = tripId) => `/v1/owner/strategy/trips/${trip}`;

  // ── Who may do what ────────────────────────────────────────────────────────────

  test("AC-F4-6: every mutation is for a session with CSRF and Origin, or an act key; every other caller is refused and nothing is stored", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const readKey = await ownerKey(app, s, "read");
    const actKey = await ownerKey(app, s, "act");
    const seeded = await seed({ name: "Seeded" });
    const spare = await seed({ name: "Spare" });
    const baseline = await historyCount();
    const routes: Array<[string, "POST" | "PUT" | "DELETE", string, unknown]> = [
      ["create", "POST", URL_PROFILES, body()],
      ["replace", "PUT", `${URL_PROFILES}/${seeded}`, body({ name: "Renamed" })],
      ["delete", "DELETE", `${URL_PROFILES}/${spare}`, undefined],
      ["assign", "PUT", `${urlAccount()}/profile`, { profileId: seeded }],
      ["limits", "PUT", `${urlAccount()}/limits`, { limits: [wire()] }],
    ];
    const unknown = await app.inject({ method: "PUT", url: "/v1/owner/no-such-route", headers: { host: "organizer.example.test", ...json }, payload: {} });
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
      for (const [what, method, url, payload] of routes) {
        const response = await send(app, method, url, headers, payload);
        assert.equal(response.statusCode, status, `${name}: ${what} -> ${response.body}`);
        if (error) assert.equal((response.json() as { error: string }).error, error, `${name}: ${what}`);
      }
    }
    assert.deepEqual((await profileRows()).map((r) => r.name), ["Seeded", "Spare"], "nothing created, renamed or deleted");
    assert.deepEqual(await assignments(), []);
    assert.deepEqual(await ownLimits(), []);
    assert.equal(await historyCount(), baseline, "no history row");
    assert.deepEqual(await strategyAudits(), [], "a refused caller leaves no strategy row");

    // The two callers that may.
    const created = await send(app, "POST", URL_PROFILES, onHost({ authorization: `Bearer ${actKey}`, ...json }), body({ name: "ByKey" }));
    assert.equal(created.statusCode, 201, created.body);
    assert.equal((await send(app, "PUT", `${urlAccount()}/profile`, asSession(s), { profileId: seeded })).statusCode, 200);
    assert.equal((await send(app, "PUT", `${urlAccount()}/limits`, onHost({ authorization: `Bearer ${actKey}`, ...json }), { limits: [wire()] })).statusCode, 200);
    assert.equal((await send(app, "DELETE", `${URL_PROFILES}/${spare}`, onHost({ authorization: `Bearer ${actKey}` }))).statusCode, 204);
    assert.equal((await send(app, "PUT", `${URL_PROFILES}/${seeded}`, asSession(s), body({ name: "Renamed" }))).statusCode, 200);
  });

  test("the reads need an owner: another host, no credential, an organizer and the agent key get nothing; a read key may read", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const readKey = await ownerKey(app, s, "read");
    for (const url of [URL_PROFILES, urlAccount(), urlTrip(), "/v1/owner/strategy/events"]) {
      assert.equal((await send(app, "GET", url, { host: "organizer.example.test" })).statusCode, 404, url);
      assert.equal((await send(app, "GET", url, onHost())).statusCode, 401, url);
      assert.equal((await send(app, "GET", url, onHost({ cookie: "kit_session=an-organizer-session" }))).statusCode, 401, url);
      assert.equal((await send(app, "GET", url, onHost({ "x-api-key": "the-agent-key" }))).statusCode, 401, url);
      assert.equal((await send(app, "GET", url, onHost({ authorization: "Bearer not-an-owner-key" }))).statusCode, 401, url);
      assert.equal((await send(app, "GET", url, onHost({ authorization: `Bearer ${readKey}` }))).statusCode, 200, url);
      assert.equal((await send(app, "GET", url, asSession(s))).statusCode, 200, url);
    }
  });

  // ── Save, read, delete ─────────────────────────────────────────────────────────

  test("a profile is created, read back whole, replaced, made the default and deleted; each change has one audit row and one history row", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const hdr = asSession(s);
    const empty = (await send(app, "GET", URL_PROFILES, hdr)).json() as J;
    assert.deepEqual([empty.profiles, empty.events, empty.caps], [[], [], { maxProfiles: 20, maxLimits: 40 }]);
    assert.deepEqual(empty.services, ["all", "relay.interpret", "relay.extract", "relay.vision", "relay.judge", "companion"]);
    assert.deepEqual(empty.units, ["tokens", "cost"]);
    assert.deepEqual(empty.periods, ["day", "month"]);
    assert.deepEqual(empty.functions.map((f: J) => f.task), ["interpret", "extract_intake", "extract_itinerary", "read_image", "group_judge"], "only the editable functionalities");
    assert.equal(empty.functions.find((f: J) => f.task === "group_judge").maxChain, 2);
    assert.deepEqual(empty.functions.find((f: J) => f.task === "read_image").allowedRunners.includes("codex"), false, "read_image: runners that can take a file");
    assert.ok(empty.runners.some((r: J) => r.id === "claude") && empty.recommended.length > 0);

    const limits = [
      wire(),
      wire({ service: "relay.extract", subject: "trip", unit: "cost", period: "month", amount: 2.5, atLimit: "switch", switchChain: [HAIKU, SONNET], stopAmount: 5 }),
    ];
    const created = await send(app, "POST", URL_PROFILES, hdr, body({ name: "Free", isDefault: true, unpricedUsdPerMillion: 15, chains: { interpret: [SONNET, LUNA] }, limits }));
    assert.equal(created.statusCode, 201, created.body);
    const first = (created.json() as J).profile;
    assert.match(first.id, /^prof_[a-f0-9]{24}$/);
    assert.deepEqual(
      { ...first, id: "x", changedAt: "x" },
      { id: "x", name: "Free", isDefault: true, unpricedUsdPerMillion: 15, chains: { interpret: [SONNET, LUNA] }, limits: limits.map((l) => ({ ...l })), assignedAccounts: 0, changedAt: "x" },
    );
    const second = (await send(app, "POST", URL_PROFILES, hdr, body({ name: "Paid", isDefault: true }))).json().profile;
    const read = (await send(app, "GET", URL_PROFILES, hdr)).json() as J;
    assert.deepEqual(read.profiles.map((p: J) => [p.name, p.isDefault]), [["Free", false], ["Paid", true]], "one default: the second took it");

    const replaced = await send(app, "PUT", `${URL_PROFILES}/${first.id}`, hdr, body({ name: "Free tier", limits: [wire({ amount: 2000 })] }));
    assert.equal(replaced.statusCode, 200, replaced.body);
    assert.deepEqual([replaced.json().profile.name, replaced.json().profile.limits.length, replaced.json().profile.chains], ["Free tier", 1, {}], "a replacement is whole");

    // Clock moves on: every mutation so far shares the minute's six.
    clock += 61_000;
    assert.equal((await send(app, "DELETE", `${URL_PROFILES}/${second.id}`, hdr)).statusCode, 204);
    assert.deepEqual((await profileRows()).map((r) => r.name), ["Free tier"]);

    const saves = await audits("owner.strategy_profile.saved");
    assert.equal(saves.length, 3);
    assert.deepEqual(saves[0], { target_ref: `profile:${first.id}`, evidence: { via: "session", created: true, name: "Free", isDefault: true, limits: 2, chains: 1, chain: "interpret=claude:claude-sonnet-5-5>codex:gpt-6-luna" } });
    assert.equal(saves[2]!.evidence.created, false);
    assert.deepEqual(await audits("owner.strategy_profile.deleted"), [{ target_ref: `profile:${second.id}`, evidence: { via: "session", name: "Paid" } }]);
    const history = await pool.query<{ what: string; subject_id: string; document: J; changed_by: string }>("SELECT what, subject_id, document, changed_by FROM control_plane.strategy_history WHERE subject_id = ANY($1::text[]) ORDER BY changed_at, id", [[first.id, second.id]]);
    assert.deepEqual(history.rows.map((r) => [r.what, r.subject_id, r.document === null]), [["profile", first.id, false], ["profile", second.id, false], ["profile", first.id, false], ["profile", second.id, true]], "two creations, a replacement, a deletion (its document is null)");
    assert.ok(history.rows.every((r) => r.changed_by === sha256(`owner:${s.ownerId}`)));
  });

  test("a profile is read from the store the way the relay reads it: a chain nobody could build is shown as unreadable, never as stored", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const profileId = await seed({ name: "Odd", chains: { interpret: { runner: "claude", model: "a b c" } } });
    await pool.query("UPDATE control_plane.strategy_profile_chains SET model = 'a b c' WHERE profile_id = $1", [profileId]);
    const read = (await send(app, "GET", URL_PROFILES, asSession(s))).json() as J;
    assert.deepEqual(read.profiles[0].chains.interpret, [{ runner: "claude", model: "unreadable" }]);
  });

  // ── What a write refuses ───────────────────────────────────────────────────────

  const keylike = () => `vendor/${["sk", "abcdefghijklmnop"].join("-")}`;
  const refusals = (): Array<[string, J, string]> => [
    ["a body that is not an object", [], "bad_body"],
    ["an unknown key in the body", { ...body(), extra: 1 }, "unknown_key"],
    ["a missing key", (() => { const b = body(); delete b.limits; return b; })(), "missing_key"],
    ["a name with a slash", body({ name: "a/b" }), "bad_name"],
    ["an empty name", body({ name: "" }), "bad_name"],
    ["a name that is not a string", body({ name: 5 }), "bad_name"],
    ["isDefault as a string", body({ isDefault: "true" }), "bad_default"],
    ["a ceiling of zero", body({ unpricedUsdPerMillion: 0 }), "bad_ceiling"],
    ["a ceiling as a string", body({ unpricedUsdPerMillion: "15" }), "bad_ceiling"],
    ["a ceiling above the bound", body({ unpricedUsdPerMillion: 10_001 }), "bad_ceiling"],
    ["chains as an array", body({ chains: [] }), "bad_chains"],
    ["a chain for a functionality that has none", body({ chains: { plan_review: [SONNET] } }), "bad_task"],
    ["an empty chain", body({ chains: { interpret: [] } }), "empty"],
    ["a chain with an unknown runner", body({ chains: { interpret: [{ runner: "gemini", model: "g" }] } }), "unknown_runner"],
    ["a chain over the judge's two entries", body({ chains: { group_judge: [SONNET, LUNA, HAIKU] } }), "too_long"],
    ["a key-shaped model in a chain", body({ chains: { interpret: [{ runner: "openrouter", model: keylike() }] } }), "bad_model"],
    ["a key-shaped model in a fallback", body({ chains: { interpret: [SONNET, { runner: "openrouter", model: keylike() }] } }), "bad_model"],
    ["a forbidden model", body({ chains: { interpret: [{ runner: "openrouter", model: "openrouter/auto" }] } }), "forbidden_model"],
    ["limits as an object", body({ limits: {} }), "bad_limits"],
    ["a limit that is not an object", body({ limits: [1] }), "bad_limit"],
    ["a limit with an unknown key", body({ limits: [{ ...wire(), note: "x" }] }), "unknown_key"],
    ["an unknown service", body({ limits: [wire({ service: "relay.other" })] }), "bad_service"],
    ["an unknown subject", body({ limits: [wire({ subject: "team" })] }), "bad_subject"],
    ["an unknown unit", body({ limits: [wire({ unit: "calls" })] }), "bad_unit"],
    ["an unknown period", body({ limits: [wire({ period: "week" })] }), "bad_period"],
    ["an amount as a string", body({ limits: [wire({ amount: "1000" })] }), "bad_amount"],
    ["an amount of zero", body({ limits: [wire({ amount: 0 })] }), "bad_amount"],
    ["a negative amount", body({ limits: [wire({ amount: -5 })] }), "bad_amount"],
    ["a fractional token amount", body({ limits: [wire({ amount: 10.5 })] }), "bad_amount"],
    ["an amount above the bound", body({ limits: [wire({ amount: 1e13 })] }), "bad_amount"],
    ["no amount on a profile's limit", body({ limits: [wire({ amount: null })] }), "bad_amount"],
    ["an unknown action", body({ limits: [wire({ atLimit: "warn" })] }), "bad_at_limit"],
    ["a chain on a stop limit", body({ limits: [wire({ switchChain: [HAIKU] })] }), "bad_stop_limit"],
    ["a stop amount on a stop limit", body({ limits: [wire({ stopAmount: 2000 })] }), "bad_stop_limit"],
    ["a switch with no chain", body({ limits: [wire({ atLimit: "switch" })] }), "switch_needs_chain"],
    ["a switch chain that is empty", body({ limits: [wire({ atLimit: "switch", switchChain: [] })] }), "empty"],
    ["a key-shaped model in a switch chain", body({ limits: [wire({ atLimit: "switch", switchChain: [{ runner: "openrouter", model: keylike() }] })] }), "bad_model"],
    ["a switch chain for the vision service with a runner that cannot read a file", body({ limits: [wire({ service: "relay.vision", atLimit: "switch", switchChain: [LUNA] })] }), "unknown_runner"],
    ["a switch on the group judge (it is never switched, F4-8)", body({ limits: [wire({ service: "relay.judge", subject: "trip", atLimit: "switch", switchChain: [SONNET] })] }), "judge_cannot_switch"],
    ["a switch chain on `all` that read_image cannot take (a runner that cannot read a file)", body({ limits: [wire({ atLimit: "switch", switchChain: [LUNA] })] }), "unknown_runner"],
    ["a stop amount not above the amount", body({ limits: [wire({ atLimit: "switch", switchChain: [HAIKU], stopAmount: 1000 })] }), "bad_stop_amount"],
    ["a stop amount as a string", body({ limits: [wire({ atLimit: "switch", switchChain: [HAIKU], stopAmount: "2000" })] }), "bad_stop_amount"],
    ["a companion switch", body({ limits: [wire({ service: "companion", subject: "trip", atLimit: "switch", switchChain: [HAIKU] })] }), "companion_cannot_switch"],
    ["a per-person limit on the companion", body({ limits: [wire({ service: "companion" })] }), "service_has_no_person"],
    ["a per-person limit on the group judge", body({ limits: [wire({ service: "relay.judge" })] }), "service_has_no_person"],
    ["the same limit twice", body({ limits: [wire(), wire({ amount: 5 })] }), "duplicate_limit"],
    ["41 limits", body({ limits: Array.from({ length: 41 }, () => wire()) }), "too_many_limits"],
  ];

  test("AC-F4-6: every validation refusal is a 400 with a closed word, stores nothing, and never echoes what was sent", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const existing = await seed({ name: "Existing" });
    const baseline = await historyCount();
    for (const [name, payload, reason] of refusals()) {
      const created = await send(app, "POST", URL_PROFILES, asSession(s), payload);
      assert.equal(created.statusCode, 400, `${name} (create) -> ${created.body}`);
      assert.equal((created.json() as J).error, "INVALID_REQUEST", name);
      // The 41-limit case is also over the cap of 40: the closed word may be either, and it is never the driver's message.
      assert.equal((created.json() as J).reason, reason, name);
      const replaced = await send(app, "PUT", `${URL_PROFILES}/${existing}`, asSession(s), payload);
      assert.equal(replaced.statusCode, 400, `${name} (replace) -> ${replaced.body}`);
      assert.equal((replaced.json() as J).reason, reason, name);
      assert.ok(!created.body.includes(keylike()) && !replaced.body.includes(keylike()), `${name}: the sent value is not echoed`);
    }
    assert.deepEqual((await profileRows()).map((r) => r.name), ["Existing"]);
    assert.equal(await historyCount(), baseline);
    assert.deepEqual(await strategyAudits(), []);
    // The same limit shapes for an account's own set: null is allowed there (a profile's limit switched off), nothing else changes.
    const onAccount = [
      [[wire({ amount: null })], 200], [[wire({ amount: null, atLimit: "switch" })], 400], [[wire({ amount: null, atLimit: "stop", stopAmount: 5 })], 400],
      [[wire({ amount: "5" })], 400], [[wire({ service: "companion" })], 400],
    ] as const;
    for (const [limits, status] of onAccount) {
      const response = await send(app, "PUT", `${urlAccount()}/limits`, asSession(s), { limits });
      assert.equal(response.statusCode, status, JSON.stringify(limits) + response.body);
    }
    assert.equal((await send(app, "PUT", `${urlAccount()}/limits`, asSession(s), { limits: [], extra: 1 })).statusCode, 400, "an unknown key in the body");
    assert.equal((await send(app, "PUT", `${urlAccount()}/limits`, asSession(s), [])).statusCode, 400, "a bare array");
    assert.equal((await send(app, "PUT", `${urlAccount()}/limits`, asSession(s), {})).statusCode, 400, "no limits key");
  });

  test("an extra field in a body, a pasted key among them, never reaches the append-only history", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const secret = keylike();
    const refused = await send(app, "POST", URL_PROFILES, asSession(s), { ...body(), note: secret });
    assert.equal(refused.statusCode, 400);
    const accepted = await send(app, "POST", URL_PROFILES, asSession(s), body({ limits: [wire()], chains: { interpret: [SONNET] } }));
    assert.equal(accepted.statusCode, 201);
    const rows = JSON.stringify((await pool.query("SELECT * FROM control_plane.strategy_history WHERE changed_by = $1", [sha256(`owner:${s.ownerId}`)])).rows);
    assert.ok(!rows.includes(secret));
    assert.ok(!/sk-/.test(rows));
  });

  test("a switch chain on `all` is checked for every functionality it can serve (not the judge, which is never switched)", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const ok = await send(app, "POST", URL_PROFILES, asSession(s), body({ limits: [wire({ atLimit: "switch", switchChain: [SONNET, HAIKU] })] }));
    assert.equal(ok.statusCode, 201, ok.body);
    // Three entries: over the judge's two, and accepted, because a limit on `all` reaches the judge only as a stop.
    const three = await send(app, "POST", URL_PROFILES, asSession(s), body({ limits: [wire({ atLimit: "switch", switchChain: [{ runner: "claude", model: "a1" }, { runner: "claude", model: "a2" }, { runner: "claude", model: "a3" }] })] }));
    assert.equal(three.statusCode, 201, three.body);
    const claude = { runner: "claude", model: "claude-haiku-5-5" };
    const perService = await send(app, "POST", URL_PROFILES, asSession(s), body({
      limits: [
        wire({ service: "relay.extract", atLimit: "switch", switchChain: [LUNA, claude] }),
        wire({ service: "relay.vision", atLimit: "switch", switchChain: [claude] }),
      ],
    }));
    assert.equal(perService.statusCode, 201, perService.body);
  });

  // ── Conflicts and what is not there ────────────────────────────────────────────

  test("a name another profile has (in any case), the 21st profile, a profile in use, an unknown profile or account: refused, nothing stored", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const hdr = asSession(s);
    const free = await seed({ name: "Free" });
    const paid = await seed({ name: "Paid" });
    await setAccountProfile(pool, userId, paid, WHO);
    const dup = await send(app, "POST", URL_PROFILES, hdr, body({ name: "FREE" }));
    assert.deepEqual([dup.statusCode, dup.json()], [409, { error: "name_taken" }]);
    assert.deepEqual([(await send(app, "PUT", `${URL_PROFILES}/${paid}`, hdr, body({ name: "free" }))).statusCode], [409]);
    assert.equal((await send(app, "PUT", `${URL_PROFILES}/${paid}`, hdr, body({ name: "PAID" }))).statusCode, 200, "its own name, in another case, is its own");
    const inUse = await send(app, "DELETE", `${URL_PROFILES}/${paid}`, hdr);
    assert.deepEqual([inUse.statusCode, inUse.json()], [409, { error: "profile_in_use", accounts: 1 }]);
    assert.equal((await profileRows()).length, 2);

    const missing = `prof_${"0".repeat(24)}`;
    for (const [method, url, payload] of [
      ["PUT", `${URL_PROFILES}/${missing}`, body()], ["PUT", `${URL_PROFILES}/not-an-id`, body()], ["DELETE", `${URL_PROFILES}/not-an-id`, undefined],
      ["PUT", `${urlAccount()}/profile`, { profileId: missing }], ["PUT", `${urlAccount()}/profile`, { profileId: "not-an-id" }],
      ["PUT", `${urlAccount(id("user"))}/profile`, { profileId: free }], ["PUT", `${urlAccount(id("user"))}/limits`, { limits: [] }],
      ["PUT", `${urlAccount(deletedUserId)}/profile`, { profileId: free }], ["PUT", `${urlAccount(deletedUserId)}/limits`, { limits: [wire()] }],
      ["PUT", `${urlAccount("user_%00%0a%0d%1fabcdefgh")}/limits`, { limits: [] }], ["PUT", `${urlAccount(tripId)}/limits`, { limits: [] }],
    ] as const) {
      const response = await send(app, method, url, hdr, payload);
      assert.equal(response.statusCode, 404, `${method} ${url} -> ${response.body}`);
    }
    assert.deepEqual((await send(app, "PUT", `${urlAccount()}/profile`, hdr, { profileId: missing })).json(), { error: "PROFILE_NOT_FOUND" });
    assert.deepEqual((await send(app, "PUT", `${urlAccount(id("user"))}/limits`, hdr, { limits: [] })).json(), { error: "ACCOUNT_NOT_FOUND" });
    assert.deepEqual(await assignments(), [{ user_id: userId, profile_id: paid }]);
    assert.deepEqual(await ownLimits(), []);

    // Twenty profiles exist: the 21st is a 409, replacing one is still allowed.
    for (let i = 0; i < 18; i += 1) await seed({ name: `Filler ${i}` });
    assert.equal((await profileRows()).length, 20);
    const over = await send(app, "POST", URL_PROFILES, hdr, body({ name: "TooMany" }));
    assert.deepEqual([over.statusCode, over.json()], [409, { error: "too_many_profiles" }]);
    assert.equal((await send(app, "PUT", `${URL_PROFILES}/${free}`, hdr, body({ name: "Free" }))).statusCode, 200);
    assert.equal((await profileRows()).length, 20);
    // Nothing above was a change except the one rename and the one replacement.
    assert.equal((await audits("owner.strategy_profile.saved")).length, 2);
  });

  test("a retired trip is read and says so; an unknown trip or one of the wrong shape is a 404", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const retired = (await send(app, "GET", urlTrip(retiredTripId), asSession(s))).json() as J;
    assert.deepEqual([retired.retired, retired.owner, retired.limits], [true, null, []]);
    for (const url of [urlTrip(id("trip")), urlTrip("not-an-id"), urlTrip(userId), urlTrip("trip_%00%0a%0d%1fabcdefgh")]) assert.equal((await send(app, "GET", url, asSession(s))).statusCode, 404, url);
    for (const url of [urlAccount(id("user")), urlAccount("not-an-id"), urlAccount(tripId), urlAccount(deletedUserId)]) assert.equal((await send(app, "GET", url, asSession(s))).statusCode, 404, url);
    assert.deepEqual((await send(app, "GET", urlTrip(id("trip")), asSession(s))).json(), { error: "TRIP_NOT_FOUND" });
    assert.deepEqual((await send(app, "GET", urlAccount(id("user")), asSession(s))).json(), { error: "ACCOUNT_NOT_FOUND" });
  });

  // ── The minute's six ───────────────────────────────────────────────────────────

  test("a refusal and a no-op spend none of the minute's six; the seventh real change is a 429 and stores nothing", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const hdr = asSession(s);
    const target = await seed({ name: "Target" });
    const missing = `prof_${"0".repeat(24)}`;
    // Eight rounds of everything that is refused or changes nothing.
    for (let round = 0; round < 8; round += 1) {
      for (const [, payload] of refusals()) assert.equal((await send(app, "POST", URL_PROFILES, hdr, payload)).statusCode, 400);
      assert.equal((await send(app, "POST", URL_PROFILES, hdr, body({ name: "TARGET" }))).statusCode, 409, "duplicate name");
      assert.equal((await send(app, "PUT", `${URL_PROFILES}/${missing}`, hdr, body())).statusCode, 404);
      assert.equal((await send(app, "DELETE", `${URL_PROFILES}/${missing}`, hdr)).statusCode, 204, "deleting nothing");
      assert.equal((await send(app, "PUT", `${urlAccount()}/profile`, hdr, { profileId: null })).statusCode, 200, "no profile assigned, none asked for");
      assert.equal((await send(app, "PUT", `${urlAccount()}/profile`, hdr, { profileId: missing })).statusCode, 404);
      assert.equal((await send(app, "PUT", `${urlAccount()}/limits`, hdr, { limits: [] })).statusCode, 200, "no limits, none asked for");
      assert.equal((await send(app, "PUT", `${urlAccount()}/limits`, hdr, { limits: [wire({ service: "companion" })] })).statusCode, 400);
      assert.equal((await send(app, "PUT", `${urlAccount(id("user"))}/limits`, hdr, { limits: [] })).statusCode, 404);
    }
    assert.deepEqual(await strategyAudits(), [], "refusals and no-ops leave no audit row");
    // Six real changes, then the seventh.
    assert.deepEqual((await send(app, "PUT", `${urlAccount()}/profile`, hdr, { profileId: target })).json(), { changed: true });             // 1
    assert.deepEqual((await send(app, "PUT", `${urlAccount()}/profile`, hdr, { profileId: target })).json(), { changed: false }, "assigning what is assigned");
    assert.deepEqual((await send(app, "PUT", `${urlAccount()}/limits`, hdr, { limits: [wire()] })).json(), { changed: true, limits: [wire()] });  // 2
    assert.equal((await send(app, "PUT", `${urlAccount()}/limits`, hdr, { limits: [wire()] })).json().changed, false, "the same limits again");
    assert.equal((await send(app, "PUT", `${URL_PROFILES}/${target}`, hdr, body({ name: "Target" }))).statusCode, 200);                      // 3
    assert.equal((await send(app, "POST", URL_PROFILES, hdr, body({ name: "Second" }))).statusCode, 201);                                   // 4
    assert.equal((await send(app, "PUT", `${urlAccount()}/limits`, hdr, { limits: [wire({ amount: 5 })] })).statusCode, 200);               // 5
    assert.equal((await send(app, "PUT", `${urlAccount()}/profile`, hdr, { profileId: null })).statusCode, 200);                             // 6
    const seventh = await send(app, "POST", URL_PROFILES, hdr, body({ name: "Seventh" }));
    assert.deepEqual([seventh.statusCode, seventh.json()], [429, { error: "TOO_SOON" }]);
    assert.equal((await send(app, "PUT", `${urlAccount()}/limits`, hdr, { limits: [] })).statusCode, 429);
    assert.equal((await send(app, "PUT", `${urlAccount()}/profile`, hdr, { profileId: target })).statusCode, 429);
    assert.equal((await send(app, "DELETE", `${URL_PROFILES}/${target}`, hdr)).statusCode, 429);
    assert.deepEqual((await profileRows()).map((r) => r.name), ["Second", "Target"], "the seventh stored nothing");
    // Even with the budget gone: a refusal says why, and a no-op is still a no-op.
    assert.equal((await send(app, "POST", URL_PROFILES, hdr, body({ name: "TARGET" }))).statusCode, 409);
    assert.equal((await send(app, "DELETE", `${URL_PROFILES}/${missing}`, hdr)).statusCode, 204);
    assert.equal((await send(app, "PUT", `${urlAccount()}/profile`, hdr, { profileId: null })).statusCode, 200);
    assert.equal((await send(app, "GET", URL_PROFILES, hdr)).statusCode, 200, "a read spends nothing");
    assert.equal((await strategyAudits()).length, 6, "six real changes, six audit rows");
    clock += 61_000;
    assert.equal((await send(app, "POST", URL_PROFILES, hdr, body({ name: "Seventh" }))).statusCode, 201, "a minute later");
  });

  // ── Audit ──────────────────────────────────────────────────────────────────────

  test("each assignment and each set of limits leaves one audit row and one history row; a name the audit table would refuse still leaves its row", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const actKey = await ownerKey(app, s, "act");
    const odd = await send(app, "POST", URL_PROFILES, asSession(s), body({ name: "10.0.0.1", chains: { interpret: [{ runner: "openrouter", model: "vendor/model-192.168.1.5" }] } }));
    assert.equal(odd.statusCode, 201, odd.body);
    const oddId = odd.json().profile.id as string;
    assert.equal((await audits("owner.strategy_profile.saved")).length, 1, "the row exists although the name looks like an address");
    // A name that looks like a credential is refused outright (boundary review L-1): it would be kept for good in the history.
    for (const name of ["Bearer abcdefg", ["gh", "p_"].join("") + "a".repeat(34), "x sk-abcdef", ["hf", "_"].join("") + "abcdefgh"]) {
      const refused = await send(app, "POST", URL_PROFILES, asSession(s), body({ name }));
      assert.equal(refused.statusCode, 400, name.slice(0, 6));
      assert.equal(refused.json().reason, "bad_name");
    }
    assert.equal((await audits("owner.strategy_profile.saved")).length, 1);
    const spare = await send(app, "POST", URL_PROFILES, asSession(s), body({ name: "Spare" }));
    assert.equal((await audits("owner.strategy_profile.saved")).length, 2);
    assert.equal((await send(app, "DELETE", `${URL_PROFILES}/${spare.json().profile.id}`, asSession(s))).statusCode, 204);
    assert.equal((await audits("owner.strategy_profile.deleted")).length, 1, "and the deletion leaves its row");
    assert.equal((await send(app, "PUT", `${urlAccount()}/profile`, onHost({ authorization: `Bearer ${actKey}`, ...json }), { profileId: oddId })).statusCode, 200);
    const limits = [wire(), wire({ service: "relay.extract", amount: null }), wire({ service: "relay.vision", unit: "cost", amount: 3, atLimit: "switch", switchChain: [HAIKU] })];
    assert.equal((await send(app, "PUT", `${urlAccount()}/limits`, asSession(s), { limits })).statusCode, 200);
    assert.equal((await send(app, "PUT", `${urlAccount()}/profile`, asSession(s), { profileId: null })).statusCode, 200);
    const assigned = await audits("owner.account_strategy.set");
    assert.equal(assigned.length, 2);
    assert.equal(assigned[0]!.target_ref, `account:${userId}`);
    assert.deepEqual([assigned[0]!.evidence.via, assigned[0]!.evidence.profile, assigned[0]!.evidence.previous, typeof assigned[0]!.evidence.keyRef], ["key", oddId, "default", "string"]);
    assert.deepEqual([assigned[1]!.evidence.profile, assigned[1]!.evidence.previous], ["default", oddId]);
    assert.deepEqual(await audits("owner.account_limits.set"), [{ target_ref: `account:${userId}`, evidence: { via: "session", limits: 3, off: 1, switches: 1, previous: 0 } }]);
    const history = await pool.query<{ what: string; subject_id: string; document: J }>("SELECT what, subject_id, document FROM control_plane.strategy_history WHERE what <> 'profile' AND subject_id = $1 ORDER BY changed_at, id", [userId]);
    assert.deepEqual(history.rows.map((r) => [r.what, r.subject_id]), [["account_profile", userId], ["account_limits", userId], ["account_profile", userId]]);
    assert.equal(history.rows[1]!.document.limits.length, 3);
  });

  // ── The reads ──────────────────────────────────────────────────────────────────

  test("the account page: the person's own limit over the profile's, one switched off, this period's use; another person's limits and use never appear", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const profileId = await seed({
      name: "Paid", unpricedUsdPerMillion: 10, chains: { interpret: { runner: "claude", model: "claude-sonnet-5-5", fallbacks: [LUNA as never] } },
      limits: [
        stop({ service: "all", unit: "tokens", period: "day", amount: 1000 }),
        stop({ service: "relay.interpret", unit: "tokens", period: "month", amount: 5000 }),
        { service: "relay.extract", subject: "user", unit: "cost", period: "day", amount: 2, atLimit: "switch", switchChain: HAIKU as never, stopAmount: 4 },
        stop({ service: "companion", subject: "trip", unit: "cost", period: "day", amount: 1.5 }),
        stop({ service: "relay.judge", subject: "trip", unit: "tokens", period: "month", amount: 100_000 }),
      ],
    });
    await setAccountProfile(pool, userId, profileId, WHO);
    await setAccountLimits(pool, userId, [stop({ service: "all", unit: "tokens", period: "day", amount: 500 }), stop({ service: "relay.interpret", unit: "tokens", period: "month", amount: null }), stop({ service: "relay.vision", unit: "tokens", period: "day", amount: 10_000 })], WHO);
    await enforcementRow();
    // This person's calls: two today (one priced, one with no cost), one earlier this month, one last month. Another person's, a lot.
    await used({ at: hoursAgo(1), user: userId, trip: tripId, service: "relay.interpret", in: 300, out: 100, cost: 0.5 });
    await used({ at: hoursAgo(2), user: userId, trip: tripId, service: "relay.extract", in: 2000, out: 500 });
    await used({ at: new Date(clock - 3 * 86_400_000), user: userId, service: "relay.interpret", total: 1000, cost: 0.1 });
    await used({ at: new Date(clock - 40 * 86_400_000), user: userId, service: "relay.interpret", in: 777_000, out: 0 });
    await used({ at: hoursAgo(1), user: otherUserId, trip: otherTripId, service: "relay.interpret", in: 99_999, out: 0, cost: 9 });
    await used({ at: hoursAgo(1), trip: tripId, service: "companion", total: 4000, cost: 0.25 });
    await recordLimitEvent(pool, { key: { service: "all", subject: "user", unit: "tokens", period: "day" }, subjectId: userId, now: new Date(clock), action: "stop", amount: 500, used: 650, estimated: false, userId, tripId, profileId, refused: true });
    await recordLimitEvent(pool, { key: { service: "all", subject: "user", unit: "tokens", period: "day" }, subjectId: otherUserId, now: new Date(clock), action: "stop", amount: 1000, used: 1500, estimated: false, userId: otherUserId, tripId: otherTripId, profileId, refused: true });

    const page = (await send(app, "GET", urlAccount(), asSession(s))).json() as J;
    assert.deepEqual([page.id, page.label], [userId, "Dana"]);
    assert.deepEqual(page.enforcement, { state: "on" });
    assert.deepEqual([page.profile, page.profileSource, page.assignedProfileId], [{ id: profileId, name: "Paid", isDefault: false }, "assigned", profileId]);
    assert.deepEqual(page.chains.find((c: J) => c.task === "interpret").chain, [SONNET, LUNA]);
    assert.equal(page.chains.find((c: J) => c.task === "read_image").chain, null);
    const key = (l: J) => `${l.service}|${l.subject}|${l.unit}|${l.period}`;
    assert.deepEqual(page.limits.map((l: J) => [key(l), l.amount, l.source]), [
      ["all|user|tokens|day", 500, "account"], ["relay.extract|user|cost|day", 2, "profile"], ["relay.vision|user|tokens|day", 10_000, "account"],
    ], "the person's own limit over the profile's, the profile's month limit switched off, a trip limit not on a person's list");
    const all = page.limits[0]; const extract = page.limits[1]; const vision = page.limits[2];
    assert.deepEqual([all.used, all.estimated, all.leftOutCalls], [2900, false, 0], "today's tokens of this person: 400 + 2500, none of the other person's, none of last month's");
    assert.equal(extract.atLimit, "switch");
    assert.deepEqual(extract.switchChain, [HAIKU]);
    assert.equal(extract.stopAmount, 4);
    assert.equal(extract.ceilingUsdPerMillion, 10);
    assert.ok(Math.abs(extract.used - 0.025) < 1e-9, `2500 unpriced tokens at the ceiling price: ${extract.used}`);
    assert.equal(extract.estimated, true);
    assert.deepEqual([vision.used, vision.profileId], [0, profileId]);
    assert.deepEqual(page.own.map((l: J) => [key(l), l.amount]), [["all|user|tokens|day", 500], ["relay.interpret|user|tokens|month", null], ["relay.vision|user|tokens|day", 10_000]], "the stored set, the switched-off entry included");
    assert.deepEqual(page.trips.map((t: J) => [t.id, t.label, t.limits.map((l: J) => [l.service, l.amount, l.source])]), [[tripId, `f4b-main-${suffix}`, [["companion", 1.5, "profile"], ["relay.judge", 100_000, "profile"]]]], "only the trips this person owns");
    assert.deepEqual(page.events.map((e: J) => [e.userId, e.userLabel, e.action, e.callsRefused, e.toldAt, e.profileName]), [[userId, "Dana", "stop", 1, null, "Paid"]], "only this person's events");
    assert.equal(page.usageReadable, true);
    assert.deepEqual(page.periodStart, { day: "2027-01-15T00:00:00.000Z", month: "2027-01-01T00:00:00.000Z" });
    assert.ok(!JSON.stringify(page).includes(otherUserId) && !JSON.stringify(page).includes("Eli"), "nothing of the other account");

    // Another person with no profile of their own, no default and no limits: nothing of the first one's.
    const other = (await send(app, "GET", urlAccount(otherUserId), asSession(s))).json() as J;
    assert.deepEqual([other.profile, other.profileSource, other.limits, other.own, other.trips.map((t: J) => t.id)], [null, "none", [], [], [otherTripId]]);
    assert.deepEqual(other.events.map((e: J) => e.userId), [otherUserId]);
  });

  test("the default profile governs an account that has none assigned, and the page says so", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const free = await seed({ name: "Free", isDefault: true, limits: [stop({ amount: 800 })] });
    await seed({ name: "Paid" });
    const page = (await send(app, "GET", urlAccount(), asSession(s))).json() as J;
    assert.deepEqual([page.profile.id, page.profileSource, page.assignedProfileId, page.limits.map((l: J) => [l.amount, l.source, l.used])], [free, "default", null, [[800, "profile", 0]]]);
    assert.deepEqual(page.profileChoices.map((p: J) => p.name), ["Free", "Paid"]);
    const listed = (await send(app, "GET", URL_PROFILES, asSession(s))).json() as J;
    assert.deepEqual(listed.profiles.map((p: J) => [p.name, p.assignedAccounts]), [["Free", 0], ["Paid", 0]], "a default is not an assignment");
    await setAccountProfile(pool, userId, free, WHO);
    assert.equal((await send(app, "GET", urlAccount(), asSession(s))).json().profileSource, "assigned");
    assert.deepEqual(((await send(app, "GET", URL_PROFILES, asSession(s))).json() as J).profiles.map((p: J) => p.assignedAccounts), [1, 0]);
  });

  test("the trip page: the owner account the limits come from, the trip limits in force with this period's use, and its events", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const profileId = await seed({
      name: "Paid", limits: [stop({ service: "companion", subject: "trip", unit: "cost", period: "day", amount: 1.5 }), stop({ service: "relay.judge", subject: "trip", unit: "tokens", period: "month", amount: 100_000 }), stop({ service: "all", amount: 1 })],
    });
    await setAccountProfile(pool, userId, profileId, WHO);
    await setAccountLimits(pool, userId, [stop({ service: "companion", subject: "trip", unit: "cost", period: "day", amount: 3 })], WHO);
    await enforcementRow();
    await used({ at: hoursAgo(1), trip: tripId, service: "companion", total: 4000, cost: 0.25 });
    await used({ at: hoursAgo(30), trip: tripId, service: "relay.judge", total: 300 });
    await used({ at: hoursAgo(1), trip: otherTripId, service: "companion", total: 9, cost: 7 });
    await recordLimitEvent(pool, { key: { service: "companion", subject: "trip", unit: "cost", period: "day" }, subjectId: tripId, now: new Date(clock), action: "stop", amount: 3, used: 3.1, estimated: false, userId: null, tripId, profileId, refused: true });
    await recordLimitEvent(pool, { key: { service: "companion", subject: "trip", unit: "cost", period: "day" }, subjectId: otherTripId, now: new Date(clock), action: "stop", amount: 3, used: 7, estimated: false, userId: null, tripId: otherTripId, profileId, refused: true });
    const page = (await send(app, "GET", urlTrip(), asSession(s))).json() as J;
    assert.deepEqual([page.id, page.label, page.state, page.retired, page.owner, page.profile.name, page.profileSource], [tripId, `f4b-main-${suffix}`, "active", false, { id: userId, label: "Dana" }, "Paid", "assigned"]);
    assert.deepEqual(page.limits.map((l: J) => [l.service, l.unit, l.period, l.amount, l.source, l.used]), [
      ["relay.judge", "tokens", "month", 100_000, "profile", 300], ["companion", "cost", "day", 3, "account", 0.25],
    ], "the owner's own limit over the profile's; this trip's use only; a per-person limit is not a trip's");
    assert.deepEqual(page.events.map((e: J) => [e.tripId, e.tripLabel, e.action]), [[tripId, `f4b-main-${suffix}`, "stop"]]);
    assert.deepEqual(page.enforcement, { state: "on" });
    const bare = (await send(app, "GET", urlTrip(otherTripId), asSession(s))).json() as J;
    assert.deepEqual([bare.owner, bare.profile, bare.limits], [{ id: otherUserId, label: "Eli" }, null, []], "another owner account with no profile and no default: no limit, and none of the first one's");
  });

  test("every read says whether limits are enforced: off with no report, off by the switch, the ledger off, a read that failed lately, or on", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const states: Array<[string, Parameters<typeof enforcementRow>[0] | null, J]> = [
      ["no report from the relay", null, { state: "off", reason: "no_report" }],
      ["a report two minutes old", { checkedAgoMs: 3 * 60_000 }, { state: "off", reason: "no_report" }],
      ["the switch is off", { enabled: false }, { state: "off", reason: "switch_off" }],
      ["the ledger is off", { ledgerOn: false }, { state: "not_enforced", reason: "ledger_off" }],
      ["a usage read failed lately", { error: "usage_read_failed" }, { state: "not_enforced", reason: "usage_read_failed" }],
      ["a usage read failed long ago", { error: "usage_read_failed", errorAgoMs: 5 * 60_000 }, { state: "on" }],
      ["everything works", {}, { state: "on" }],
    ];
    for (const [name, row, expected] of states) {
      if (row) await enforcementRow(row); else await pool.query("DELETE FROM control_plane.limit_enforcement_state");
      for (const url of [URL_PROFILES, urlAccount(), urlTrip(), "/v1/owner/strategy/events"]) {
        const read = (await send(app, "GET", url, asSession(s))).json() as J;
        assert.deepEqual(read.enforcement, expected, `${name}: ${url}`);
      }
    }
  });

  test("the profiles page lists the latest twenty events; the events route filters by account and trip and checks its query", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const profileId = await seed({ name: "Paid" });
    for (let i = 0; i < 22; i += 1) {
      await recordLimitEvent(pool, { key: { service: LIMIT_SERVICES[i % 6]!, subject: "user", unit: LIMIT_UNITS[Math.floor(i / 6) % 2]!, period: LIMIT_PERIODS[Math.floor(i / 12) % 2]! }, subjectId: i < 11 ? userId : otherUserId, now: new Date(clock - i * 86_400_000), action: "stop", amount: 100, used: 150, estimated: false, userId: i < 11 ? userId : otherUserId, tripId: i < 11 ? tripId : otherTripId, profileId, refused: true });
    }
    assert.equal(((await send(app, "GET", URL_PROFILES, asSession(s))).json() as J).events.length, 20);
    const all = (await send(app, "GET", "/v1/owner/strategy/events", asSession(s))).json() as J;
    assert.equal(all.events.length, 22);
    const mine = (await send(app, "GET", `/v1/owner/strategy/events?account=${userId}&limit=5`, asSession(s))).json() as J;
    assert.deepEqual([mine.events.length, new Set(mine.events.map((e: J) => e.userId))], [5, new Set([userId])]);
    const trip = (await send(app, "GET", `/v1/owner/strategy/events?trip=${otherTripId}`, asSession(s))).json() as J;
    assert.deepEqual([trip.events.length, new Set(trip.events.map((e: J) => e.tripId))], [11, new Set([otherTripId])]);
    assert.deepEqual((await send(app, "GET", `/v1/owner/strategy/events?account=${id("user")}`, asSession(s))).json().events, [], "an account with no events");
    for (const query of ["account=nope", "trip=nope", "limit=0", "limit=201", "limit=abc", "limit=5&limit=6", `account=${tripId}`]) {
      assert.equal((await send(app, "GET", `/v1/owner/strategy/events?${query}`, asSession(s))).statusCode, 400, query);
    }
  });

  test("a ledger that cannot be read leaves each use unknown and says so; the page still answers", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const profileId = await seed({ name: "Paid", limits: [stop()] });
    await setAccountProfile(pool, userId, profileId, WHO);
    await pool.query("ALTER TABLE control_plane.model_usage_events RENAME TO model_usage_events_gone");
    try {
      const page = await send(app, "GET", urlAccount(), asSession(s));
      assert.equal(page.statusCode, 200, page.body);
      assert.deepEqual([page.json().usageReadable, page.json().limits.map((l: J) => l.used)], [false, [null]]);
    } finally {
      await pool.query("ALTER TABLE control_plane.model_usage_events_gone RENAME TO model_usage_events");
    }
  });

  // ── Nothing that is not the owner's own reaches a response, a log or an audit row ──

  test("no response, log line, audit row or history row carries an account's display name or a credential-shaped string; each read is audited", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const readKey = await ownerKey(app, s, "read");
    const profileId = await seed({ name: "Paid", limits: [stop(), stop({ service: "companion", subject: "trip", period: "month", amount: 5 })] });
    await setAccountProfile(pool, userId, profileId, WHO);
    await enforcementRow();
    await used({ at: hoursAgo(1), user: userId, trip: tripId, in: 5, out: 5, cost: 0.1 });
    await recordLimitEvent(pool, { key: { service: "all", subject: "user", unit: "tokens", period: "day" }, subjectId: userId, now: new Date(clock), action: "stop", amount: 1, used: 10, estimated: false, userId, tripId, profileId, refused: true });
    for (const url of [URL_PROFILES, urlAccount(), urlTrip(), "/v1/owner/strategy/events"]) assert.equal((await send(app, "GET", url, onHost({ authorization: `Bearer ${readKey}` }))).statusCode, 200, url);
    await send(app, "POST", URL_PROFILES, asSession(s), { ...body(), note: keylike() });
    await send(app, "PUT", `${urlAccount()}/limits`, asSession(s), { limits: [wire()] });
    await send(app, "PUT", `${urlAccount()}/profile`, asSession(s), { profileId });
    const everything = [
      ...bodies, ...logLines,
      JSON.stringify((await pool.query("SELECT * FROM control_plane.audit_events WHERE actor_ref = $1", [`owner:${s.ownerId}`])).rows),
      JSON.stringify((await pool.query("SELECT * FROM control_plane.strategy_history WHERE changed_by = $1", [sha256(`owner:${s.ownerId}`)])).rows),
    ].join("\n");
    assert.ok(!everything.includes(MARK_NAME), "an account's display name is not served: only the name the person chose");
    assert.ok(everything.includes("Dana"), "the given name is");
    assert.ok(!/(sk-[A-Za-z0-9_-]{10,}|Bearer\s+\S{12,}|sk_live|api[_-]?key)/i.test(everything.replace(/Bearer <redacted[^>]*>/g, "").replace(/Bearer abcdefg/g, "")), "nothing shaped like a credential");
    assert.ok(!/telegram|chat_id|@[a-z0-9-]+\.[a-z]{2,}/i.test(everything.replace(/owner\.example\.test/g, "").replace(/f4b-[a-z]+-[0-9a-f]+/g, "")), "no chat id and no address");
    const reads = await audits("owner.read.models");
    for (const target of ["strategy:profiles", `strategy:account:${userId}`, `strategy:trip:${tripId}`]) assert.ok(reads.some((r) => r.target_ref === target), target);
    assert.ok((await audits("owner.read.usage")).some((r) => r.target_ref === "strategy:events"));
  });
});
