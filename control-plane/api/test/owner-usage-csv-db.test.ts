/**
 * The owner dashboard, slice S2b (docs/specs/sprint-10/x-owner-dashboard.md, "A. One usage ledger", AC-3, AC-4, and "Export (CSV)"):
 *
 *   - AC-4, as a property: for several ranges that start and end exactly on a call's own instant, with and without a trip, user or
 *     service filter, every slice (trip, service, user, model, day) reports the SAME grand total, and its rows add up to it EXACTLY
 *     (decimal strings summed by the database, not floats);
 *   - `GET /v1/owner/usage.csv` is that report as a file: the owner gates of every other owner route, a formula in a trip slug or a
 *     display name made inert, an unpriced group's cost EMPTY (never 0), a TOTAL row equal to the page's totals and to the sum of the
 *     rows above it, no truncation at the page's `limit`, and a refusal (413) rather than a shorter file;
 *   - the interview sidecar's report (`POST /v1/interview/:id/model-usage`): the trip and the person come from the session the token
 *     belongs to, whatever the body says; a body can carry no text;
 *   - who a relay call is FOR (`interviewSessionIdentity`): the session's own person, or nothing.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { buildApp } from "../src/app.js";
import { validateArchitectureProfile } from "../src/config.js";
import { sessionTokenDigest } from "../src/interview.js";
import { interviewSessionIdentity, REPORT_BUDGET_MAX } from "../src/interview-usage.js";
import { applyMigrations } from "../src/migrations.js";
import { createOwnerAccount, createOwnerKey, createOwnerSession } from "../src/owner-auth.js";
import type { OwnerDependencies } from "../src/owner-routes.js";
import { parseUsageQuery, usageReport, USAGE_GROUPS, type UsageReport } from "../src/owner-usage-queries.js";
import { databaseUsageLedger, insertPrice, parsePriceInput, recordUsageEvent, type UsageEvent } from "../src/usage-ledger.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const url = testDatabaseUrl();
const skip = !url;
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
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
const T3 = id("trip");
const U1 = id("user");
const U2 = id("user");
const U3 = id("user");
const SLUG1 = `csv-one-${suffix}`;
const SLUG_FORMULA = `csv-formula-${suffix}`; // a slug is [a-z0-9-] by the table's CHECK, so a formula can only arrive in a display name
const NAME_FORMULA = `=HYPERLINK("http://example.invalid","click")`;
const NAME_COMMA = `Last, First "Q"`;

function parseOk(raw: Record<string, unknown>) {
  const parsed = parseUsageQuery({ by: "service", limit: "500", ...raw }, new Date("2026-12-11T00:00:00Z"));
  assert.ok(parsed.ok);
  return parsed.ok ? parsed.query : (undefined as never);
}

const D = (day: string, time = "12:00:00") => new Date(`${day}T${time}Z`);

/** A small RFC 4180 reader: quoted cells, doubled quotes, CRLF. Enough to read back what the route writes. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = []; let cell = ""; let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i += 1; } else quoted = false; } else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\r" && text[i + 1] === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; i += 1; }
    else cell += ch;
  }
  assert.equal(cell, "", "the file ends with a line end");
  assert.equal(row.length, 0);
  return rows;
}

/** Exact decimal arithmetic by the database: the sum of decimal strings, and whether two decimals are equal. */
async function decimalSum(values: Array<string | null>): Promise<string | null> {
  const present = values.filter((v): v is string => v !== null);
  if (present.length === 0) return null;
  const result = await pool.query<{ s: string }>(`SELECT (${present.map((_, i) => `$${i + 1}::numeric`).join(" + ")})::text AS s`, present);
  return result.rows[0]!.s;
}
async function sameDecimal(a: string | null, b: string | null): Promise<boolean> {
  if (a === null || b === null) return a === b;
  return (await pool.query<{ eq: boolean }>("SELECT $1::numeric = $2::numeric AS eq", [a, b])).rows[0]!.eq;
}

function app(withLedger?: ReturnType<typeof databaseUsageLedger>) {
  const deps: OwnerDependencies = { db: pool, origin: ORIGIN, host: HOST, secureCookies: true, sessionTtlSeconds: 3600, log: () => {} };
  const built = buildApp(profile, {
    owner: deps,
    interview: { db: pool, config: { enrollmentTtlSeconds: 3600 }, ...(withLedger ? { usageLedger: withLedger } : {}) },
  });
  apps.push(built);
  return built;
}

