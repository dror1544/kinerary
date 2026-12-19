/**
 * The owner dashboard, slice S2 (docs/specs/sprint-10/x-owner-dashboard.md): the usage ledger and its prices, against a real database.
 *
 *   - the ledger holds counts, closed words and ids and nothing a person wrote or a model said (a marker put in the prompt, the answer
 *     and a failure's detail appears in no column);
 *   - where a provider reported no cost, it is computed at read time from DATED prices (a price change does not rewrite history; the
 *     reported-cost rule is in usage-ledger-reported-cost.test.ts); an unpriced call is unknown cost,
 *     counted, and never summed as zero (AC-4: trip, service, user, model and day slices all give the same grand total);
 *   - the owner routes keep S1's gates: the owner host and its vhost header, an owner credential (an organizer's cookie is nothing),
 *     the read scope, and each read leaves an audit row;
 *   - the operator command sets and lists prices and refuses what is not a price.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { validateArchitectureProfile } from "../src/config.js";
import { applyMigrations } from "../src/migrations.js";
import type { RunnerResult, StructuredModelRunner } from "../src/model-runner.js";
import { createOwnerAccount, createOwnerKey, createOwnerSession } from "../src/owner-auth.js";
import type { OwnerDependencies } from "../src/owner-routes.js";
import { parseUsageQuery, usageReport, type UsageGroup } from "../src/owner-usage-queries.js";
import { databaseUsageLedger, insertPrice, parsePriceInput, recordUsageEvent, withUsageLedger } from "../src/usage-ledger.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const url = testDatabaseUrl();
const skip = !url;
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const cli = fileURLToPath(new URL("../src/owner-cli.ts", import.meta.url));
const HOST = "owner.example.test";
const ORIGIN = `https://${HOST}`;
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
const apps: Array<ReturnType<typeof buildApp>> = [];

const T1 = id("trip");
const T2 = id("trip");
const U1 = id("user");
const U2 = id("user");
const SLUG1 = `usage-one-${suffix}`;

function parseOk(raw: Record<string, unknown>) {
  const parsed = parseUsageQuery({ by: "service", ...raw }, new Date());
  assert.ok(parsed.ok);
  return parsed.ok ? parsed.query : (undefined as never);
}

function app() {
  const deps: OwnerDependencies = { db: pool, origin: ORIGIN, host: HOST, secureCookies: true, sessionTtlSeconds: 3600, log: () => {} };
  const built = buildApp(profile, { owner: deps });
  apps.push(built);
  return built;
}

function run(args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", cli, ...args], { env: { ...process.env, CONTROL_PLANE_TEST_DATABASE_URL: url }, stdio: ["pipe", "pipe", "pipe"] });
    let out = ""; let err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out, err }));
    child.stdin.end("");
  });
}

const at = (iso: string) => new Date(iso);
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const FUTURE_1 = inDays(2);
const FUTURE_2 = inDays(5);
const PAST = inDays(-3);
const D = (day: string) => new Date(`${day}T12:00:00Z`);

/** The fixture the AC-4 test reads: a mid-range price change, an unpriced model, a priced-zero model, no trip, no user, no model. */
async function seedLedger(): Promise<void> {
  await pool.query("DELETE FROM control_plane.model_usage_events");
  await pool.query("DELETE FROM control_plane.model_prices");
  const price = async (provider: string, model: string, from: string, input: string, output: string) => {
    const parsed = parsePriceInput({ provider, model, input, output, from }, new Date(), { allowPast: true });
    assert.ok(parsed.ok);
    if (parsed.ok) assert.equal(await insertPrice(pool, parsed, "test"), true);
  };
  await price("claude", "model-a", "2026-12-01", "3", "15");
  await price("claude", "model-a", "2026-12-05", "6", "30");
  await price("openrouter", "vendor/free", "2026-12-01", "0", "0");
  const ev = (over: Partial<Parameters<typeof recordUsageEvent>[1]>) =>
    recordUsageEvent(pool, { service: "relay.interpret", outcome: "ok", provider: "claude", model: "model-a", ...over });
  await ev({ occurredAt: D("2026-12-02"), tripId: T1, userId: U1, inputTokens: 1_000_000, outputTokens: 100_000 });              // 3 + 1.5 = 4.5
  await ev({ occurredAt: D("2026-12-06"), tripId: T1, userId: U1, service: "relay.extract", inputTokens: 1_000_000, outputTokens: 0 }); // new price: 6
  await ev({ occurredAt: D("2026-12-03"), tripId: T2, userId: U2, provider: "openrouter", model: "vendor/free", inputTokens: 500, outputTokens: 500 }); // priced at 0
  await ev({ occurredAt: D("2026-12-03"), model: "model-b", inputTokens: 100, outputTokens: 10, service: "relay.vision" });        // no price: unknown; no trip, no user
  await ev({ occurredAt: D("2026-12-04"), tripId: T1 });                                                                         // no token counts: unknown
  await ev({ occurredAt: D("2026-12-04"), provider: null, model: null, tripId: T2, outcome: "timed_out", service: "relay.judge" }); // no model at all
  await ev({ occurredAt: D("2026-11-30"), tripId: T1, userId: U1, inputTokens: 1000, outputTokens: 1000 });                       // before the first price: unknown
  await ev({ occurredAt: D("2026-12-20"), tripId: T1, userId: U1, inputTokens: 999_999_999, outputTokens: 1 });                   // outside the range
}

