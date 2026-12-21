/**
 * Owner dashboard F2, part B (docs/specs/sprint-10/x-owner-f2-companion-delivery.md): the companions' saved model chain.
 * AC-9 the three routes are owner-only, PUT and DELETE need `act` and, for a session, CSRF and Origin, and no response, log line or
 * audit row carries a Hermes profile name. AC-10 every save and removal is one audit row. The pending rule, and what is done with a
 * stored row that fails its shape check.
 *
 * THE MARKER. Every profile name in this file contains `PROFMARK`: the sweep at the end looks for it everywhere it must not be.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { validateArchitectureProfile } from "../src/config.js";
import { applyMigrations } from "../src/migrations.js";
import { createOwnerAccount } from "../src/owner-auth.js";
import { COMPANION_DEFAULT_CHAIN } from "../src/owner-models.js";
import { totpCode } from "../src/owner-totp.js";
import type { OwnerDependencies } from "../src/owner-routes.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const skip = !testDatabaseUrl();
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const HOST = "owner.example.test";
const ORIGIN = `https://${HOST}`;
const PASSWORD = "correct horse battery staple";
const suffix = randomBytes(4).toString("hex");
const id = (prefix: string) => `${prefix}_${suffix}${randomBytes(6).toString("hex")}`;
const profileName = (label: string) => `profmark-${label}-${suffix}`;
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
async function send(app: App, method: "GET" | "PUT" | "DELETE", url: string, headers: Record<string, string>, payload?: unknown) {
  const sent = { ...headers };
  if (payload === undefined) delete sent["content-type"];
  const response = await app.inject({ method, url, headers: sent, ...(payload !== undefined ? { payload: payload as object } : {}) });
  bodies.push(response.body);
  return response;
}

const URL_ = "/v1/owner/models/companions";
const SONNET = { provider: "anthropic", model: "claude-sonnet-5-5" };
const LUNA = { provider: "openai-codex", model: "gpt-6-luna" };
const HAIKU = { provider: "openrouter", model: "anthropic/claude-haiku-5.5" };
const CHAIN = [SONNET, LUNA, HAIKU];
const savedRow = async () => (await pool.query("SELECT chain, delegation, updated_by FROM control_plane.companion_model_desired")).rows;

interface TripLine { tripId: string; tripName: string; state: string; chain: unknown; delegation: unknown; readAt: string | null; reason: string | null }
interface Body { desired: { chain: unknown; delegation: unknown; updatedAt: string } | null; desiredProblem: string | null; recommended: unknown; providers: Array<{ id: string }>; trips: TripLine[]; pending: number; unassigned: number }

describe("owner dashboard F2: the companions' saved model chain", { skip: skip ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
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
    for (const table of ["companion_model_desired", "companion_model_states", "companion_model_deliveries"]) await pool.query(`DELETE FROM control_plane.${table}`);
    await pool.query("DELETE FROM control_plane.trips WHERE slug LIKE '%f2b-%'");
    clock += 120_000;
  });

  // ── AC-9: who may do what ──────────────────────────────────────────────────────

  test("AC-9: PUT and DELETE are for a session with CSRF and Origin, or an act key; every other caller is refused and nothing is stored", async () => {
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
      for (const method of ["PUT", "DELETE"] as const) {
        const response = await send(app, method, URL_, headers, method === "PUT" ? { chain: CHAIN } : undefined);
        assert.equal(response.statusCode, status, `${name}: ${method} -> ${response.body}`);
        if (error) assert.equal((response.json() as { error: string }).error, error, name);
      }
    }
    assert.deepEqual(await savedRow(), []);
    const audit = await pool.query("SELECT 1 FROM control_plane.audit_events WHERE action LIKE 'owner.models.companions.%'");
    assert.equal(audit.rowCount, 0, "a refused caller leaves no save or removal row");

    const byKey = await send(app, "PUT", URL_, onHost({ authorization: `Bearer ${actKey}`, ...json }), { chain: CHAIN });
    assert.equal(byKey.statusCode, 200, byKey.body);
    assert.equal((await send(app, "DELETE", URL_, onHost({ authorization: `Bearer ${actKey}` }))).statusCode, 200);
    const bySession = await send(app, "PUT", URL_, asSession(s), { chain: CHAIN });
    assert.equal(bySession.statusCode, 200, bySession.body);
    assert.equal((await savedRow()).length, 1);
  });

  test("AC-9: the read needs an owner: another host, no credential, an organizer and the agent key get nothing; a read key may read", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const readKey = await ownerKey(app, s, "read");
    assert.equal((await send(app, "GET", URL_, { host: "organizer.example.test" })).statusCode, 404);
    assert.equal((await send(app, "GET", URL_, onHost())).statusCode, 401);
    assert.equal((await send(app, "GET", URL_, onHost({ cookie: "kit_session=an-organizer-session" }))).statusCode, 401);
    assert.equal((await send(app, "GET", URL_, onHost({ "x-api-key": "the-agent-key" }))).statusCode, 401);
    assert.equal((await send(app, "GET", URL_, onHost({ authorization: "Bearer not-an-owner-key" }))).statusCode, 401);
    assert.equal((await send(app, "GET", URL_, onHost({ authorization: `Bearer ${readKey}` }))).statusCode, 200);
    assert.equal((await send(app, "GET", URL_, asSession(s))).statusCode, 200);
  });

  // ── what is saved ──────────────────────────────────────────────────────────────

  test("a chain and a delegation are saved, served, and removed; the recommended chain is the template's and passes the same check", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const empty = (await send(app, "GET", URL_, asSession(s))).json() as Body;
    assert.equal(empty.desired, null);
    assert.deepEqual(empty.trips, []);
    assert.deepEqual([empty.pending, empty.unassigned], [0, 0]);
    assert.deepEqual(empty.recommended, COMPANION_DEFAULT_CHAIN);
    assert.deepEqual(empty.providers.map((p) => p.id), ["anthropic", "openai-codex", "openrouter"]);

    const saved = await send(app, "PUT", URL_, asSession(s), { chain: CHAIN, delegation: { provider: "openrouter", model: "vendor/small:free" } });
    assert.equal(saved.statusCode, 200, saved.body);
    const body = saved.json() as Body;
    assert.deepEqual(body.desired?.chain, CHAIN);
    assert.deepEqual(body.desired?.delegation, { provider: "openrouter", model: "vendor/small:free" });
    assert.deepEqual((await savedRow())[0], { chain: CHAIN, delegation: { provider: "openrouter", model: "vendor/small:free" }, updated_by: s.ownerId });
    // The recommended chain goes through PUT as it is served: the page's button cannot offer what the route refuses.
    assert.equal((await send(app, "PUT", URL_, asSession(s), { chain: empty.recommended })).statusCode, 200);
    assert.equal((await savedRow()).length, 1, "one row at most");
    assert.equal((await savedRow())[0].delegation, null, "a save with no delegation clears the old one");

    const removed = await send(app, "DELETE", URL_, asSession(s));
    assert.equal(removed.statusCode, 200);
    assert.equal((removed.json() as Body).desired, null);
    assert.deepEqual(await savedRow(), []);
    assert.equal((await send(app, "DELETE", URL_, asSession(s))).statusCode, 200, "removing nothing is not an error");
  });

  test("a body that cannot be is refused with a closed word and nothing is stored", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const long = Array.from({ length: 5 }, (_, i) => ({ provider: "openrouter", model: `vendor/m${i}` }));
    const cases: Array<[unknown, string]> = [
      [{}, "empty"], [{ chain: [] }, "empty"], [{ chain: "x" }, "empty"], [{ chain: long }, "too_long"],
      [{ chain: [{ provider: "gemini", model: "g" }] }, "bad_provider"], [{ chain: [{ provider: "Anthropic", model: "m" }] }, "bad_provider"],
      [{ chain: [{ provider: "anthropic", model: "a b" }] }, "bad_model"], [{ chain: [{ provider: "anthropic", model: "-lead" }] }, "bad_model"],
      [{ chain: [{ provider: "anthropic", model: "x".repeat(101) }] }, "bad_model"], [{ chain: [{ provider: "anthropic", model: "a@b" }] }, "bad_model"],
      [{ chain: [{ provider: "anthropic", model: "m", extra: 1 }] }, "bad_entry"], [{ chain: ["anthropic"] }, "bad_entry"],
      [{ chain: [SONNET, SONNET] }, "duplicate_entry"],
      [{ chain: CHAIN, delegation: { provider: "x", model: "m" } }, "bad_delegation"], [{ chain: CHAIN, delegation: "m" }, "bad_delegation"],
      [{ chain: CHAIN, delegations: null }, "unknown_key"], [{ chain: CHAIN, profile: "x" }, "unknown_key"],
      [[], "not_an_object"],
    ];
    for (const [body, reason] of cases) {
      const response = await send(app, "PUT", URL_, asSession(s), body);
      assert.equal(response.statusCode, 400, `${JSON.stringify(body)} -> ${response.body}`);
      assert.deepEqual(response.json(), { error: "INVALID_REQUEST", reason }, JSON.stringify(body));
    }
    assert.equal((await send(app, "PUT", URL_, asSession(s), { chain: CHAIN, delegation: null })).statusCode, 200, "a null delegation is the same as none");
    assert.equal((await send(app, "PUT", URL_, asSession(s), { chain: [SONNET] })).statusCode, 200);
  });

  // ── AC-10: audit and the limit ─────────────────────────────────────────────────

  test("AC-10: one audit row per save and per removal, with provider and model names only; the seventh change in a minute is refused", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const actKey = await ownerKey(app, s, "act");
    const audit = async (action: string) => (await pool.query<{ target_ref: string; evidence: Record<string, unknown> }>(
      "SELECT target_ref, evidence FROM control_plane.audit_events WHERE actor_ref = $1 AND action = $2 ORDER BY occurred_at, id", [`owner:${s.ownerId}`, action])).rows;

    assert.equal((await send(app, "PUT", URL_, asSession(s), { chain: CHAIN, delegation: SONNET })).statusCode, 200);
    assert.equal((await send(app, "PUT", URL_, onHost({ authorization: `Bearer ${actKey}`, ...json }), { chain: [HAIKU] })).statusCode, 200);
    assert.equal((await send(app, "DELETE", URL_, asSession(s))).statusCode, 200);
    const sets = await audit("owner.models.companions.set");
    assert.equal(sets.length, 2);
    assert.deepEqual(sets[0], { target_ref: "companions", evidence: { via: "session", entries: 3, chain: "anthropic:claude-sonnet-5-5,openai-codex:gpt-6-luna,openrouter:anthropic/claude-haiku-5.5", delegation: "anthropic:claude-sonnet-5-5" } });
    assert.equal(sets[1]!.evidence.via, "key");
    assert.equal(sets[1]!.evidence.delegation, "none");
    const clears = await audit("owner.models.companions.clear");
    assert.equal(clears.length, 1);
    assert.deepEqual(clears[0]!.evidence, { via: "session", removed: true });
    // A refused or invalid request writes none.
    await send(app, "PUT", URL_, asSession(s), { chain: [] });
    assert.equal((await audit("owner.models.companions.set")).length, 2);

    // Three changes so far: the fourth to sixth are admitted, the seventh is not, and nothing of it is stored.
    for (let i = 0; i < 3; i += 1) assert.equal((await send(app, "PUT", URL_, asSession(s), { chain: [{ provider: "openrouter", model: `vendor/m${i}` }] })).statusCode, 200);
    const seventh = await send(app, "PUT", URL_, asSession(s), { chain: [{ provider: "openrouter", model: "vendor/seventh" }] });
    assert.equal(seventh.statusCode, 429);
    assert.deepEqual(seventh.json(), { error: "TOO_SOON" });
    assert.equal((await savedRow())[0].chain[0].model, "vendor/m2");
    assert.equal((await send(app, "DELETE", URL_, asSession(s))).statusCode, 429, "a removal shares the budget");
    clock += 61_000;
    assert.equal((await send(app, "DELETE", URL_, asSession(s))).statusCode, 200);
  });

  test("AC-10: a model the audit table would refuse as a path or an address (legal for the installer) still leaves its audit row", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    for (const model of ["a/home/b", "v-10.2.3", "m/Users/x", "vendor/model-192.168.1.5"]) {
      const saved = await send(app, "PUT", URL_, asSession(s), { chain: [{ provider: "openrouter", model }] });
      assert.equal(saved.statusCode, 200, `${model}: ${saved.body}`);
    }
    const rows = await pool.query<{ evidence: { chain: string } }>("SELECT evidence FROM control_plane.audit_events WHERE action = 'owner.models.companions.set' AND actor_ref = $1", [`owner:${s.ownerId}`]);
    assert.equal(rows.rowCount, 4, "every save has its row");
    assert.ok(rows.rows.every((r) => r.evidence.chain.startsWith("openrouter:")));
  });

  test("the list of functionalities points the companion rows at the Companions section, and says nothing is not built", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const body = (await send(app, "GET", "/v1/owner/models/functions", asSession(s))).json() as { functions: Array<{ task: string; where: string | null }> };
    const where = (task: string) => body.functions.find((f) => f.task === task)!.where!;
    assert.match(where("companion"), /Companions section below/);
    assert.match(where("companion_delegation"), /Companions section below/);
    assert.ok(!body.functions.some((f) => /not built yet/i.test(f.where ?? "")));
    assert.match(where("companion"), /anthropic claude-sonnet-5-5, then openai-codex gpt-6-luna, then openrouter anthropic\/claude-haiku-5\.5/, "the template's chain is still named");
  });

  // ── the per-trip list and the pending rule ─────────────────────────────────────

  describe("what each trip's companion runs", () => {
    const T = { match: id("trip"), other: id("trip"), waiting: id("trip"), edited: id("trip"), nosign: id("trip"), failed: id("trip"), unread: id("trip"), fresh: id("trip"), hostile: id("trip") };
    const P = Object.fromEntries(Object.keys(T).map((k) => [k, profileName(k)])) as Record<keyof typeof T, string>;
    const SHARED = profileName("shared"); const ORPHAN = profileName("orphan"); const RETIRED_P = profileName("retired");
    const slug = (k: string) => `f2b-${k}-${suffix}`;

    async function seedTrips(): Promise<void> {
      for (const k of Object.keys(T) as Array<keyof typeof T>) {
        await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state, title, hermes_profile) VALUES ($1, $2, 'active', 't', $3)", [T[k], slug(k), P[k]]);
      }
      // Two live trips naming one profile, and a torn-down trip: none of them is a line.
      for (const [k, p] of [["shareda", SHARED], ["sharedb", SHARED]] as const) {
        await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state, title, hermes_profile) VALUES ($1, $2, 'active', 't', $3)", [id("trip"), slug(k), p]);
      }
      await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state, title, hermes_profile) VALUES ($1, $2, 'sealed', 't', $3)", [id("trip"), `f2b-retired-${suffix}`.replace("f2b-", "retired-f2b-"), RETIRED_P]);
    }
    const state = (p: string, trip: string | null, status: string, chain: unknown, delegation: unknown = null, readAgoMin = 5) => pool.query(
      "INSERT INTO control_plane.companion_model_states (profile, trip_id, status, chain, delegation, read_at) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6)",
      [p, trip, status, chain === null ? null : JSON.stringify(chain), delegation === null ? null : JSON.stringify(delegation), new Date(Date.now() - readAgoMin * 60_000)]);
    const delivery = (p: string, trip: string, outcome: string, wanted: unknown) => pool.query(
      "INSERT INTO control_plane.companion_model_deliveries (profile, trip_id, outcome, wanted) VALUES ($1, $2, $3, $4::jsonb)", [p, trip, outcome, JSON.stringify(wanted)]);
    const desired = (chain: unknown, delegation: unknown = null) => pool.query(
      "INSERT INTO control_plane.companion_model_desired (id, chain, delegation, updated_by) VALUES (true, $1::jsonb, $2::jsonb, 'test')", [JSON.stringify(chain), delegation === null ? null : JSON.stringify(delegation)]);
    const read = async (app: App, s: Session) => (await send(app, "GET", URL_, asSession(s))).json() as Body;
    const byName = (body: Body) => Object.fromEntries(body.trips.map((t) => [t.tripName.replace(`f2b-`, "").replace(`-${suffix}`, ""), t]));

    test("every state, from what the profile holds and what the rollout last did, and the pending count", async () => {
      const app = appOnce(); const s = await freshOwner(app, "dror");
      await seedTrips();
      const WANTED = { chain: CHAIN, delegation: null };
      await desired(CHAIN);
      await state(P.match, T.match, "ok", CHAIN);
      await state(P.other, T.other, "ok", [SONNET]);
      await state(P.waiting, T.waiting, "ok", CHAIN);                       // the file already holds it: the gateway has not read it
      await delivery(P.waiting, T.waiting, "written_not_restarted", WANTED);
      await state(P.edited, T.edited, "ok", [LUNA]);
      await delivery(P.edited, T.edited, "refused_edited", WANTED);
      await state(P.nosign, T.nosign, "ok", [LUNA]);
      await delivery(P.nosign, T.nosign, "refused_provider_not_signed_in", WANTED);
      await state(P.failed, T.failed, "ok", [LUNA]);
      await delivery(P.failed, T.failed, "failed", WANTED);
      await state(P.unread, T.unread, "refused", null);                     // the host would not read it
      // P.fresh has no state row at all; P.hostile holds a row that fails its shape check.
      await pool.query("INSERT INTO control_plane.companion_model_states (profile, trip_id, status, chain, read_at) VALUES ($1, $2, 'ok', $3::jsonb, now())",
        [P.hostile, T.hostile, JSON.stringify([{ provider: "<script>PROFMARK-HOSTILE</script>", model: "m" }])]);
      await state(SHARED, null, "ok", [SONNET]);                            // no single trip: counted, never named
      await state(ORPHAN, null, "absent", null);

      const body = await read(app, s);
      const lines = byName(body);
      assert.deepEqual(Object.keys(lines).sort(), ["edited", "failed", "fresh", "hostile", "match", "nosign", "other", "unread", "waiting"], "shared and torn-down trips are not lines");
      const word = (k: string) => `${lines[k]!.state}/${lines[k]!.reason}`;
      assert.deepEqual(Object.fromEntries(Object.keys(lines).map((k) => [k, word(k)])), {
        match: "matches/null", other: "pending/null", waiting: "written_restart_waiting/null", edited: "refused_edited/null",
        nosign: "refused_provider_not_signed_in/null", failed: "failed/null", unread: "not_read/refused", fresh: "not_read/not_checked", hostile: "not_read/unreadable",
      });
      assert.deepEqual(lines.match!.chain, CHAIN);
      assert.equal(lines.other!.readAt !== null, true);
      // A stored moment that is not one (boundary review L-1) is served as null; the section still answers.
      await pool.query("UPDATE control_plane.companion_model_states SET read_at = 'infinity' WHERE profile = $1", [P.other]);
      const odd = byName(await read(app, s));
      assert.equal(odd.other!.readAt, null);
      assert.equal(odd.other!.state, "pending");
      await pool.query("UPDATE control_plane.companion_model_states SET read_at = now() WHERE profile = $1", [P.other]);
      assert.equal(lines.fresh!.readAt, null);
      assert.deepEqual([lines.hostile!.chain, lines.unread!.chain], [null, null], "a row that fails its check is never served");
      assert.equal(body.pending, 8, "everything but the one that matches");
      assert.equal(body.unassigned, 2);
      assert.equal(lines.match!.tripId, T.match);
    });

    test("a delivery counts only for the values now saved: an old refusal does not stick, and a profile that holds them matches", async () => {
      const app = appOnce(); const s = await freshOwner(app, "dror");
      await seedTrips();
      await state(P.edited, T.edited, "ok", [LUNA]);
      await delivery(P.edited, T.edited, "refused_edited", { chain: CHAIN, delegation: null });
      await state(P.waiting, T.waiting, "ok", CHAIN);
      await delivery(P.waiting, T.waiting, "written_not_restarted", { chain: CHAIN, delegation: null });
      await desired([SONNET]);
      let lines = byName(await read(app, s));
      assert.equal(lines.edited!.state, "pending", "the refusal was for another chain");
      assert.equal(lines.waiting!.state, "pending", "so was the write that waits for a restart");
      await pool.query("DELETE FROM control_plane.companion_model_desired");
      await desired(CHAIN);
      lines = byName(await read(app, s));
      assert.equal(lines.edited!.state, "refused_edited");
      assert.equal(lines.waiting!.state, "written_restart_waiting");
      // The same chain with a delegation added is not the values the delivery carried.
      await pool.query("DELETE FROM control_plane.companion_model_desired");
      await desired(CHAIN, SONNET);
      lines = byName(await read(app, s));
      assert.equal(lines.edited!.state, "pending");
      assert.equal(lines.waiting!.state, "pending");
      // A profile that already holds the saved values matches, whatever was refused before.
      await state(P.match, T.match, "ok", CHAIN, SONNET);
      await delivery(P.match, T.match, "refused_edited", { chain: CHAIN, delegation: SONNET });
      assert.equal(byName(await read(app, s)).match!.state, "matches", "the profile is right; an older refusal does not outrank it");
    });

    test("a delegation is compared only when one is saved; a chain is compared in order", async () => {
      const app = appOnce(); const s = await freshOwner(app, "dror");
      await seedTrips();
      await state(P.match, T.match, "ok", CHAIN, LUNA);
      await state(P.other, T.other, "ok", [LUNA, SONNET, HAIKU]);
      await desired(CHAIN);
      let lines = byName(await read(app, s));
      assert.equal(lines.match!.state, "matches", "no delegation saved: whatever the profile holds is fine");
      assert.equal(lines.other!.state, "pending", "same entries, another order");
      await pool.query("DELETE FROM control_plane.companion_model_desired");
      await desired(CHAIN, SONNET);
      lines = byName(await read(app, s));
      assert.equal(lines.match!.state, "pending", "a saved delegation the profile does not hold");
      assert.deepEqual(lines.match!.delegation, LUNA);
    });

    test("nothing saved: no judgement, no pending; a profile may hold a provider the owner cannot save", async () => {
      const app = appOnce(); const s = await freshOwner(app, "dror");
      await seedTrips();
      const odd = [{ provider: "custom-gateway", model: "local/model-1" }, SONNET];
      await state(P.match, T.match, "ok", odd);
      await state(P.unread, T.unread, "unreadable", null);
      await delivery(P.edited, T.edited, "refused_edited", { chain: CHAIN, delegation: null });
      const body = await read(app, s);
      const lines = byName(body);
      assert.equal(body.pending, 0);
      assert.equal(body.desired, null);
      for (const line of body.trips) assert.equal(line.state, "nothing_wanted", line.tripName);
      assert.deepEqual(lines.match!.chain, odd, "shown as the profile holds it");
      assert.equal(lines.unread!.chain, null);
      assert.equal(lines.unread!.reason, "unreadable");
      // More than nine entries, or a provider that is not shaped like one, is not read.
      await state(P.other, T.other, "ok", Array.from({ length: 10 }, (_, i) => ({ provider: "openrouter", model: `vendor/m${i}` })));
      await state(P.waiting, T.waiting, "ok", [{ provider: "Has Space", model: "m" }]);
      const again = byName(await read(app, s));
      assert.deepEqual([again.other!.chain, again.waiting!.chain], [null, null]);
    });

    test("a saved row that fails its own check is loud: every trip is refused as invalid, and saving a good one clears it", async () => {
      const app = appOnce(); const s = await freshOwner(app, "dror");
      await seedTrips();
      await state(P.match, T.match, "ok", CHAIN);
      await pool.query("INSERT INTO control_plane.companion_model_desired (id, chain, updated_by) VALUES (true, $1::jsonb, 'test')", [JSON.stringify([{ provider: "gemini", model: "m" }])]);
      const body = await read(app, s);
      assert.equal(body.desired, null);
      assert.equal(body.desiredProblem, "saved_chain_invalid");
      assert.ok(body.trips.length > 0 && body.trips.every((t) => t.state === "refused_invalid" && t.reason === "saved_chain_invalid"));
      assert.equal(body.pending, body.trips.length);
      assert.equal((await send(app, "PUT", URL_, asSession(s), { chain: CHAIN })).statusCode, 200);
      const fixed = await read(app, s);
      assert.equal(fixed.desiredProblem, null);
      assert.equal(byName(fixed).match!.state, "matches");
    });

    test("AC-9: no profile name is in any response, log line or audit row", async () => {
      logLines.length = 0; bodies.length = 0;
      const app = appOnce(); const s = await freshOwner(app, "dror");
      await seedTrips();
      await desired(CHAIN);
      await state(P.match, T.match, "ok", CHAIN);
      await state(P.edited, T.edited, "ok", [LUNA]);
      await delivery(P.edited, T.edited, "refused_edited", { chain: CHAIN, delegation: null });
      await state(SHARED, null, "unreadable", null);
      await state(P.hostile, T.hostile, "ok", [{ provider: `PROFMARK-${suffix}`, model: "m" }]);
      await read(app, s);
      await send(app, "PUT", URL_, asSession(s), { chain: CHAIN });
      await send(app, "PUT", URL_, asSession(s), { chain: [{ provider: P.match, model: "m" }] });
      await send(app, "PUT", URL_, asSession(s), { chain: CHAIN, profile: P.match });
      await send(app, "DELETE", URL_, asSession(s));
      await send(app, "GET", "/v1/owner/models/functions", asSession(s));
      await send(app, "GET", "/v1/owner/trips", asSession(s));
      const audit = await pool.query("SELECT action, target_ref, evidence::text AS evidence FROM control_plane.audit_events WHERE actor_ref = $1", [`owner:${s.ownerId}`]);
      const everything = [...bodies, ...logLines, JSON.stringify(audit.rows)].join("\n");
      assert.ok(!everything.includes("profmark-"), "a profile name appears where it must not");
      assert.ok(!everything.includes("PROFMARK"), "a stored provider that was never shaped like one appears where it must not");
      assert.ok(!everything.includes("<script>"));
    });
  });
});