async function seedLedger(): Promise<void> {
  await pool.query("DELETE FROM control_plane.model_usage_events");
  await pool.query("DELETE FROM control_plane.model_prices");
  const price = async (provider: string, model: string, from: string, input: string, output: string) => {
    const parsed = parsePriceInput({ provider, model, input, output, from }, new Date(), { allowPast: true });
    assert.ok(parsed.ok);
    if (parsed.ok) assert.equal(await insertPrice(pool, parsed, "test"), true);
  };
  await price("claude", "model-a", "2026-12-01", "3", "15");
  await price("claude", "model-a", "2026-12-05", "6.5", "30.25");
  await price("openrouter", "vendor/free", "2026-12-01", "0", "0");
  const ev = (over: Partial<UsageEvent>) => recordUsageEvent(pool, { service: "relay.interpret", outcome: "ok", provider: "claude", model: "model-a", ...over });
  await ev({ occurredAt: D("2026-12-02", "00:00:00"), tripId: T1, userId: U1, inputTokens: 1_000_001, outputTokens: 100_003 });          // on the first instant of a day
  await ev({ occurredAt: D("2026-12-02", "23:59:59"), tripId: T1, userId: U1, service: "relay.extract", inputTokens: 333_333, outputTokens: 7 });
  await ev({ occurredAt: D("2026-12-03", "00:00:00"), tripId: T2, userId: U2, provider: "openrouter", model: "vendor/free", inputTokens: 500, outputTokens: 500 });
  await ev({ occurredAt: D("2026-12-03"), model: "model-b", inputTokens: 100, outputTokens: 10, service: "relay.vision" });             // unpriced model; no trip, no user
  await ev({ occurredAt: D("2026-12-04"), tripId: T1 });                                                                                  // no token counts at all
  await ev({ occurredAt: D("2026-12-04"), provider: null, model: null, tripId: T2, outcome: "timed_out", service: "relay.judge" });       // no model
  await ev({ occurredAt: D("2026-12-05", "00:00:00"), tripId: T3, userId: U3, service: "interview", inputTokens: 123_457, outputTokens: 98_765 }); // new price from this very instant
  await ev({ occurredAt: D("2026-12-06"), tripId: T3, userId: U3, service: "companion", totalTokens: 900 });                              // total only: unpriced
  await ev({ occurredAt: D("2026-12-05", "00:00:00"), tripId: T1, userId: U2, service: "enrichment", provider: "hermes", model: null });  // no tokens, no model
}

const RANGES: Array<{ from: string; to: string }> = [
  { from: "2026-11-30", to: "2026-12-10" },
  { from: "2026-12-02", to: "2026-12-02" },       // starts on a call's first instant, ends on its last second
  { from: "2026-12-03", to: "2026-12-04" },
  { from: "2026-12-05", to: "2026-12-05" },       // a call on the instant the price changes
  { from: "2026-12-04", to: "2026-12-06" },
  { from: "2026-12-07", to: "2026-12-09" },       // nothing in it
];
const FILTERS: Array<Record<string, string>> = [{}, { trip: T1 }, { user: U2 }, { service: "relay.interpret" }, { trip: T3, user: U3 }];