describe("owner dashboard S2: usage ledger", { skip: skip ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  before(async () => {
    pool = testPool();
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
      await applyMigrations(client, migrationsDir);
    } finally { client.release(); }
    await pool.query("INSERT INTO control_plane.users(id,status,display_name) VALUES ($1,'active','Ledger Person One'), ($2,'active','Ledger Person Two')", [U1, U2]);
    await pool.query("INSERT INTO control_plane.trips(id,slug,lifecycle_state,title) VALUES ($1,$2,'active','t'), ($3,$4,'active','t')", [T1, SLUG1, T2, `usage-two-${suffix}`]);
  });
  after(async () => {
    for (const a of apps) await a.close().catch(() => {});
    await pool.end();
  });

  describe("what the ledger holds", () => {
    test("a call that carries a marker in its prompt, its answer and its failure detail leaves it in NO column of the row", async () => {
      await pool.query("DELETE FROM control_plane.model_usage_events");
      const results: RunnerResult<unknown>[] = [
        { ok: true, value: { said: "ANSWER-MARKER" }, attempts: 1, ms: 10, usage: { inputTokens: 5, outputTokens: 6 } },
        { ok: false, reason: "BAD_OUTPUT", detail: "DETAIL-MARKER", attempts: 1, ms: 11 },
      ];
      let n = 0;
      const ledger = databaseUsageLedger(pool);
      const runner = withUsageLedger({
        describe: () => ({ provider: "claude", model: "model-a" }),
        run: async () => results[n++] as never,
      } satisfies StructuredModelRunner, ledger);
      for (let i = 0; i < 2; i += 1) {
        await runner.run({ task: "interpret", prompt: "PROMPT-MARKER Maya +972500000000 booking ABC123", parse: (raw) => raw, attribution: { tripId: T1, userId: U1 } });
      }
      await ledger.flush();
      const rows = (await pool.query("SELECT row_to_json(t)::text AS j FROM control_plane.model_usage_events t")).rows.map((r) => r.j as string);
      assert.equal(rows.length, 2);
      for (const row of rows) {
        assert.doesNotMatch(row, /MARKER|Maya|972500|ABC123/);
      }
      const columns = (await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='control_plane' AND table_name='model_usage_events' ORDER BY 1")).rows.map((r) => r.column_name);
      assert.deepEqual(columns, ["cached_tokens", "calls", "cost_source", "id", "input_tokens", "latency_ms", "model", "occurred_at", "outcome", "output_tokens", "provider", "reported_cost_usd", "service", "source_key", "total_tokens", "trip_id", "used_fallback", "user_id"]);
      assert.deepEqual((await pool.query("SELECT outcome FROM control_plane.model_usage_events ORDER BY outcome")).rows.map((r) => r.outcome), ["bad_output", "ok"]);
    });

    test("recording is a fire-and-forget: a database that rejects the write does not touch the call, and the log line carries the SQLSTATE only", async () => {
      const lines: string[] = [];
      const broken = { query: async () => { throw Object.assign(new Error("password=hunter2 host=db.internal"), { code: "42P01" }); } };
      const ledger = databaseUsageLedger(broken, (line) => lines.push(line));
      const result: RunnerResult<unknown> = { ok: true, value: 1, attempts: 1, ms: 1 };
      const runner = withUsageLedger({ describe: () => ({ provider: "claude", model: "m" }), run: async () => result as never }, ledger);
      assert.equal(await runner.run({ task: "interpret", prompt: "p", parse: (raw) => raw }), result);
      await ledger.flush();
      assert.equal(lines.length, 1);
      assert.match(lines[0]!, /42P01/);
      assert.doesNotMatch(lines[0]!, /hunter2|db\.internal/);
    });

    test("a lock on the ledger does not starve the pool it shares: an unrelated query still answers at once, the writes time out with their SQLSTATE, and the overflow is dropped and counted once", async () => {
      await pool.query("DELETE FROM control_plane.model_usage_events");
      const lines: string[] = [];
      const ledger = databaseUsageLedger(pool, (line) => lines.push(line), { timeoutMs: 400 });
      const locker = await pool.connect();
      try {
        await locker.query("BEGIN");
        await locker.query("LOCK TABLE control_plane.model_usage_events IN ACCESS EXCLUSIVE MODE");
        for (let i = 0; i < 150; i += 1) ledger.record({ service: "relay.interpret", outcome: "ok", provider: "claude", model: "m" });
        await new Promise((resolve) => setTimeout(resolve, 100));
        const started = Date.now();
        const unrelated = await pool.query("SELECT 1 AS one");
        assert.equal(unrelated.rows[0].one, 1);
        assert.ok(Date.now() - started < 500, `an unrelated query answered in ${Date.now() - started} ms`);
        // Only the ledger's two connections and the locker's are in use: there are free ones in the pool.
        assert.ok(pool.totalCount - pool.idleCount <= 3, `${pool.totalCount - pool.idleCount} connections busy`);
        await new Promise((resolve) => setTimeout(resolve, 700));
        assert.ok(lines.some((line) => line.includes("usage_ledger.write_failed") && (line.includes("55P03") || line.includes("57014"))), "a write that waited out its lock timeout is logged with its timeout SQLSTATE (lock_not_available or query_canceled)");
      } finally {
        await locker.query("ROLLBACK").catch(() => {});
        locker.release();
      }
      await ledger.flush();
      const dropped = lines.filter((line) => line.includes("usage_ledger.dropped"));
      assert.equal(dropped.length, 1, "one line for the whole burst");
      assert.match(dropped[0]!, /"count":50/);
    });

    test("the database refuses what is not a row of the ledger's shape: free-text service, unknown outcome, a bad trip id", async () => {
      const insert = (service: string, outcome: string, trip: string | null) => pool.query(
        "INSERT INTO control_plane.model_usage_events (id, service, outcome, trip_id) VALUES ($1, $2, $3, $4)",
        [`usg_${randomBytes(12).toString("hex")}`, service, outcome, trip],
      );
      await assert.rejects(insert("a free text service with spaces", "ok", null));
      await assert.rejects(insert("relay.interpret", "the model said no", null));
      await assert.rejects(insert("relay.interpret", "ok", "not-a-trip"));
      await insert("relay.interpret", "ok", `trip_${suffix}neverexisted`); // no foreign key: a deleted trip does not erase its cost
    });

    test("the same source key written twice is one row; a value of the wrong shape becomes empty rather than losing the call", async () => {
      await pool.query("DELETE FROM control_plane.model_usage_events");
      const event = { service: "companion", outcome: "ok" as const, provider: "hermes", model: "m", inputTokens: 1, outputTokens: 1, sourceKey: "session-1:turn-1" };
      assert.equal(await recordUsageEvent(pool, event), true);
      assert.equal(await recordUsageEvent(pool, event), false);
      await recordUsageEvent(pool, { service: "relay.interpret", outcome: "ok", tripId: "a slug, not an id", model: "has a space" });
      const row = (await pool.query("SELECT trip_id, model FROM control_plane.model_usage_events WHERE service = 'relay.interpret'")).rows[0];
      assert.deepEqual(row, { trip_id: null, model: null });
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.model_usage_events")).rows[0].n, 2);
    });
  });

  describe("cost, from dated prices", () => {
    before(seedLedger);
    const range = (raw: Record<string, unknown> = {}) => {
      const parsed = parseUsageQuery({ from: "2026-11-30", to: "2026-12-10", ...raw }, new Date("2026-12-11T00:00:00Z"));
      assert.ok(parsed.ok, JSON.stringify(parsed));
      return parsed.ok ? parsed.query : (undefined as never);
    };

    test("every slice gives the same grand total, and its rows add up to it (AC-4), with NULL trip, user and model, an unpriced model and a price change in the range", async () => {
      const slices: UsageGroup[] = ["trip", "service", "user", "model", "day"];
      const reports = await Promise.all(slices.map((by) => usageReport(pool, range({ by }))));
      const totals = reports[0]!.totals;
      assert.equal(totals.calls, 7, "the call outside the range is not counted");
      assert.equal(Number(totals.costUsd), 10.5, "4.5 at the first price, 6 at the second, 0 for the free model");
      assert.equal(totals.unpricedCalls, 4, "an unpriced model, no token counts, no model at all, and a call before the first price");
      for (const r of reports) {
        assert.deepEqual(r.totals, totals, `${r.by}: same grand total`);
        assert.equal(r.rows.reduce((n, row) => n + row.calls, 0), totals.calls, `${r.by}: calls add up`);
        assert.equal(r.rows.reduce((n, row) => n + row.unpricedCalls, 0), totals.unpricedCalls, `${r.by}: unpriced add up`);
        assert.equal(r.rows.reduce((n, row) => n + Number(row.costUsd ?? 0), 0), Number(totals.costUsd), `${r.by}: cost adds up`);
        assert.equal(r.rows.reduce((n, row) => n + row.inputTokens, 0), totals.inputTokens, `${r.by}: input tokens add up`);
        assert.equal(r.truncated, false);
      }
    });

    test("the price in force at the CALL's time prices it: a later price change moves no earlier call", async () => {
      const day = await usageReport(pool, range({ by: "day" }));
      const cost = Object.fromEntries(day.rows.map((r) => [r.key, r.costUsd]));
      assert.equal(Number(cost["2026-12-02"]), 4.5);
      assert.equal(Number(cost["2026-12-06"]), 6);
      assert.equal(cost["2026-11-30"], null, "before the first price: unknown, not 0");
    });

    test("a group with no priced call has cost null, never 0; a priced-zero model is 0", async () => {
      const model = await usageReport(pool, range({ by: "model" }));
      const byKey = Object.fromEntries(model.rows.map((r) => [r.key, r]));
      assert.equal(byKey["claude/model-b"]!.costUsd, null);
      assert.equal(byKey["claude/model-b"]!.unpricedCalls, 1);
      assert.notEqual(byKey["openrouter/vendor/free"]!.costUsd, null);
      assert.equal(Number(byKey["openrouter/vendor/free"]!.costUsd), 0);
      assert.equal(byKey["openrouter/vendor/free"]!.unpricedCalls, 0);
      assert.ok(model.rows.some((r) => r.key === null), "calls with no model are their own group (key null)");
    });

    test("a trip or user with no id is an `unattributed` group, and a trip's slug and a person's name label their groups", async () => {
      const trip = await usageReport(pool, range({ by: "trip" }));
      assert.ok(trip.rows.some((r) => r.key === null && r.calls === 1), "the call with no trip");
      assert.equal(trip.rows.find((r) => r.key === T1)!.label, SLUG1);
      const user = await usageReport(pool, range({ by: "user" }));
      assert.equal(user.rows.find((r) => r.key === U1)!.label, "Ledger Person One");
    });

    test("the same slices inside one trip and one user add up to that trip's and user's own totals", async () => {
      const oneTrip = await usageReport(pool, range({ by: "service", trip: T1 }));
      assert.equal(oneTrip.totals.calls, 4);
      assert.equal(oneTrip.rows.reduce((n, r) => n + r.calls, 0), 4);
      const oneUser = await usageReport(pool, range({ by: "model", user: U1 }));
      assert.equal(oneUser.totals.calls, 3);
      assert.equal(Number(oneUser.totals.costUsd), 10.5 - 0);
    });

    test("unpriced models are listed so the owner knows what to price; the whole-ledger start is reported", async () => {
      const report = await usageReport(pool, range({ by: "service" }));
      assert.deepEqual(report.unpricedModels.map((m) => `${m.provider}/${m.model}:${m.calls}`).sort(), ["claude/model-a:1", "claude/model-b:1", "null/null:1"].sort());
      assert.equal(report.firstRecordedAt, "2026-11-30T12:00:00.000Z");
    });

    test("a limit keeps the first rows by cost and says it truncated; the totals still cover every group", async () => {
      const report = await usageReport(pool, range({ by: "day", limit: "2" }));
      assert.equal(report.rows.length, 2);
      assert.equal(report.truncated, true);
      assert.equal(report.totals.calls, 7);
    });
  });

  describe("the routes", () => {
    let readKey = ""; let ownerCookie = ""; let ownerId = "";
    before(async () => {
      await seedLedger();
      await pool.query("DELETE FROM control_plane.owner_accounts");
      const made = await createOwnerAccount(pool, `s2-${suffix}`, "correct horse battery staple");
      assert.ok(made.ok);
      ownerId = (made as { ownerId: string }).ownerId;
      readKey = (await createOwnerKey(pool, ownerId, "read key", "read")).secret;
      ownerCookie = `kit_owner_session=${encodeURIComponent((await createOwnerSession(pool, ownerId, 3600)).token)}`;
    });
    const get = (path: string, headers: Record<string, string> = {}) => app().inject({ method: "GET", url: path, headers: onHost(headers) });
    const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
    const QUERY = "/v1/owner/usage?by=service&from=2026-11-30&to=2026-12-10";

    test("a read key gets the report: 200, no-store, totals and rows, and the read is audited", async () => {
      const response = await get(QUERY, bearer(readKey));
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.headers["cache-control"], "no-store");
      const body = response.json() as { totals: { calls: number; costUsd: string | null; unpricedCalls: number }; rows: unknown[]; by: string };
      assert.equal(body.by, "service");
      assert.equal(body.totals.calls, 7);
      assert.equal(Number(body.totals.costUsd), 10.5);
      assert.equal(body.totals.unpricedCalls, 4);
      const audit = await pool.query("SELECT target_ref FROM control_plane.audit_events WHERE action = 'owner.read.usage' AND actor_ref = $1", [`owner:${ownerId}`]);
      assert.ok(audit.rows.some((r) => r.target_ref === "usage_by_service"));
    });

    test("an owner session reads it too; the prices route lists dated prices", async () => {
      assert.equal((await get(QUERY, { cookie: ownerCookie })).statusCode, 200);
      const prices = await get("/v1/owner/prices", bearer(readKey));
      assert.equal(prices.statusCode, 200);
      const list = (prices.json() as { prices: Array<{ provider: string; model: string; effectiveFrom: string; inputUsdPerMillion: string }> }).prices;
      assert.equal(list.filter((p) => p.model === "model-a").length, 2, "both dated rows of the price change are kept");
      assert.ok(list.some((p) => p.provider === "openrouter" && p.model === "vendor/free" && Number(p.inputUsdPerMillion) === 0));
    });

    test("no credential, an organizer's session cookie, a bad key: 401 on both routes", async () => {
      for (const path of [QUERY, "/v1/owner/prices"]) {
        assert.equal((await get(path)).statusCode, 401, `${path} without a credential`);
        assert.equal((await get(path, { cookie: "kit_session=organizer-session-token" })).statusCode, 401, `${path} with an organizer's cookie`);
        assert.equal((await get(path, bearer("kok_" + "A".repeat(43)))).statusCode, 401, `${path} with an unknown key`);
        assert.equal((await get(path, bearer("not-a-key"))).statusCode, 401);
      }
    });

    test("the wrong host, or the owner host without nginx's vhost header: the answer of an unknown path, credential or not", async () => {
      for (const path of [QUERY, "/v1/owner/prices"]) {
        for (const headers of [{ host: "organizer.example.test" }, { host: HOST }]) {
          const real = await app().inject({ method: "GET", url: path, headers: { ...headers, ...bearer(readKey) } });
          const unknown = await app().inject({ method: "GET", url: "/v1/not-a-route", headers: { ...headers, ...bearer(readKey) } });
          assert.equal(real.statusCode, 404);
          assert.equal(real.body.replace(/Route \S+ not found/, ""), unknown.body.replace(/Route \S+ not found/, ""));
        }
      }
    });

    test("a malformed query is a 400 with a code, never the driver's message", async () => {
      for (const [query, code] of [
        ["by=password", "INVALID_GROUP"], ["from=2026-02-30", "INVALID_DATE"], ["from=2026-12-05&to=2026-12-01", "INVALID_RANGE"],
        ["trip=x%27%3B--", "INVALID_FILTER"], ["limit=abc", "INVALID_LIMIT"], ["by=trip&by=user", "INVALID_GROUP"],
      ] as const) {
        const response = await get(`/v1/owner/usage?${query}`, bearer(readKey));
        assert.equal(response.statusCode, 400, query);
        assert.deepEqual(response.json(), { error: code });
      }
    });

    test("nothing in a response is a prompt, an answer or a detail: the ledger never held one, and the body carries only counts, ids, labels and decimals", async () => {
      const response = await get("/v1/owner/usage?by=trip&from=2026-11-30&to=2026-12-10", bearer(readKey));
      assert.doesNotMatch(response.body, /MARKER|prompt|detail|password|secret/i);
      for (const row of (response.json() as { rows: Array<Record<string, unknown>> }).rows) {
        assert.deepEqual(Object.keys(row).sort(), ["calls", "computedCalls", "costSource", "costUsd", "estimatedCalls", "fallbackCalls", "inputTokens", "key", "label", "noTokenCalls", "okCalls", "outputTokens", "reportedCalls", "totalTokens", "unpricedCalls"]);
      }
    });

    describe("POST /v1/owner/prices", () => {
      const jsonType = { "content-type": "application/json" };
      const body = (model: string, extra: Record<string, unknown> = {}) => ({ provider: "claude", model, input: "3", output: "15", from: FUTURE_1, ...extra });
      const post = (payload: unknown, headers: Record<string, string> = {}, host: Record<string, string> = onHost()) =>
        app().inject({ method: "POST", url: "/v1/owner/prices", headers: { ...host, ...jsonType, ...headers }, payload: payload as never });
      const count = async (model: string) => (await pool.query("SELECT count(*)::int AS n FROM control_plane.model_prices WHERE model = $1", [model])).rows[0].n as number;
      let actKey = ""; let csrfCookie = ""; let csrf = ""; let sessionCookie = "";
      before(async () => {
        actKey = (await createOwnerKey(pool, ownerId, "act key", "act")).secret;
        const session = await createOwnerSession(pool, ownerId, 3600);
        csrf = session.csrf;
        sessionCookie = `kit_owner_session=${encodeURIComponent(session.token)}; kit_owner_csrf=${encodeURIComponent(csrf)}`;
        csrfCookie = sessionCookie;
      });

      test("an act key adds a dated price: 201 with the row, a row added, and an audit row naming the key and the price", async () => {
        const response = await post(body("post-act"), bearer(actKey));
        assert.equal(response.statusCode, 201, response.body);
        assert.equal(response.headers["cache-control"], "no-store");
        const row = (response.json() as { price: { provider: string; model: string; effectiveFrom: string; inputUsdPerMillion: string; outputUsdPerMillion: string; setBy: string } }).price;
        assert.equal(row.provider, "claude");
        assert.equal(row.model, "post-act");
        assert.equal(row.effectiveFrom, `${FUTURE_1}T00:00:00.000Z`);
        assert.equal(Number(row.inputUsdPerMillion), 3);
        assert.equal(Number(row.outputUsdPerMillion), 15);
        assert.equal(row.setBy, `owner:${ownerId}`);
        assert.equal(await count("post-act"), 1);
        const audit = await pool.query("SELECT evidence FROM control_plane.audit_events WHERE action = 'owner.price_set' AND actor_ref = $1 AND target_ref = 'claude/post-act'", [`owner:${ownerId}`]);
        assert.equal(audit.rowCount, 1);
        assert.equal(audit.rows[0].evidence.via, "key");
        assert.equal(audit.rows[0].evidence.effectiveFrom, `${FUTURE_1}T00:00:00.000Z`);
        assert.equal(audit.rows[0].evidence.inputUsdPerMillion, "3", "the audit row records the prices, not only the date");
        assert.equal(audit.rows[0].evidence.outputUsdPerMillion, "15");
        assert.equal(JSON.stringify(audit.rows[0].evidence).includes(actKey), false);
      });

      test("an owner session with its CSRF token may; without the token, or with a foreign Origin, it may not", async () => {
        const ok = await post(body("post-session"), { cookie: sessionCookie, "x-csrf-token": csrf });
        assert.equal(ok.statusCode, 201, ok.body);
        const audit = await pool.query("SELECT evidence FROM control_plane.audit_events WHERE action = 'owner.price_set' AND target_ref = 'claude/post-session'");
        assert.equal(audit.rows[0].evidence.via, "session");
        const noToken = await post(body("post-nocsrf"), { cookie: csrfCookie });
        assert.equal(noToken.statusCode, 403);
        assert.deepEqual(noToken.json(), { error: "CSRF_INVALID" });
        const wrongToken = await post(body("post-nocsrf"), { cookie: csrfCookie, "x-csrf-token": "x".repeat(40) });
        assert.equal(wrongToken.statusCode, 403);
        const foreign = await post(body("post-nocsrf"), { cookie: csrfCookie, "x-csrf-token": csrf, origin: "https://evil.example.test" });
        assert.equal(foreign.statusCode, 403);
        assert.deepEqual(foreign.json(), { error: "ORIGIN_INVALID" });
        assert.equal(await count("post-nocsrf"), 0, "none of the refused requests wrote anything");
      });

      test("a read key is refused 403 INSUFFICIENT_SCOPE (AC-8) and writes nothing; the refusal is audited", async () => {
        const response = await post(body("post-read"), bearer(readKey));
        assert.equal(response.statusCode, 403);
        assert.deepEqual(response.json(), { error: "INSUFFICIENT_SCOPE" });
        assert.equal(await count("post-read"), 0);
        const denied = await pool.query("SELECT evidence FROM control_plane.audit_events WHERE action = 'owner.key_denied' AND actor_ref = $1 AND evidence->>'reason' = 'scope'", [`owner:${ownerId}`]);
        assert.ok(denied.rowCount && denied.rowCount > 0, "the refused attempt is audited");
      });

      test("no credential, an organizer's cookie, an unknown key: 401, and nothing is written", async () => {
        for (const headers of [{}, { cookie: "kit_session=organizer-session-token" }, bearer("kok_" + "A".repeat(43)), bearer("not-a-key")]) {
          const response = await post(body("post-anon"), headers);
          assert.equal(response.statusCode, 401, JSON.stringify(headers));
        }
        assert.equal(await count("post-anon"), 0);
      });

      test("the wrong host, or the owner host without nginx's vhost header: the answer of an unknown path, even with an act key", async () => {
        for (const host of [{ host: "organizer.example.test" }, { host: HOST }]) {
          const real = await app().inject({ method: "POST", url: "/v1/owner/prices", headers: { ...host, ...jsonType, ...bearer(actKey) }, payload: body("post-host") });
          const unknown = await app().inject({ method: "POST", url: "/v1/not-a-route", headers: { ...host, ...jsonType, ...bearer(actKey) }, payload: body("post-host") });
          assert.equal(real.statusCode, 404);
          assert.equal(real.body.replace(/Route \S+ not found/, ""), unknown.body.replace(/Route \S+ not found/, ""));
        }
        assert.equal(await count("post-host"), 0);
      });

      test("bad input is a 400 with a code and writes nothing: provider, model, price shapes, a number instead of a string, a bad date, a body that is not an object", async () => {
        for (const [payload, code] of [
          [body("m", { provider: "Claude" }), "INVALID_PROVIDER"],
          [body("has space"), "INVALID_MODEL"],
          [body("post-bad", { input: "-1" }), "INVALID_PRICE"],
          [body("post-bad", { output: "1e3" }), "INVALID_PRICE"],
          [body("post-bad", { input: 3 }), "INVALID_PRICE"],
          [body("post-bad", { output: undefined }), "INVALID_PRICE"],
          [body("post-bad", { from: "soon" }), "INVALID_DATE"],
          [["not", "an", "object"], "INVALID_PROVIDER"],
        ] as const) {
          const response = await post(payload, bearer(actKey));
          assert.equal(response.statusCode, 400, JSON.stringify(payload));
          assert.deepEqual(response.json(), { error: code });
        }
        assert.equal(await count("post-bad"), 0);
      });

      test("a price may not start in the past: 400 PRICE_IN_PAST, nothing is written, and calls already recorded keep their cost (live total unchanged)", async () => {
        await seedLedger();
        const before = (await usageReport(pool, parseOk({ from: "2026-11-30", to: "2026-12-10" }))).totals;
        for (const from of [PAST, inDays(-1), inDays(-30), new Date(Date.now() - 3_600_000).toISOString().slice(0, 19) + "Z"]) {
          const response = await post(body("model-a", { from, input: "9999", output: "9999" }), bearer(actKey));
          assert.equal(response.statusCode, 400, from);
          assert.deepEqual(response.json(), { error: "PRICE_IN_PAST" });
        }
        assert.equal(await count("post-backdate"), 0);
        assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.model_prices WHERE input_usd_per_million = 9999")).rows[0].n, 0);
        const after = (await usageReport(pool, parseOk({ from: "2026-11-30", to: "2026-12-10" }))).totals;
        assert.deepEqual(after, before, "the report is exactly what it was");
        // The session path has no way round it either.
        assert.equal((await post(body("post-backdate", { from: PAST }), { cookie: sessionCookie, "x-csrf-token": csrf })).statusCode, 400);
        // And the moment now is allowed: an absent date and today's own date as an instant a few seconds ago.
        assert.equal((await post(body("post-now", { from: undefined }), bearer(actKey))).statusCode, 201);
        const seconds = new Date(Date.now() - 20_000).toISOString().slice(0, 19) + "Z";
        assert.equal((await post(body("post-slack", { from: seconds }), bearer(actKey))).statusCode, 201, "inside the clock slack");
      });

      test("a date that does not exist or is out of range is 400 INVALID_DATE (2026-02-30, 0000-01-01 is not stored 54 seconds off), even though they parse", async () => {
        for (const from of ["2026-02-30", "2027-13-01", "0000-01-01", "1999-12-31", "2101-01-01", "9999-12-31", "2027-01-01T25:00Z"]) {
          const response = await post(body("post-baddate", { from }), bearer(actKey));
          assert.equal(response.statusCode, 400, from);
          assert.deepEqual(response.json(), { error: "INVALID_DATE" }, from);
        }
        assert.equal(await count("post-baddate"), 0);
      });

      test("insert-only: a second price at the same instant is 409 and leaves the first unchanged; a later one adds a row, and the earlier row keeps its price", async () => {
        assert.equal((await post(body("post-twice"), bearer(actKey))).statusCode, 201);
        const again = await post(body("post-twice", { input: "99", output: "99" }), bearer(actKey));
        assert.equal(again.statusCode, 409);
        assert.deepEqual(again.json(), { error: "PRICE_EXISTS" });
        assert.equal((await pool.query("SELECT input_usd_per_million::text AS i FROM control_plane.model_prices WHERE model='post-twice'")).rows[0].i, "3.000000");
        assert.equal((await post(body("post-twice", { input: "4", output: "20", from: FUTURE_2 }), bearer(actKey))).statusCode, 201);
        const rows = (await pool.query("SELECT input_usd_per_million::text AS i FROM control_plane.model_prices WHERE model='post-twice' ORDER BY effective_from")).rows.map((r) => r.i);
        assert.deepEqual(rows, ["3.000000", "4.000000"]);
      });

      test("without a date the price starts now, and a price set here is listed by GET /v1/owner/prices", async () => {
        const before = Date.now();
        const response = await post({ provider: "openrouter", model: "vendor/post-now", input: "0", output: "0" }, bearer(actKey));
        assert.equal(response.statusCode, 201, response.body);
        const from = Date.parse((response.json() as { price: { effectiveFrom: string } }).price.effectiveFrom);
        assert.ok(from >= before - 1000 && from <= Date.now() + 1000);
        const list = (await get("/v1/owner/prices", bearer(readKey))).json() as { prices: Array<{ model: string }> };
        assert.ok(list.prices.some((p) => p.model === "vendor/post-now"));
      });
    });
  });

  describe("the operator command", () => {
    beforeEach(async () => { await pool.query("DELETE FROM control_plane.model_prices"); });

    test("price-set adds a dated row, price-list shows it, a second at the same instant is refused, and the change is audited", async () => {
      const first = await run(["price-set", "--provider", "claude", "--model", "model-z", "--input", "3", "--output", "15", "--from", FUTURE_1]);
      assert.equal(first.code, 0, first.err);
      const listed = await run(["price-list"]);
      assert.match(listed.out, new RegExp(`claude/model-z\\s+input 3\\.000000\\s+output 15\\.000000\\s+from ${FUTURE_1}T00:00:00\\.000Z\\s+by operator:cli`));
      const again = await run(["price-set", "--provider", "claude", "--model", "model-z", "--input", "9", "--output", "9", "--from", FUTURE_1]);
      assert.equal(again.code, 1);
      assert.equal((await pool.query("SELECT input_usd_per_million::text AS i FROM control_plane.model_prices WHERE model='model-z'")).rows[0].i, "3.000000", "an existing price is never changed");
      const later = await run(["price-set", "--provider", "claude", "--model", "model-z", "--input", "4", "--output", "20", "--from", FUTURE_2]);
      assert.equal(later.code, 0, later.err);
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.model_prices WHERE model='model-z'")).rows[0].n, 2);
      assert.ok((await pool.query("SELECT 1 FROM control_plane.audit_events WHERE action='owner.price_set' AND actor_ref='operator:cli' AND target_ref='claude/model-z'")).rowCount);
    });

    test("price-set refuses a start in the past unless --backdate is given; with it, it says BACKDATED and the audit row records the prices and the flag", async () => {
      const args = ["price-set", "--provider", "claude", "--model", "model-back", "--input", "3", "--output", "15", "--from", PAST];
      const refused = await run(args);
      assert.equal(refused.code, 2);
      assert.match(refused.err, /PRICE_IN_PAST/);
      assert.match(refused.err, /--backdate/);
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.model_prices WHERE model='model-back'")).rows[0].n, 0);
      const allowed = await run([...args, "--backdate"]);
      assert.equal(allowed.code, 0, allowed.err);
      assert.match(allowed.out, /BACKDATED/);
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.model_prices WHERE model='model-back'")).rows[0].n, 1);
      const evidence = (await pool.query("SELECT evidence FROM control_plane.audit_events WHERE action='owner.price_set' AND target_ref='claude/model-back'")).rows[0].evidence;
      assert.deepEqual(evidence, { effectiveFrom: `${PAST}T00:00:00.000Z`, inputUsdPerMillion: "3", outputUsdPerMillion: "15", backdated: true });
      // --backdate between other flags does not swallow the next argument.
      const middle = await run(["price-set", "--provider", "claude", "--backdate", "--model", "model-back2", "--input", "1", "--output", "2", "--from", PAST]);
      assert.equal(middle.code, 0, middle.err);
      // Not past: no notice, and the flag changes nothing.
      const future = await run(["price-set", "--provider", "claude", "--model", "model-fwd", "--input", "1", "--output", "1", "--from", FUTURE_1, "--backdate"]);
      assert.equal(future.code, 0, future.err);
      assert.doesNotMatch(future.out, /BACKDATED/);
    });

    test("what is not a price is refused before the database is touched; with none set the list says cost is unknown", async () => {
      for (const args of [
        ["price-set", "--provider", "claude", "--model", "m", "--input", "-1", "--output", "1"],
        ["price-set", "--provider", "claude", "--model", "m", "--input", "1"],
        ["price-set", "--provider", "Claude", "--model", "m", "--input", "1", "--output", "1"],
        ["price-set", "--provider", "claude", "--model", "m", "--input", "1", "--output", "1", "--from", "soon"],
      ]) {
        assert.equal((await run(args)).code, 2, args.join(" "));
      }
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.model_prices")).rows[0].n, 0);
      assert.match((await run(["price-list"])).out, /no prices set: every model's cost shows as unknown/);
    });
  });
});
