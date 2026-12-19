/**
 * Owner dashboard, slice S2c (docs/specs/sprint-10/x-owner-dashboard.md, "A. One usage ledger"): the cost a provider REPORTS.
 *
 * What these tests hold:
 *   - the runner wrapper carries the cost a provider reported on a call (OpenRouter's `usage.cost`, the Claude CLI's `total_cost_usd`)
 *     into the row, as `reported`, and a runner that reports none (the Codex CLI) leaves it NULL: nothing is worked out or guessed;
 *   - what is stored is bounded: a figure that is not a finite number in range, or has no known source, is NULL with its source, and
 *     the table refuses a cost with no source (a dollar figure always says where it came from);
 *   - a reported cost is read before the price table, and a price added or changed later, even one dated before the call, never
 *     rewrites it; where nothing was reported the price still prices the call (the table is the fallback);
 *   - the report and the file say which: reported, estimated, computed or mixed, with the unknown calls counted.
 * The two runner shapes are built from the real parsers (`claudeStreamAnswer`) and a recorded OpenRouter-shaped payload.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { applyMigrations } from "../src/migrations.js";
import { claudeStreamAnswer, type RunnerResult, type StructuredModelRunner } from "../src/model-runner.js";
import { usageCsv } from "../src/owner-usage-csv.js";
import { costSourceLabel, parseUsageQuery, usageReport } from "../src/owner-usage-queries.js";
import {
  databaseUsageLedger, insertPrice, MAX_REPORTED_COST_USD, parsePriceInput, recordUsageEvent, reportedCostPair, withUsageLedger,
} from "../src/usage-ledger.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const skip = !testDatabaseUrl();
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const suffix = randomBytes(4).toString("hex");
const T1 = `trip_${suffix}${randomBytes(6).toString("hex")}`;
let pool: pg.Pool;

const near = (actual: string | null, expected: number, message: string) => {
  assert.notEqual(actual, null, message);
  assert.ok(Math.abs(Number(actual) - expected) < 1e-9, `${message}: ${actual} is not ${expected}`);
};

const rowsOf = async (service: string) =>
  (await pool.query("SELECT provider, model, reported_cost_usd::text AS cost, cost_source FROM control_plane.model_usage_events WHERE service = $1 ORDER BY occurred_at, id", [service])).rows;

describe("a pure helper", () => {
  test("the pair is stored only when the figure is a finite number in range AND the source is known; both or neither", () => {
    assert.deepEqual(reportedCostPair(0.0123, "reported"), { cost: "0.01230000", source: "reported" });
    assert.deepEqual(reportedCostPair(0, "reported"), { cost: "0.00000000", source: "reported" }, "a reported 0 is a real 0 (a free model)");
    assert.deepEqual(reportedCostPair(2, "estimated"), { cost: "2.00000000", source: "estimated" });
    for (const bad of [Number.NaN, Infinity, -Infinity, -0.01, MAX_REPORTED_COST_USD + 1, "1.5", null, undefined, {}]) {
      assert.deepEqual(reportedCostPair(bad, "reported"), { cost: null, source: null }, String(bad));
    }
    for (const source of [null, undefined, "", "billed", "REPORTED", 1]) {
      assert.deepEqual(reportedCostPair(1, source), { cost: null, source: null }, `no known source: ${String(source)}`);
    }
  });

  test("the label says the single source, `mixed` for more than one, and nothing when no call has a cost", () => {
    assert.equal(costSourceLabel(3, 0, 0), "reported");
    assert.equal(costSourceLabel(0, 2, 0), "estimated");
    assert.equal(costSourceLabel(0, 0, 5), "computed");
    assert.equal(costSourceLabel(1, 0, 1), "mixed");
    assert.equal(costSourceLabel(1, 1, 1), "mixed");
    assert.equal(costSourceLabel(0, 0, 0), null);
  });
});

describe("owner dashboard S2c: the cost a provider reports", { skip: skip ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  before(async () => {
    pool = testPool();
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
      await applyMigrations(client, migrationsDir);
    } finally { client.release(); }
    await pool.query("INSERT INTO control_plane.trips(id,slug,lifecycle_state,title) VALUES ($1,$2,'active','t')", [T1, `reported-${suffix}`]);
  });
  after(async () => { await pool.end(); });

  describe("the runner wrapper", () => {
    const wrapped = (provider: string, model: string, result: RunnerResult<unknown>, service = "relay.interpret") => {
      const ledger = databaseUsageLedger(pool);
      const runner = withUsageLedger({ describe: () => ({ provider, model }), run: async () => result as never } satisfies StructuredModelRunner, ledger, { service });
      return { ledger, call: () => runner.run({ task: "interpret", prompt: "p", parse: (raw) => raw, attribution: { tripId: T1 } }) };
    };

    test("an OpenRouter call that reports usage.cost is recorded with that figure, as reported", async () => {
      const { ledger, call } = wrapped("openrouter", "vendor/model-r", {
        ok: true, value: 1, attempts: 1, ms: 5, usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.00016698, costKind: "billed" },
      }, "s2c.openrouter");
      await call();
      await ledger.flush();
      assert.deepEqual(await rowsOf("s2c.openrouter"), [{ provider: "openrouter", model: "vendor/model-r", cost: "0.00016698", cost_source: "reported" }]);
    });

    test("a Claude CLI call (the stream's real result event) records its total_cost_usd as ESTIMATED: it is what the call would cost at API prices, not money spent", async () => {
      const stdout = `${JSON.stringify({
        type: "result", subtype: "success", is_error: false, result: "{}", total_cost_usd: 0.0421,
        usage: { input_tokens: 10, output_tokens: 7, cache_read_input_tokens: 3 },
      })}\n`;
      const answer = claudeStreamAnswer(stdout);
      assert.ok(answer.ok);
      const { ledger, call } = wrapped("claude", "model-c", { ok: true, value: 1, attempts: 1, ms: 5, ...(answer.ok && answer.usage ? { usage: answer.usage } : {}) }, "s2c.claude");
      await call();
      await ledger.flush();
      assert.deepEqual(answer.ok && answer.usage?.costKind, "api_equivalent", "the parser says what kind of figure it is");
      assert.deepEqual(await rowsOf("s2c.claude"), [{ provider: "claude", model: "model-c", cost: "0.04210000", cost_source: "estimated" }]);
    });

    test("a cost whose kind the runner does not state is never called billed: it is estimated", async () => {
      const { ledger, call } = wrapped("openrouter", "vendor/model-r", { ok: true, value: 1, attempts: 1, ms: 5, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.25 } }, "s2c.nokind");
      await call();
      await ledger.flush();
      assert.deepEqual(await rowsOf("s2c.nokind"), [{ provider: "openrouter", model: "vendor/model-r", cost: "0.25000000", cost_source: "estimated" }]);
    });

    test("a runner that reports no cost (the Codex CLI: tokens at most) leaves it NULL: nothing is guessed from a price", async () => {
      await pool.query("DELETE FROM control_plane.model_prices");
      const price = parsePriceInput({ provider: "codex", model: "model-x", input: "100", output: "100", from: "2026-01-01" }, new Date(), { allowPast: true });
      assert.ok(price.ok);
      if (price.ok) await insertPrice(pool, price, "test");
      const { ledger, call } = wrapped("codex", "model-x", { ok: true, value: 1, attempts: 1, ms: 5, usage: { totalTokens: 5000 } }, "s2c.codex");
      await call();
      await ledger.flush();
      assert.deepEqual(await rowsOf("s2c.codex"), [{ provider: "codex", model: "model-x", cost: null, cost_source: null }]);
    });

    test("a failed call that still reported a cost keeps it; one that reported none has none", async () => {
      const a = wrapped("openrouter", "vendor/model-r", { ok: false, reason: "BAD_OUTPUT", detail: "DETAIL", attempts: 1, ms: 5, usage: { inputTokens: 5, outputTokens: 5, costUsd: 0.5, costKind: "billed" } }, "s2c.failed");
      await a.call();
      const b = wrapped("openrouter", "vendor/model-r", { ok: false, reason: "TIMED_OUT", attempts: 1, ms: 5 }, "s2c.failed");
      await b.call();
      await a.ledger.flush(); await b.ledger.flush();
      const rows = await rowsOf("s2c.failed");
      assert.deepEqual(rows.map((r) => r.cost).sort(), ["0.50000000", null].sort());
    });
  });

  describe("what the table will hold", () => {
    test("a figure that is not a cost (NaN, negative, beyond the bound, a source nobody knows) is stored as NULL with its source; the call's tokens are kept", async () => {
      const ev = (reportedCostUsd: number | null, costSource: "reported" | "estimated" | null) =>
        recordUsageEvent(pool, { service: "s2c.bad", outcome: "ok", provider: "claude", model: "m", inputTokens: 7, outputTokens: 7, reportedCostUsd, costSource });
      await ev(Number.NaN, "reported");
      await ev(-1, "reported");
      await ev(MAX_REPORTED_COST_USD + 1, "reported");
      await ev(1, null);
      await ev(null, "reported");
      await ev(2, "estimated");
      const rows = await pool.query("SELECT reported_cost_usd::text AS cost, cost_source, input_tokens FROM control_plane.model_usage_events WHERE service = 's2c.bad' ORDER BY reported_cost_usd NULLS FIRST");
      assert.equal(rows.rowCount, 6, "no row was lost to a bad cost");
      assert.deepEqual(rows.rows.map((r) => [r.cost, r.cost_source]), [[null, null], [null, null], [null, null], [null, null], [null, null], ["2.00000000", "estimated"]]);
      assert.ok(rows.rows.every((r) => r.input_tokens === "7" || r.input_tokens === 7));
    });

    test("the table itself refuses a dollar figure with no source, a source with no figure, a source outside the closed set and a figure out of range", async () => {
      const insert = (cost: unknown, source: unknown) => pool.query(
        "INSERT INTO control_plane.model_usage_events (id, service, outcome, reported_cost_usd, cost_source) VALUES ($1, 's2c.raw', 'ok', $2, $3)",
        [`usg_${randomBytes(12).toString("hex")}`, cost, source]);
      await assert.rejects(insert("1.5", null), /model_usage_events_cost_pair/);
      await assert.rejects(insert(null, "reported"), /model_usage_events_cost_pair/);
      await assert.rejects(insert("1.5", "billed"), /cost_source/);
      await assert.rejects(insert("1.5", "deferred"), /model_usage_events_cost_pair/, "a deferred row has no figure");
      await insert(null, "deferred");
      await assert.rejects(insert("-1", "reported"), /reported_cost_usd/);
      await assert.rejects(insert("1000000.01", "reported"), /reported_cost_usd/);
      await insert("1.5", "reported");
      await insert(null, null);
    });
  });

  describe("reading it back", () => {
    const D = (day: string, time = "12:00:00") => new Date(`${day}T${time}Z`);
    const query = (raw: Record<string, unknown>) => {
      const parsed = parseUsageQuery({ by: "model", from: "2026-12-01", to: "2026-12-05", limit: "100", ...raw }, new Date("2026-12-06T00:00:00Z"));
      assert.ok(parsed.ok);
      return parsed.ok ? parsed.query : (undefined as never);
    };
    const addPrice = async (model: string, from: string, input: string, output: string) => {
      const parsed = parsePriceInput({ provider: "claude", model, input, output, from }, new Date(), { allowPast: true });
      assert.ok(parsed.ok);
      if (parsed.ok) assert.equal(await insertPrice(pool, parsed, "test"), true);
    };
    const ev = (over: Parameters<typeof recordUsageEvent>[1]) => recordUsageEvent(pool, { service: "s2c.read", outcome: "ok", provider: "claude", ...over });

    before(async () => {
      await pool.query("DELETE FROM control_plane.model_usage_events");
      await pool.query("DELETE FROM control_plane.model_prices");
      await addPrice("priced", "2026-12-01", "3", "15");
      await ev({ occurredAt: D("2026-12-02"), model: "priced", inputTokens: 1_000_000, outputTokens: 100_000, reportedCostUsd: 0.2, costSource: "reported" }); // the price would say 4.5
      await ev({ occurredAt: D("2026-12-03"), model: "priced", inputTokens: 1_000_000, outputTokens: 100_000 });                                                // no reported cost: 4.5 from the price
      await ev({ occurredAt: D("2026-12-03"), model: "unpriced", inputTokens: 5, outputTokens: 5 });                                                           // nothing: unknown
    });

    test("a reported cost is read before the price, the price prices only what reported none, and what neither covers is unknown (null, never 0)", async () => {
      const report = await usageReport(pool, query({}));
      const priced = report.rows.find((r) => r.key === "claude/priced")!;
      assert.equal(priced.calls, 2);
      assert.equal(priced.reportedCalls, 1);
      assert.equal(priced.computedCalls, 1);
      assert.equal(priced.costSource, "mixed");
      near(priced.costUsd, 4.7, "0.2 reported + 4.5 from the price (not 9.0: the reported call is not priced as well)");
      const unpriced = report.rows.find((r) => r.key === "claude/unpriced")!;
      assert.equal(unpriced.costUsd, null);
      assert.equal(unpriced.costSource, null);
      assert.equal(unpriced.unpricedCalls, 1);
      assert.equal(report.totals.unpricedCalls, 1);
      assert.deepEqual(report.unpricedModels, [{ provider: "claude", model: "unpriced", calls: 1 }]);
    });

    test("a price changed or added later, even dated before the call, never rewrites a reported cost; it does move what was computed", async () => {
      const before = await usageReport(pool, query({ by: "day" }));
      await addPrice("priced", "2026-12-02", "30", "150"); // ten times the price, in force from the reported call's own day
      await addPrice("unpriced", "2026-12-01", "1", "1");
      const after = await usageReport(pool, query({ by: "day" }));
      const cost = (r: typeof before, day: string) => r.rows.find((x) => x.key === day)!.costUsd;
      near(cost(before, "2026-12-02"), 0.2, "the reported day, before the price change");
      near(cost(after, "2026-12-02"), 0.2, "the reported day is the same after a ten-times price dated from its own day");
      near(cost(before, "2026-12-03"), 4.5, "the computed call, before: priced at 3 and 15");
      near(cost(after, "2026-12-03"), 45.00001, "the computed calls follow the price table: 45 at the new price, 10 millionths for the other");
      await pool.query("DELETE FROM control_plane.model_prices WHERE effective_from > '2026-12-01T00:00:00Z' OR model = 'unpriced'");
    });

    test("a companion row marked deferred is unknown and never priced from the table, so a gap booked by the next reading is not counted twice", async () => {
      // The rows the worker writes for one series when the host gives a cost, then none, then a cost again. Hermes's own cost grew from 0 to
      // 1.5 over the three sweeps; a price row is in force for the model, and would price the middle row (1M input tokens) at 3 dollars.
      const row = (day: string, calls: number, cost: string | null, source: string | null, tokens: number) => pool.query(
        `INSERT INTO control_plane.model_usage_events (id, occurred_at, service, provider, model, input_tokens, output_tokens, outcome, calls, reported_cost_usd, cost_source)
         VALUES ($1, $2, 's2c.deferred', 'claude', 'priced', $3, 0, 'ok', $4, $5, $6)`,
        [`usg_${randomBytes(12).toString("hex")}`, D(day), tokens, calls, cost, source]);
      try {
        await row("2026-12-02", 5, "1.000000", "estimated", 100);
        await row("2026-12-03", 1, null, "deferred", 1_000_000);
        await row("2026-12-04", 1, "0.500000", "estimated", 100);
        const report = await usageReport(pool, query({ service: "s2c.deferred", by: "day" }));
        near(report.totals.costUsd, 1.5, "the total is Hermes's own growth, not 1.5 + 3");
        assert.equal(report.totals.estimatedCalls, 6);
        assert.equal(report.totals.computedCalls, 0, "the deferred row was not priced");
        assert.equal(report.totals.unpricedCalls, 1, "it is counted as unknown");
        assert.equal(report.rows.find((r) => r.key === "2026-12-03")!.costUsd, null);
        const csv = usageCsv(report).trimEnd().split("\r\n");
        assert.match(csv[csv.length - 1]!, /^TOTAL,,7,.*,estimated,0,6,0,1$/);
      } finally {
        await pool.query("DELETE FROM control_plane.model_usage_events WHERE service = 's2c.deferred'");
      }
    });

    test("the CSV says the source and the unknown calls", async () => {
      const csv = usageCsv(await usageReport(pool, query({})));
      const lines = csv.trimEnd().split("\r\n");
      assert.equal(lines[0], "model,label,calls,ok_calls,fallback_calls,input_tokens,output_tokens,total_tokens,no_token_calls,cost_usd,cost_source,reported_calls,estimated_calls,computed_calls,unpriced_calls");
      assert.match(lines.find((l) => l.startsWith("claude/priced"))!, /,mixed,1,0,1,0$/);
      assert.match(lines.find((l) => l.startsWith("claude/unpriced"))!, /,,0,0,0,1$/);
      assert.match(lines[lines.length - 1]!, /^TOTAL,,3,.*,mixed,1,0,1,1$/);
    });
  });
});
