/**
 * Owner dashboard F1 (docs/specs/sprint-10/x-owner-f1-ledger-coverage.md): what the cost totals leave out.
 * AC-2: the companions the sweep could not read, by trip and reason, and the no-cost calls split by why, adding up to the usage
 * report's own `unpricedCalls`. AC-3: a Hermes profile's name is in no response.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { validateArchitectureProfile } from "../src/config.js";
import { applyMigrations } from "../src/migrations.js";
import { createOwnerAccount, createOwnerKey } from "../src/owner-auth.js";
import type { OwnerDependencies } from "../src/owner-routes.js";
import { parseUsageQuery, usageCoverage, usageReport } from "../src/owner-usage-queries.js";
import { insertPrice, parsePriceInput, recordUsageEvent } from "../src/usage-ledger.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const skip = !testDatabaseUrl();
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const HOST = "owner.example.test";
const suffix = randomBytes(4).toString("hex");
const id = (prefix: string) => `${prefix}_${suffix}${randomBytes(6).toString("hex")}`;
const profile = validateArchitectureProfile({
  version: 1, environment: "test", public_api: { bind_host: "127.0.0.1", port: 4310 },
  worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: 4311 },
  database: { connection_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
  adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" },
  test_resources: { enabled: false },
});
const onHost = (extra: Record<string, string> = {}) => ({ host: HOST, "x-kinerary-owner-vhost": "1", ...extra });

let pool: pg.Pool;
let readKey = "";
const apps: Array<ReturnType<typeof buildApp>> = [];
const NOW = Date.parse("2026-12-10T12:00:00Z");
const T1 = id("trip"); const T2 = id("trip"); const T3 = id("trip");
const SLUG1 = `cov-one-${suffix}`; const SLUG2 = `cov-two-${suffix}`;
// Profile names a response must never carry.
const P_REFUSED = `covp-refused-${suffix}`; const P_ABSENT = `covp-absent-${suffix}`; const P_OK = `covp-ok-${suffix}`; const P_SHARED = `covp-shared-${suffix}`;
const D = (day: string) => new Date(`${day}T12:00:00Z`);
const RANGE = "from=2026-12-01&to=2026-12-10";

function app() {
  const deps: OwnerDependencies = { db: pool, origin: `https://${HOST}`, host: HOST, secureCookies: true, sessionTtlSeconds: 3600, log: () => {}, now: () => NOW };
  const built = buildApp(profile, { owner: deps, log: () => {} });
  apps.push(built);
  return built;
}
const get = (path: string, headers: Record<string, string> = {}) => app().inject({ method: "GET", url: path, headers: onHost(headers) });
const bearer = () => ({ authorization: `Bearer ${readKey}` });

async function seed(): Promise<void> {
  await pool.query("DELETE FROM control_plane.model_usage_events");
  await pool.query("DELETE FROM control_plane.model_prices");
  await pool.query("DELETE FROM control_plane.companion_usage_reads");
  const priced = parsePriceInput({ provider: "claude", model: "model-a", input: "3", output: "15", from: "2026-11-01" }, new Date(), { allowPast: true });
  assert.ok(priced.ok);
  if (priced.ok) await insertPrice(pool, priced, "test");
  const ev = (over: Partial<Parameters<typeof recordUsageEvent>[1]>) =>
    recordUsageEvent(pool, { service: "relay.interpret", outcome: "ok", provider: "claude", model: "model-a", occurredAt: D("2026-12-05"), tripId: T1, ...over });
  await ev({ inputTokens: 1000, outputTokens: 100 });                                                   // priced from the table
  await ev({ inputTokens: 10, outputTokens: 1, reportedCostUsd: 0.02, costSource: "reported" });        // the provider's own figure
  await ev({ provider: "openai-codex", model: "gpt-x", inputTokens: 500, outputTokens: 50, calls: 7, service: "companion" });  // no price: 7 calls
  await ev({ provider: "openai-codex", model: "gpt-x", inputTokens: 5, outputTokens: 5, tripId: T2, calls: 2, service: "companion" }); // no price, other trip
  await ev({ service: "enrichment", provider: null, model: null });                                     // a one-shot: no tokens
  await ev({ service: "enrichment", provider: null, model: null, tripId: T2, outcome: "failed" });      // and another
  await ev({ inputTokens: 100, outputTokens: 10, provider: "claude", model: "model-a", occurredAt: D("2026-12-20") }); // outside the range
  // A companion row whose cost the next reading books: written straight, as the worker writes it.
  await pool.query(
    `INSERT INTO control_plane.model_usage_events (id, occurred_at, trip_id, service, provider, model, input_tokens, output_tokens, outcome, calls, cost_source)
     VALUES ($1, $2, $3, 'companion', 'claude', 'model-a', 900, 90, 'ok', 4, 'deferred')`,
    [`usg_${randomBytes(12).toString("hex")}`, D("2026-12-06"), T1]);
  const read = (p: string, trip: string | null, status: string, checkedMinutesAgo: number, changedDaysAgo: number) => pool.query(
    "INSERT INTO control_plane.companion_usage_reads (profile, trip_id, status, checked_at, changed_at) VALUES ($1, $2, $3, $4, $5)",
    [p, trip, status, new Date(NOW - checkedMinutesAgo * 60_000), new Date(NOW - changedDaysAgo * 86_400_000)]);
  await read(P_REFUSED, T1, "refused", 4, 9);
  await read(P_ABSENT, T2, "absent", 4, 2);
  await read(P_OK, T3, "ok", 3, 30);
  await read(P_SHARED, null, "unreadable", 4, 1);
}

describe("owner dashboard F1: usage coverage", { skip: skip ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  before(async () => {
    pool = testPool();
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
      await applyMigrations(client, migrationsDir);
    } finally { client.release(); }
    await pool.query("INSERT INTO control_plane.trips(id,slug,lifecycle_state,title) VALUES ($1,$2,'active','t'), ($3,$4,'active','t'), ($5,$6,'active','t')", [T1, SLUG1, T2, SLUG2, T3, `cov-three-${suffix}`]);
    // The trips NAME their profiles, as live ones do: without this the sweep of /v1/owner/trips below would prove nothing.
    for (const [trip, name] of [[T1, P_REFUSED], [T2, P_ABSENT], [T3, P_OK]]) await pool.query("UPDATE control_plane.trips SET hermes_profile = $2 WHERE id = $1", [trip, name]);
    const created = await createOwnerAccount(pool, `cov${suffix}`, "correct horse battery staple");
    assert.equal(created.ok, true);
    const owner = await pool.query<{ id: string }>("SELECT id FROM control_plane.owner_accounts WHERE username = $1", [`cov${suffix}`]);
    readKey = (await createOwnerKey(pool, owner.rows[0]!.id, "read key", "read")).secret;
  });
  after(async () => {
    for (const a of apps) await a.close().catch(() => {});
    await pool.end();
  });
  beforeEach(seed);

  test("AC-2: the no-cost calls are split by why, and the split adds up to the usage report's unpriced calls", async () => {
    const response = await get(`/v1/owner/usage/coverage?${RANGE}`, bearer());
    assert.equal(response.statusCode, 200, response.body);
    const body = response.json() as { noCost: Record<string, number>; range: unknown };
    assert.deepEqual(body.range, { from: "2026-12-01", to: "2026-12-10" });
    assert.deepEqual(body.noCost, { total: 15, noPrice: 9, deferred: 4, noTokens: 2 });
    const parsed = parseUsageQuery({ by: "service", from: "2026-12-01", to: "2026-12-10" }, new Date(NOW));
    assert.ok(parsed.ok);
    if (parsed.ok) {
      const report = await usageReport(pool, parsed.query);
      assert.equal(report.totals.unpricedCalls, body.noCost.total);
      assert.equal(body.noCost.noPrice + body.noCost.deferred + body.noCost.noTokens, body.noCost.total);
    }
  });

  test("AC-2: companions not read are listed by trip with a closed reason and since when; one with no single trip is counted", async () => {
    const body = (await get(`/v1/owner/usage/coverage?${RANGE}`, bearer())).json() as { companions: { lastCheckedAt: string; stale: boolean; read: number; notRead: Array<Record<string, unknown>>; notReadUnassigned: number }; sources: unknown[] };
    assert.equal(body.companions.read, 1);
    assert.equal(body.companions.notReadUnassigned, 1);
    assert.equal(body.companions.stale, false);
    assert.equal(body.companions.lastCheckedAt, new Date(NOW - 3 * 60_000).toISOString());
    assert.deepEqual(body.companions.notRead.map((r) => [r.tripId, r.slug, r.reason, r.since]), [
      [T1, SLUG1, "refused", new Date(NOW - 9 * 86_400_000).toISOString()],
      [T2, SLUG2, "absent", new Date(NOW - 2 * 86_400_000).toISOString()],
    ]);
    assert.ok(body.sources.length >= 4);
  });

  test("one trip's coverage is that trip's calls and that trip's companion", async () => {
    const body = (await get(`/v1/owner/usage/coverage?${RANGE}&trip=${T2}`, bearer())).json() as { noCost: Record<string, number>; companions: { notRead: Array<{ tripId: string }>; notReadUnassigned: number; read: number } };
    assert.deepEqual(body.noCost, { total: 3, noPrice: 2, deferred: 0, noTokens: 1 });
    assert.deepEqual(body.companions.notRead.map((r) => r.tripId), [T2]);
    assert.deepEqual([body.companions.notReadUnassigned, body.companions.read], [0, 0]);
  });

  test("inside one user the split is over that user's calls, as the page's totals are", async () => {
    const U = `user_${suffix}${randomBytes(6).toString("hex")}`;
    await pool.query("INSERT INTO control_plane.users(id,status,display_name) VALUES ($1,'active','Coverage Person') ON CONFLICT DO NOTHING", [U]);
    await recordUsageEvent(pool, { service: "relay.interpret", outcome: "ok", provider: "claude", model: "no-price-model", occurredAt: D("2026-12-05"), tripId: T1, userId: U, inputTokens: 10, outputTokens: 1 });
    await recordUsageEvent(pool, { service: "enrichment", outcome: "ok", provider: "hermes", model: null, occurredAt: D("2026-12-05"), tripId: T1, userId: U });
    const body = (await get(`/v1/owner/usage/coverage?${RANGE}&user=${U}`, bearer())).json() as { noCost: Record<string, number>; filters: unknown };
    assert.deepEqual(body.filters, { trip: null, user: U });
    assert.deepEqual(body.noCost, { total: 2, noPrice: 1, deferred: 0, noTokens: 1 });
    const parsed = parseUsageQuery({ by: "service", from: "2026-12-01", to: "2026-12-10", user: U }, new Date(NOW));
    assert.ok(parsed.ok);
    if (parsed.ok) assert.equal((await usageReport(pool, parsed.query)).totals.unpricedCalls, body.noCost.total);
    assert.equal((await get(`/v1/owner/usage/coverage?${RANGE}&user=not-a-user`, bearer())).statusCode, 400);
  });

  test("a trip with no companion is said to have none; it is never read as 'nothing has been checked'", async () => {
    const lonely = `trip_${suffix}${randomBytes(6).toString("hex")}`;
    await pool.query("INSERT INTO control_plane.trips(id,slug,lifecycle_state,title) VALUES ($1,$2,'active','t')", [lonely, `cov-lonely-${suffix}`]);
    const body = (await get(`/v1/owner/usage/coverage?${RANGE}&trip=${lonely}`, bearer())).json() as { companions: { known: boolean; stale: boolean; lastCheckedAt: string | null; read: number; notRead: unknown[] } };
    assert.deepEqual([body.companions.known, body.companions.stale, body.companions.read, body.companions.notRead.length], [false, false, 0, 0]);
    assert.equal(body.companions.lastCheckedAt, new Date(NOW - 3 * 60_000).toISOString(), "the last check is the sweep's, not this trip's");
    const all = (await get(`/v1/owner/usage/coverage?${RANGE}`, bearer())).json() as { companions: { known: boolean } };
    assert.equal(all.companions.known, true);
    const withOne = (await get(`/v1/owner/usage/coverage?${RANGE}&trip=${T2}`, bearer())).json() as { companions: { known: boolean } };
    assert.equal(withOne.companions.known, true);
  });

  test("a check that is old, or was never made, is said to be stale", async () => {
    await pool.query("UPDATE control_plane.companion_usage_reads SET checked_at = $1", [new Date(NOW - 31 * 60_000)]);
    assert.equal(((await get(`/v1/owner/usage/coverage?${RANGE}`, bearer())).json() as { companions: { stale: boolean } }).companions.stale, true);
    await pool.query("DELETE FROM control_plane.companion_usage_reads");
    const none = (await get(`/v1/owner/usage/coverage?${RANGE}`, bearer())).json() as { companions: { stale: boolean; lastCheckedAt: string | null; notRead: unknown[] } };
    assert.deepEqual([none.companions.stale, none.companions.lastCheckedAt, none.companions.notRead.length], [true, null, 0]);
  });

  test("AC-3: no response carries a Hermes profile name", async () => {
    for (const path of [`/v1/owner/usage/coverage?${RANGE}`, `/v1/owner/usage/coverage?${RANGE}&trip=${T1}`, `/v1/owner/usage?by=trip&${RANGE}`, "/v1/owner/trips", "/v1/owner/accounts"]) {
      const response = await get(path, bearer());
      assert.equal(response.statusCode, 200, `${path}: ${response.body.slice(0, 120)}`);
      for (const name of [P_REFUSED, P_ABSENT, P_OK, P_SHARED, "covp-"]) assert.ok(!response.body.includes(name), `${path} carries a profile name`);
    }
  });

  test("the route is an owner route: another host, no credential and a bad range are refused as the usage report refuses them", async () => {
    assert.equal((await app().inject({ method: "GET", url: `/v1/owner/usage/coverage?${RANGE}`, headers: { host: "organizer.example.test", ...bearer() } })).statusCode, 404);
    assert.equal((await get(`/v1/owner/usage/coverage?${RANGE}`)).statusCode, 401);
    assert.equal((await get(`/v1/owner/usage/coverage?${RANGE}`, { cookie: "kit_session=an-organizer-session" })).statusCode, 401);
    assert.equal((await get(`/v1/owner/usage/coverage?${RANGE}`, { "x-api-key": "the-admin-key" })).statusCode, 401);
    for (const bad of ["from=2026-02-30", "from=2026-12-10&to=2026-12-01", "trip=not-a-trip"]) {
      assert.equal((await get(`/v1/owner/usage/coverage?${bad}`, bearer())).statusCode, 400, bad);
    }
    const audit = await pool.query("SELECT count(*)::int AS n FROM control_plane.audit_events WHERE action = 'owner.read.usage' AND target_ref = 'usage_coverage'");
    assert.ok(audit.rows[0].n >= 1, "a read of the coverage is audited");
  });

  test("the query alone: nothing recorded and nothing swept is an empty, stale answer, never an error", async () => {
    await pool.query("DELETE FROM control_plane.model_usage_events");
    await pool.query("DELETE FROM control_plane.companion_usage_reads");
    const out = await usageCoverage(pool, { from: D("2026-12-01"), until: D("2026-12-11"), tripId: null, userId: null }, new Date(NOW));
    assert.deepEqual(out.noCost, { total: 0, noPrice: 0, deferred: 0, noTokens: 0 });
    assert.deepEqual([out.companions.read, out.companions.notRead.length, out.companions.stale], [0, 0, true]);
  });
});