describe("owner dashboard S2b: complete ledger, cost export", { skip: skip ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  before(async () => {
    pool = testPool();
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
      await applyMigrations(client, migrationsDir);
    } finally { client.release(); }
    await pool.query(
      "INSERT INTO control_plane.users(id,status,display_name) VALUES ($1,'active',$4), ($2,'active',$5), ($3,'active','Plain Person')",
      [U1, U2, U3, NAME_FORMULA, NAME_COMMA],
    );
    await pool.query(
      "INSERT INTO control_plane.trips(id,slug,lifecycle_state,title) VALUES ($1,$2,'active','t'), ($3,$4,'active','t'), ($5,$6,'active','t')",
      [T1, SLUG_FORMULA, T2, SLUG1, T3, `csv-three-${suffix}`],
    );
    await seedLedger();
  });
  after(async () => {
    for (const a of apps) await a.close().catch(() => {});
    await pool.end();
  });

  /** The AC-4 property over every range and filter: one grand total whichever slice is read, each slice's rows summing to it exactly. */
  async function checkAc4(): Promise<number> {
    let nonEmpty = 0;
    for (const range of RANGES) {
      for (const filter of FILTERS) {
        const parsedFor = (by: string) => {
          const parsed = parseUsageQuery({ by, ...range, ...filter, limit: "500" }, new Date("2026-12-11T00:00:00Z"));
          assert.ok(parsed.ok, JSON.stringify(parsed));
          return parsed.ok ? parsed.query : (undefined as never);
        };
        const reports: UsageReport[] = [];
        for (const by of USAGE_GROUPS) reports.push(await usageReport(pool, parsedFor(by)));
        const label = `${range.from}..${range.to} ${JSON.stringify(filter)}`;
        const first = reports[0]!;
        if (first.totals.calls > 0) nonEmpty += 1;
        for (const r of reports) {
          assert.equal(r.truncated, false, `${label} ${r.by}: the limit is above the group count`);
          assert.deepEqual(r.totals, first.totals, `${label} ${r.by}: the same grand total`);
          const sum = (pick: (row: UsageReport["rows"][number]) => number) => r.rows.reduce((n, row) => n + pick(row), 0);
          assert.equal(sum((x) => x.calls), r.totals.calls, `${label} ${r.by}: calls`);
          assert.equal(sum((x) => x.okCalls), r.totals.okCalls, `${label} ${r.by}: ok calls`);
          assert.equal(sum((x) => x.fallbackCalls), r.totals.fallbackCalls, `${label} ${r.by}: fallback calls`);
          assert.equal(sum((x) => x.inputTokens), r.totals.inputTokens, `${label} ${r.by}: input tokens`);
          assert.equal(sum((x) => x.outputTokens), r.totals.outputTokens, `${label} ${r.by}: output tokens`);
          assert.equal(sum((x) => x.totalTokens), r.totals.totalTokens, `${label} ${r.by}: total tokens`);
          assert.equal(sum((x) => x.noTokenCalls), r.totals.noTokenCalls, `${label} ${r.by}: calls with no counts`);
          assert.equal(sum((x) => x.unpricedCalls), r.totals.unpricedCalls, `${label} ${r.by}: unpriced calls`);
          assert.equal(sum((x) => x.reportedCalls), r.totals.reportedCalls, `${label} ${r.by}: reported calls`);
          assert.equal(sum((x) => x.estimatedCalls), r.totals.estimatedCalls, `${label} ${r.by}: estimated calls`);
          assert.equal(sum((x) => x.computedCalls), r.totals.computedCalls, `${label} ${r.by}: computed calls`);
          for (const group of [r.totals, ...r.rows]) {
            assert.equal(group.reportedCalls + group.estimatedCalls + group.computedCalls + group.unpricedCalls, group.calls, `${label} ${r.by}: every call is reported, estimated, computed or unknown`);
            assert.equal(group.costUsd === null, group.costSource === null, `${label} ${r.by}: a cost has a source, no cost has none`);
          }
          const rowCosts = r.rows.map((row) => row.costUsd);
          assert.ok(await sameDecimal(await decimalSum(rowCosts), r.totals.costUsd), `${label} ${r.by}: cost, exactly (${rowCosts.join(" + ")} vs ${r.totals.costUsd})`);
        }
      }
    }
    return nonEmpty;
  }

  describe("AC-4: every slice adds up to the same grand total, for any range and filter", () => {
    test("totals by trip, service, user, model and day are equal, and each slice's rows sum to them exactly", async () => {
      assert.ok(await checkAc4() >= 12, "the property was checked on ranges that hold calls");
    });

    test("AC-4 holds on a mix of all three costs and unknown: reported, estimated (a companion's own), computed from a price, and none", async () => {
      const ev = (over: Partial<UsageEvent>) => recordUsageEvent(pool, { service: "relay.interpret", outcome: "ok", provider: "claude", model: "model-a", ...over });
      try {
        // reported on a model that HAS a price (the reported figure wins, so the price is not used), reported on one that has none, a reported 0
        await ev({ occurredAt: D("2026-12-02", "10:00:00"), tripId: T1, userId: U1, inputTokens: 1_000_000, outputTokens: 0, reportedCostUsd: 0.123456, costSource: "reported" });
        await ev({ occurredAt: D("2026-12-03", "10:00:00"), tripId: T2, userId: U2, model: "model-b", inputTokens: 10, outputTokens: 5, reportedCostUsd: 0.00004321, costSource: "reported" });
        await ev({ occurredAt: D("2026-12-03", "11:00:00"), tripId: T2, userId: U2, provider: "openrouter", model: "vendor/free", reportedCostUsd: 0, costSource: "reported" });
        // a companion's estimate for many calls, and a reported cost with no token counts at all
        await ev({ occurredAt: D("2026-12-04", "10:00:00"), tripId: T3, userId: null, service: "companion", model: "model-c", calls: 9, inputTokens: 90, outputTokens: 9, reportedCostUsd: 1.25, costSource: "estimated" });
        await ev({ occurredAt: D("2026-12-05", "10:00:00"), tripId: T3, userId: U3, service: "enrichment", provider: "hermes", model: null, reportedCostUsd: 0.5, costSource: "reported" });
        const whole = await usageReport(pool, parseOk({ from: "2026-11-30", to: "2026-12-10" }));
        const t = whole.totals;
        assert.equal(t.reportedCalls, 4);
        assert.equal(t.estimatedCalls, 9);
        assert.ok(t.computedCalls > 0 && t.unpricedCalls > 0, "the seeded rows still give computed and unknown calls");
        assert.equal(t.costSource, "mixed");
        assert.ok(await checkAc4() >= 12);
        // the models with no cost at all are the only ones the page asks the owner to price: a model with reported costs is not listed
        assert.ok(!whole.unpricedModels.some((m) => m.model === "vendor/free"));
        const model = await usageReport(pool, parseOk({ by: "model", from: "2026-12-03", to: "2026-12-03", trip: T2 }));
        const b = model.rows.find((r) => r.key === "claude/model-b")!;
        assert.equal(b.costSource, "reported");
        assert.ok(await sameDecimal(b.costUsd, "0.00004321"));
      } finally {
        await pool.query("DELETE FROM control_plane.model_usage_events WHERE reported_cost_usd IS NOT NULL");
      }
    });

    test("a companion row stands for its `calls`: every count is a sum of them, a missing or invalid count is one call, and the slices still agree", async () => {
      const before = await usageReport(pool, (() => { const p = parseUsageQuery({ by: "service", from: "2026-11-30", to: "2026-12-10" }, new Date("2026-12-11T00:00:00Z")); assert.ok(p.ok); return p.ok ? p.query : (undefined as never); })());
      await recordUsageEvent(pool, { service: "companion", outcome: "ok", provider: "openrouter", model: "vendor/free", tripId: T2, inputTokens: 40, outputTokens: 4, calls: 12, occurredAt: D("2026-12-03", "13:00:00") });
      await recordUsageEvent(pool, { service: "companion", outcome: "ok", provider: "claude", model: "model-b", tripId: T2, calls: 0, occurredAt: D("2026-12-03", "13:01:00") });      // 0 is not a count: one call
      await recordUsageEvent(pool, { service: "companion", outcome: "ok", provider: "claude", model: "model-b", tripId: T2, calls: -4, occurredAt: D("2026-12-03", "13:02:00") });     // nor is a negative
      try {
        const reports: UsageReport[] = [];
        for (const by of USAGE_GROUPS) {
          const p = parseUsageQuery({ by, from: "2026-11-30", to: "2026-12-10", limit: "500" }, new Date("2026-12-11T00:00:00Z"));
          assert.ok(p.ok);
          reports.push(await usageReport(pool, p.ok ? p.query : (undefined as never)));
        }
        assert.equal(reports[0]!.totals.calls, before.totals.calls + 12 + 1 + 1);
        assert.equal(reports[0]!.totals.unpricedCalls, before.totals.unpricedCalls + 2, "the two unpriced rows count once each; the priced row (a free model) does not");
        for (const r of reports) {
          assert.deepEqual(r.totals, reports[0]!.totals, r.by);
          assert.equal(r.rows.reduce((n, row) => n + row.calls, 0), r.totals.calls, `${r.by}: calls add up`);
        }
        const companion = reports[USAGE_GROUPS.indexOf("service")]!.rows.find((row) => row.key === "companion");
        assert.equal(companion!.calls, 15, "the fixture's own companion call and the 14 added");
      } finally {
        await pool.query("DELETE FROM control_plane.model_usage_events WHERE service = 'companion' AND trip_id = $1 AND occurred_at < '2026-12-04'", [T2]);
      }
    });

    test("F3: rows that stand for billions of calls do not 500 the page: the writer clamps a row to the column, and the sums are bigint", async () => {
      for (let i = 0; i < 3; i += 1) {
        await recordUsageEvent(pool, { service: "companion", outcome: "ok", provider: "claude", model: "model-a", tripId: T3, inputTokens: 1, outputTokens: 1, calls: 3_000_000_000, occurredAt: D("2026-12-07", `10:0${i}:00`) });
      }
      try {
        const parsed = parseUsageQuery({ by: "trip", from: "2026-12-07", to: "2026-12-07" }, new Date("2026-12-11T00:00:00Z"));
        assert.ok(parsed.ok);
        const report = await usageReport(pool, parsed.ok ? parsed.query : (undefined as never));
        assert.equal(report.totals.calls, 6_000_000_000, "three rows of at most 2,000,000,000 each");
        assert.equal(report.totals.okCalls, 6_000_000_000);
        assert.equal(typeof report.totals.calls, "number");
        assert.equal(report.rows.reduce((n, row) => n + row.calls, 0), report.totals.calls);
        assert.equal(report.unpricedModels.length, 0);
      } finally {
        await pool.query("DELETE FROM control_plane.model_usage_events WHERE occurred_at >= '2026-12-07' AND occurred_at < '2026-12-08'");
      }
    });

    test("the exact total is what the prices say: two prices on either side of the instant the price changes", async () => {
      const parsed = parseUsageQuery({ by: "service", from: "2026-11-30", to: "2026-12-10" }, new Date("2026-12-11T00:00:00Z"));
      assert.ok(parsed.ok);
      const report = await usageReport(pool, parsed.ok ? parsed.query : (undefined as never));
      // 1_000_001 * 3 + 100_003 * 15 = 3_000_003 + 1_500_045; 333_333 * 3 + 7 * 15 = 999_999 + 105; all /1e6
      // The call at the very instant of the price change (2026-12-05T00:00:00Z) is priced at the NEW price: 123_457 * 6.5 + 98_765 * 30.25.
      const first = (3_000_003 + 1_500_045 + 999_999 + 105) / 1_000_000;
      const second = (123_457 * 6.5 + 98_765 * 30.25) / 1_000_000;
      assert.ok(await sameDecimal(report.totals.costUsd, "9.29026375"), `${report.totals.costUsd} is 9.29026375`);
      assert.equal(Math.round((first + second) * 1e8), 929026375, "and that is what the arithmetic above gives");
      assert.equal(report.totals.calls, 9);
      assert.equal(report.totals.unpricedCalls, 5, "an unpriced model, no counts, no model, total only, no counts and no model");
    });
  });

  describe("the CSV export", () => {
    let readKey = ""; let ownerCookie = ""; let ownerId = "";
    before(async () => {
      await pool.query("DELETE FROM control_plane.owner_accounts");
      const made = await createOwnerAccount(pool, `csv-${suffix}`, "correct horse battery staple");
      assert.ok(made.ok);
      ownerId = (made as { ownerId: string }).ownerId;
      readKey = (await createOwnerKey(pool, ownerId, "read key", "read")).secret;
      ownerCookie = `kit_owner_session=${encodeURIComponent((await createOwnerSession(pool, ownerId, 3600)).token)}`;
    });
    const get = (path: string, headers: Record<string, string> = {}) => app().inject({ method: "GET", url: path, headers: onHost(headers) });
    const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
    const csvUrl = (by: string, extra = "") => `/v1/owner/usage.csv?by=${by}&from=2026-11-30&to=2026-12-10${extra}`;

    test("a read key gets a file: CSV, an attachment named from the parsed query, no-store, no sniffing, and the read is audited", async () => {
      const response = await get(csvUrl("trip"), bearer(readKey));
      assert.equal(response.statusCode, 200, response.body);
      assert.match(String(response.headers["content-type"]), /^text\/csv; charset=utf-8$/);
      assert.equal(response.headers["content-disposition"], 'attachment; filename="kinerary-cost-by-trip-2026-11-30_to_2026-12-10.csv"');
      assert.equal(response.headers["cache-control"], "no-store");
      assert.equal(response.headers["x-content-type-options"], "nosniff");
      assert.ok(response.body.endsWith("\r\n"));
      const audit = await pool.query("SELECT target_ref FROM control_plane.audit_events WHERE action = 'owner.read.usage' AND actor_ref = $1", [`owner:${ownerId}`]);
      assert.ok(audit.rows.some((r) => r.target_ref === "usage_csv_by_trip"));
    });

    test("an owner session may download it too", async () => {
      assert.equal((await get(csvUrl("service"), { cookie: ownerCookie })).statusCode, 200);
    });

    test("every slice's file has the page's totals in its TOTAL row, and its group rows add up to them", async () => {
      const parsed = parseUsageQuery({ by: "service", from: "2026-11-30", to: "2026-12-10" }, new Date("2026-12-11T00:00:00Z"));
      assert.ok(parsed.ok);
      const page = await usageReport(pool, parsed.ok ? parsed.query : (undefined as never));
      for (const by of USAGE_GROUPS) {
        const rows = parseCsv((await get(csvUrl(by), bearer(readKey))).body);
        const [header, ...body] = rows;
        assert.deepEqual(header, [by, "label", "calls", "ok_calls", "fallback_calls", "input_tokens", "output_tokens", "total_tokens", "no_token_calls", "cost_usd", "cost_source", "reported_calls", "estimated_calls", "computed_calls", "unpriced_calls"]);
        for (const row of rows) assert.equal(row.length, header!.length, `${by}: every row has every cell`);
        const total = body[body.length - 1]!;
        assert.equal(total[0], "TOTAL");
        const groups = body.slice(0, -1);
        assert.equal(Number(total[2]), page.totals.calls, `${by}: calls`);
        assert.equal(groups.reduce((n, r) => n + Number(r[2]), 0), page.totals.calls);
        assert.equal(groups.reduce((n, r) => n + Number(r[5]), 0), page.totals.inputTokens, `${by}: input tokens add up`);
        assert.equal(Number(total[14]), page.totals.unpricedCalls);
        assert.equal(total[10], page.totals.costSource ?? "", `${by}: the TOTAL says where its cost comes from`);
        assert.equal(Number(total[11]) + Number(total[12]) + Number(total[13]) + Number(total[14]), page.totals.calls, `${by}: reported + estimated + computed + unknown calls are all the calls`);
        assert.ok(await sameDecimal(total[9] === "" ? null : total[9]!, page.totals.costUsd), `${by}: the TOTAL cost is the page's`);
        assert.ok(await sameDecimal(await decimalSum(groups.map((r) => (r[9] === "" ? null : r[9]!))), page.totals.costUsd), `${by}: the rows' cost adds up to it, exactly`);
      }
    });

    test("an unpriced group's cost cell is EMPTY, not 0; a priced-zero model is 0", async () => {
      const rows = parseCsv((await get(csvUrl("model"), bearer(readKey))).body).slice(1, -1);
      const byKey = new Map(rows.map((r) => [r[0]!, r]));
      assert.equal(byKey.get("claude/model-b")![9], "", "an unpriced model is unknown");
      assert.equal(byKey.get("")![9], "", "calls with no model at all are unknown");
      assert.equal(Number(byKey.get("openrouter/vendor/free")![9]), 0);
      assert.ok(byKey.get("openrouter/vendor/free")![9] !== "", "a free model costs 0, which is a number");
      assert.equal(byKey.get("")![1], "(unattributed)");
    });

    test("a display name that is a formula is made inert; a comma and a quote are escaped", async () => {
      const trips = parseCsv((await get(csvUrl("trip"), bearer(readKey))).body);
      const labels = trips.slice(1, -1).map((r) => r[1]);
      for (const row of trips.slice(1)) for (const cell of row) assert.doesNotMatch(cell, /^[=+\-@\t\r]/, `a cell must not start a formula: ${cell}`);
      const users = await get(csvUrl("user"), bearer(readKey));
      const names = parseCsv(users.body).slice(1, -1).map((r) => r[1]);
      assert.ok(names.includes(`'${NAME_FORMULA}`));
      assert.ok(names.includes(NAME_COMMA), "round-trips through the quoting");
      assert.ok(users.body.includes(`"Last, First ""Q"""`), "written as an RFC 4180 quoted cell");
    });

    test("a `limit` is ignored (a file is never cut at the page's row limit), and a filter narrows the file", async () => {
      const all = parseCsv((await get(csvUrl("trip", "&limit=1"), bearer(readKey))).body);
      assert.ok(all.length - 2 >= 3, "all the trips, not one");
      const one = parseCsv((await get(csvUrl("service", `&trip=${T3}`), bearer(readKey))).body);
      assert.deepEqual(one.slice(1, -1).map((r) => r[0]).sort(), ["companion", "interview"]);
    });

    test("more groups than a file holds is refused (413), never a shorter file", async () => {
      await pool.query(
        `INSERT INTO control_plane.model_usage_events (id, occurred_at, trip_id, service, outcome)
         SELECT 'usg_' || lpad(to_hex(i), 24, '0'), '2026-12-08T10:00:00Z', 'trip_' || lpad(i::text, 12, '0'), 'relay.judge', 'ok'
           FROM generate_series(1, 20001) AS i`,
      );
      try {
        const response = await get("/v1/owner/usage.csv?by=trip&from=2026-12-08&to=2026-12-08", bearer(readKey));
        assert.equal(response.statusCode, 413);
        assert.deepEqual(response.json(), { error: "TOO_MANY_GROUPS" });
        assert.doesNotMatch(String(response.headers["content-type"]), /csv/);
        // The same range as a service slice is small and fine.
        assert.equal((await get("/v1/owner/usage.csv?by=service&from=2026-12-08&to=2026-12-08", bearer(readKey))).statusCode, 200);
      } finally {
        await pool.query("DELETE FROM control_plane.model_usage_events WHERE trip_id LIKE 'trip\\_0000%'");
      }
    });

    test("no credential, an organizer's cookie, an unknown key: 401", async () => {
      const path = csvUrl("trip");
      assert.equal((await get(path)).statusCode, 401);
      assert.equal((await get(path, { cookie: "kit_session=organizer-session-token" })).statusCode, 401);
      assert.equal((await get(path, bearer("kok_" + "A".repeat(43)))).statusCode, 401);
    });

    test("the wrong host, or the owner host without nginx's vhost header: the answer of an unknown path", async () => {
      for (const headers of [{ host: "organizer.example.test" }, { host: HOST }]) {
        const real = await app().inject({ method: "GET", url: csvUrl("trip"), headers: { ...headers, ...bearer(readKey) } });
        const unknown = await app().inject({ method: "GET", url: "/v1/not-a-route", headers: { ...headers, ...bearer(readKey) } });
        assert.equal(real.statusCode, 404);
        assert.equal(real.body.replace(/Route \S+ not found/, ""), unknown.body.replace(/Route \S+ not found/, ""));
      }
    });

    test("a bad query is a 400 with a code and no file: group, date, range, filter", async () => {
      for (const [query, code] of [
        ["by=password", "INVALID_GROUP"], ["by=trip&from=2026-02-30", "INVALID_DATE"],
        ["by=trip&from=2026-12-10&to=2026-12-01", "INVALID_RANGE"], ["by=trip&trip=not-a-trip", "INVALID_FILTER"],
      ] as const) {
        const response = await get(`/v1/owner/usage.csv?${query}`, bearer(readKey));
        assert.equal(response.statusCode, 400, query);
        assert.deepEqual(response.json(), { error: code });
      }
    });
  });

  describe("the interview sidecar's report", () => {
    const sessionToken = `tok_${randomBytes(16).toString("hex")}`;
    const confirmedToken = `tok_${randomBytes(16).toString("hex")}`;
    const SESSION = id("sess");
    let tripId = ""; let userId = "";
    const enrol = async (t: string, u: string, sessId: string, token: string, state: string) => {
      const enrolmentId = id("enr");
      await pool.query(
        "INSERT INTO control_plane.interview_enrollments(id,trip_id,user_id,token_digest,state,expires_at) VALUES ($1,$2,$3,$4,'consumed', now() + interval '1 day')",
        [enrolmentId, t, u, `sha256:${randomBytes(32).toString("hex")}`],
      );
      await pool.query(
        "INSERT INTO control_plane.intake_sessions(id,trip_id,user_id,enrollment_id,session_token_digest,state,answers) VALUES ($1,$2,$3,$4,$5,$6,'{}'::jsonb)",
        [sessId, t, u, enrolmentId, sessionTokenDigest(token), state],
      );
    };
    before(async () => {
      tripId = id("trip"); userId = id("user");
      await pool.query("INSERT INTO control_plane.users(id,status,display_name) VALUES ($1,'active','Interview Person')", [userId]);
      await pool.query("INSERT INTO control_plane.trips(id,slug,lifecycle_state,title) VALUES ($1,$2,'active','t')", [tripId, `iv-${suffix}`]);
      await enrol(tripId, userId, SESSION, sessionToken, "interviewing");
      const t2 = id("trip");
      await pool.query("INSERT INTO control_plane.trips(id,slug,lifecycle_state,title) VALUES ($1,$2,'active','t')", [t2, `iv2-${suffix}`]);
      await enrol(t2, userId, id("sess"), confirmedToken, "confirmed");
      await pool.query("DELETE FROM control_plane.model_usage_events");
    });
    const post = (token: string | null, body: unknown, ledger?: ReturnType<typeof databaseUsageLedger>, sessionId: string = SESSION) =>
      app(ledger).inject({
        method: "POST", url: `/v1/interview/${sessionId}/model-usage`,
        headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        payload: JSON.stringify(body),
      });
    const good = { service: "interview", provider: "claude", model: "model-a", inputTokens: 1200, outputTokens: 80, latencyMs: 900, outcome: "ok" };

    test("the trip and the person are the session's, whatever the body claims; counts and closed words only", async () => {
      const ledger = databaseUsageLedger(pool);
      const response = await post(sessionToken, {
        ...good, tripId: T1, userId: U1, prompt: "PROMPT-MARKER", detail: "DETAIL-MARKER", text: "TEXT-MARKER",
      }, ledger);
      assert.equal(response.statusCode, 202, response.body);
      assert.deepEqual(response.json(), { accepted: true });
      await ledger.flush();
      const row = (await pool.query("SELECT * FROM control_plane.model_usage_events")).rows[0];
      assert.equal(row.trip_id, tripId);
      assert.equal(row.user_id, userId);
      assert.equal(row.service, "interview");
      assert.equal(Number(row.input_tokens), 1200);
      assert.equal(JSON.stringify(row).includes("MARKER"), false, "no text reaches any column");
      await pool.query("DELETE FROM control_plane.model_usage_events");
    });

    test("with no ledger in this process it answers 202 accepted:false and writes nothing", async () => {
      const response = await post(sessionToken, good);
      assert.equal(response.statusCode, 202);
      assert.deepEqual(response.json(), { accepted: false });
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.model_usage_events")).rows[0].n, 0);
    });

    test("no token is 401, an unknown or a confirmed session's token is 404, a service outside the list or a bad outcome is 400; none writes", async () => {
      const ledger = databaseUsageLedger(pool);
      assert.equal((await post(null, good, ledger)).statusCode, 401);
      assert.equal((await post("tok_unknown", good, ledger)).statusCode, 404);
      assert.equal((await post(confirmedToken, good, ledger)).statusCode, 404);
      assert.equal((await post(sessionToken, { ...good, service: "relay.judge" }, ledger)).statusCode, 400, "a sidecar cannot book a call under the relay's labels");
      assert.equal((await post(sessionToken, { ...good, service: "companion" }, ledger)).statusCode, 400);
      assert.equal((await post(sessionToken, { ...good, outcome: "great" }, ledger)).statusCode, 400);
      assert.equal((await post(sessionToken, "not an object", ledger)).statusCode, 400);
      await ledger.flush();
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.model_usage_events")).rows[0].n, 0);
    });

    test("a model or provider of the wrong shape is dropped to empty (the call is still a call)", async () => {
      const ledger = databaseUsageLedger(pool);
      assert.equal((await post(sessionToken, { ...good, model: "has space; DROP", provider: "UPPER CASE" }, ledger)).statusCode, 202);
      await ledger.flush();
      const row = (await pool.query("SELECT * FROM control_plane.model_usage_events")).rows[0];
      assert.equal(row.model, null);
      assert.equal(row.provider, null);
      assert.equal(Number(row.input_tokens), 1200);
      await pool.query("DELETE FROM control_plane.model_usage_events");
    });

    test("F1: a count that is not a call's is a 400 and writes nothing: 9e15 tokens, a fraction, a negative, a string (a latency past the cap is clamped, not refused)", async () => {
      const ledger = databaseUsageLedger(pool);
      for (const bad of [
        { inputTokens: 9e15 }, { outputTokens: 2_000_001 }, { totalTokens: 1e12 }, { inputTokens: 7.6 }, { inputTokens: -5 }, { inputTokens: "1000" },
        { latencyMs: -1 }, { latencyMs: 1.5 }, { inputTokens: Number.MAX_SAFE_INTEGER },
      ]) {
        assert.equal((await post(sessionToken, { ...good, ...bad }, ledger)).statusCode, 400, JSON.stringify(bad));
      }
      assert.equal((await post(sessionToken, { ...good, inputTokens: 2_000_000, latencyMs: 300_000 }, ledger)).statusCode, 202, "the bound itself is a call");
      // R: a latency is not a cost input, so one past the cap is clamped to it and the call's tokens are kept.
      assert.equal((await post(sessionToken, { ...good, latencyMs: 9e15 }, ledger)).statusCode, 202);
      await ledger.flush();
      const kept = (await pool.query("SELECT latency_ms, input_tokens FROM control_plane.model_usage_events ORDER BY latency_ms")).rows;
      assert.deepEqual(kept.map((r) => r.latency_ms), [300_000, 300_000], "both stored at the cap, neither refused");
      assert.equal(kept.length, 2);
      await pool.query("DELETE FROM control_plane.model_usage_events");
    });

    test("F2: an expired session's token is refused, and so is a path that names another session than the token's (404, the answer of an unknown session)", async () => {
      const ledger = databaseUsageLedger(pool);
      const expiredToken = `tok_${randomBytes(16).toString("hex")}`;
      const expiredId = id("sess");
      await enrol(tripId, userId, expiredId, expiredToken, "interviewing");
      assert.equal((await post(expiredToken, good, ledger, expiredId)).statusCode, 202, "live to begin with");
      await pool.query("UPDATE control_plane.intake_sessions SET expired_at = now() WHERE id = $1", [expiredId]);
      assert.equal((await post(expiredToken, good, ledger, expiredId)).statusCode, 404);
      assert.equal((await post(sessionToken, good, ledger, expiredId)).statusCode, 404, "this token, another session's id");
      assert.equal((await post(sessionToken, good, ledger, "sess_unknown000")).statusCode, 404);
      await ledger.flush();
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.model_usage_events")).rows[0].n, 1, "only the first, live one");
      await pool.query("DELETE FROM control_plane.model_usage_events");
    });

    test("F1: a session has a budget: past it, 429 and nothing written; another session is not affected", async () => {
      const ledger = databaseUsageLedger(pool);
      const floodToken = `tok_${randomBytes(16).toString("hex")}`;
      const floodId = id("sess");
      await enrol(tripId, userId, floodId, floodToken, "interviewing");
      const answers: number[] = [];
      for (let i = 0; i < REPORT_BUDGET_MAX + 5; i += 1) answers.push((await post(floodToken, good, ledger, floodId)).statusCode);
      assert.equal(answers.filter((c) => c === 202).length, REPORT_BUDGET_MAX);
      assert.deepEqual([...new Set(answers.slice(REPORT_BUDGET_MAX))], [429]);
      assert.equal((await post(sessionToken, good, ledger)).statusCode, 202, "another session still reports");
      await ledger.flush();
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.model_usage_events")).rows[0].n, REPORT_BUDGET_MAX + 1);
      await pool.query("DELETE FROM control_plane.model_usage_events");
    });

    test("interviewSessionIdentity: the session's own trip and person; nothing for an unknown session; nothing (not a throw) when the database fails", async () => {
      assert.deepEqual(await interviewSessionIdentity(pool, SESSION), { tripId, userId });
      assert.deepEqual(await interviewSessionIdentity(pool, "sess_unknown000"), {});
      assert.deepEqual(await interviewSessionIdentity({ query: async () => { throw new Error("db down"); } }, SESSION), {});
    });
  });
});
