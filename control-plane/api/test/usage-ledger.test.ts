/**
 * The usage ledger's pure parts (usage-ledger.ts, owner-usage-queries.ts), with no database: what the wrapper hands to the ledger for
 * each kind of runner result, that it never changes a call and never records one that reached no model, that a switchable runner is
 * still switchable once wrapped, the switch's reading, and the strict shape of a report request and a price.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { RunnerResult, StructuredModelRequest, StructuredModelRunner } from "../src/model-runner.js";
import { isSwitchableRunner, switchableRunner } from "../src/model-task-settings.js";
import { parseUsageQuery } from "../src/owner-usage-queries.js";
import {
  databaseUsageLedger, parsePriceInput, recordUsageEvent, serviceForTask, usageLedgerFromEnv, usageLedgerSetting, withUsageLedger, type UsageEvent, type UsageLedger,
} from "../src/usage-ledger.js";

function memoryLedger(): UsageLedger & { events: UsageEvent[] } {
  const events: UsageEvent[] = [];
  return { events, record: (event) => { events.push(event); }, flush: async () => {} };
}

function runnerReturning(result: RunnerResult<unknown>, extra: Partial<StructuredModelRunner> = {}): StructuredModelRunner {
  return {
    describe: () => ({ provider: "openrouter", model: "vendor/primary-model" }),
    describeFallback: () => ({ provider: "claude", model: "fallback-model" }),
    run: async () => result as never,
    ...extra,
  };
}
const request = (task: string, extra: Partial<StructuredModelRequest<unknown>> = {}): StructuredModelRequest<unknown> =>
  ({ task, prompt: "PROMPT-MARKER", parse: (raw) => raw, ...extra });

describe("withUsageLedger", () => {
  test("a good call leaves one event: service, the pinned model, counts, latency, the trip it was attributed to", async () => {
    const ledger = memoryLedger();
    const runner = withUsageLedger(runnerReturning({ ok: true, value: {}, attempts: 1, ms: 842, usage: { inputTokens: 1200, outputTokens: 80 } }), ledger);
    const result = await runner.run(request("interpret", { attribution: { tripId: "trip_abcdefgh1" } }));
    assert.equal(result.ok, true);
    assert.deepEqual(ledger.events, [{
      tripId: "trip_abcdefgh1", userId: null, service: "relay.interpret", provider: "openrouter", model: "vendor/primary-model",
      inputTokens: 1200, outputTokens: 80, totalTokens: null, latencyMs: 842, outcome: "ok", usedFallback: false,
    }]);
  });

  test("a call the fallback answered is recorded under the FALLBACK's model (describe alone would name the primary)", async () => {
    const ledger = memoryLedger();
    const runner = withUsageLedger(runnerReturning({ ok: true, value: {}, attempts: 1, ms: 5, usedFallback: true, usage: { inputTokens: 10, outputTokens: 2 } }), ledger);
    await runner.run(request("extract_intake"));
    assert.equal(ledger.events[0]!.model, "fallback-model");
    assert.equal(ledger.events[0]!.provider, "claude");
    assert.equal(ledger.events[0]!.usedFallback, true);
    assert.equal(ledger.events[0]!.service, "relay.extract");
  });

  test("a failure is recorded as its reason, a closed word, and NEVER its detail (a BAD_OUTPUT detail is the model's own text)", async () => {
    const ledger = memoryLedger();
    const runner = withUsageLedger(runnerReturning({ ok: false, reason: "BAD_OUTPUT", detail: "DETAIL-MARKER: the model said this", attempts: 2, ms: 99 }), ledger);
    const result = await runner.run(request("read_image"));
    assert.equal(result.ok, false);
    assert.equal(ledger.events[0]!.outcome, "bad_output");
    assert.equal(JSON.stringify(ledger.events).includes("MARKER"), false);
  });

  test("a provider that reports only a total keeps the total and leaves input and output empty (not guessed)", async () => {
    const ledger = memoryLedger();
    await withUsageLedger(runnerReturning({ ok: true, value: {}, attempts: 1, ms: 1, usage: { totalTokens: 500 } }), ledger).run(request("plan_review"));
    assert.equal(ledger.events[0]!.inputTokens, null);
    assert.equal(ledger.events[0]!.totalTokens, 500);
  });

  test("NOT_CONFIGURED reached no model and leaves no row", async () => {
    const ledger = memoryLedger();
    await withUsageLedger(runnerReturning({ ok: false, reason: "NOT_CONFIGURED", attempts: 0, ms: 0 }), ledger).run(request("interpret"));
    assert.deepEqual(ledger.events, []);
  });

  test("the call's answer is passed through untouched, and a ledger that throws changes nothing", async () => {
    const result: RunnerResult<unknown> = { ok: true, value: { a: 1 }, attempts: 1, ms: 3 };
    const angry: UsageLedger = { record: () => { throw new Error("db down"); }, flush: async () => {} };
    assert.equal(await withUsageLedger(runnerReturning(result), angry).run(request("interpret")), result);
  });

  test("a runner that cannot say what it is is still recorded, unnamed", async () => {
    const ledger = memoryLedger();
    const bare: StructuredModelRunner = { run: async () => ({ ok: true, value: {}, attempts: 1, ms: 1 }) as never };
    await withUsageLedger(bare, ledger).run(request("group_judge"));
    assert.equal(ledger.events[0]!.model, null);
    assert.equal(ledger.events[0]!.service, "relay.judge");
  });

  test("wrapped OUTSIDE a switchable runner it is still switchable, and a /model override is recorded under the override's model", async () => {
    const ledger = memoryLedger();
    const base = runnerReturning({ ok: true, value: {}, attempts: 1, ms: 1 });
    const overridden = runnerReturning({ ok: true, value: {}, attempts: 1, ms: 1 }, { describe: () => ({ provider: "claude", model: "override-model" }), describeFallback: () => null });
    const switchable = switchableRunner(base, () => overridden);
    const wrapped = withUsageLedger(switchable, ledger);
    assert.equal(isSwitchableRunner(wrapped), true);
    assert.equal(typeof wrapped.canServe, "function");
    wrapped.apply(new Map([["interpret", { runner: "claude", model: "override-model" } as never]]));
    await wrapped.run(request("interpret"));
    assert.equal(ledger.events[0]!.model, "override-model");
    assert.equal(wrapped.effective("interpret").source, "override");
  });

  test("with no ledger the runner comes back as it is", () => {
    const runner = runnerReturning({ ok: true, value: {}, attempts: 1, ms: 1 });
    assert.equal(withUsageLedger(runner, undefined), runner);
  });
});

describe("the switch", () => {
  test("only exactly 1 turns it on; anything else is off, and an unrecognised value is flagged", () => {
    assert.deepEqual(usageLedgerSetting({ USAGE_LEDGER_ENABLED: "1" }), { enabled: true, unrecognized: false });
    assert.deepEqual(usageLedgerSetting({}), { enabled: false, unrecognized: false });
    assert.deepEqual(usageLedgerSetting({ USAGE_LEDGER_ENABLED: "0" }), { enabled: false, unrecognized: false });
    assert.deepEqual(usageLedgerSetting({ USAGE_LEDGER_ENABLED: "true" }), { enabled: false, unrecognized: true });
  });

  test("every process says whether it records: on names what is NOT recorded, off says so, on without a database says why", () => {
    const lines: string[] = [];
    const db = { query: async () => ({ rows: [], rowCount: 0 }) } as never;
    assert.ok(usageLedgerFromEnv({ USAGE_LEDGER_ENABLED: "1" }, db, (l) => lines.push(l), "relay"));
    assert.match(lines.join("\n"), /usage_ledger\.enabled/);
    assert.match(lines.join("\n"), /companion/);
    lines.length = 0;
    assert.equal(usageLedgerFromEnv({}, db, (l) => lines.push(l), "relay"), undefined);
    assert.match(lines.join("\n"), /usage_ledger\.disabled/);
    lines.length = 0;
    assert.equal(usageLedgerFromEnv({ USAGE_LEDGER_ENABLED: "1" }, undefined, (l) => lines.push(l), "relay"), undefined);
    assert.match(lines.join("\n"), /no database/);
  });
});

describe("mapping and parsing", () => {
  test("a task nobody mapped is `other`, never its own free text", () => {
    assert.equal(serviceForTask("interpret"), "relay.interpret");
    assert.equal(serviceForTask("something; DROP"), "other");
  });

  test("a report request: closed group list, strict calendar dates, inclusive end day, bounded range, id-shaped filters", () => {
    const now = new Date("2026-12-10T15:00:00Z");
    const ok = parseUsageQuery({ by: "trip", from: "2026-12-01", to: "2026-12-03", trip: "trip_abcdefgh1" }, now);
    assert.ok(ok.ok);
    if (ok.ok) {
      assert.equal(ok.query.from.toISOString(), "2026-12-01T00:00:00.000Z");
      assert.equal(ok.query.until.toISOString(), "2026-12-04T00:00:00.000Z", "the end day is included");
    }
    const dflt = parseUsageQuery({}, now);
    assert.ok(dflt.ok);
    if (dflt.ok) { assert.equal(dflt.query.by, "service"); assert.equal(dflt.query.until.toISOString(), "2026-12-11T00:00:00.000Z"); }
    const bad = (raw: Record<string, unknown>) => { const r = parseUsageQuery(raw, now); return r.ok ? "ok" : r.error; };
    assert.equal(bad({ by: "password" }), "INVALID_GROUP");
    assert.equal(bad({ by: ["trip"] }), "INVALID_GROUP");
    assert.equal(bad({ from: "2026-02-30" }), "INVALID_DATE");
    assert.equal(bad({ from: "2026-12-01T00:00:00Z" }), "INVALID_DATE");
    assert.equal(bad({ from: "2026-12-05", to: "2026-12-01" }), "INVALID_RANGE");
    assert.equal(bad({ from: "2020-01-01", to: "2026-12-01" }), "INVALID_RANGE");
    assert.equal(bad({ trip: "x'; --" }), "INVALID_FILTER");
    assert.equal(bad({ user: "trip_abcdefgh1" }), "INVALID_FILTER");
    assert.equal(bad({ service: "A B" }), "INVALID_FILTER");
    assert.equal(bad({ limit: "0" }), "INVALID_LIMIT");
    assert.equal(bad({ limit: "-5" }), "INVALID_LIMIT");
  });

  test("a price: a plain decimal in dollars per million, a provider and model of the ledger's own shape, an optional strict date", () => {
    const now = new Date("2026-12-10T00:00:00Z");
    const good = parsePriceInput({ provider: "claude", model: "model-1", input: "3", output: "15.5", from: "2026-12-11" }, now);
    assert.ok(good.ok);
    if (good.ok) assert.equal(good.effectiveFrom.toISOString(), "2026-12-11T00:00:00.000Z");
    const free = parsePriceInput({ provider: "openrouter", model: "vendor/free:free", input: "0", output: "0" }, now);
    assert.ok(free.ok, "zero is a real price");
    if (free.ok) assert.equal(free.effectiveFrom.toISOString(), now.toISOString(), "no date means now");
    const code = (raw: Parameters<typeof parsePriceInput>[0]) => { const r = parsePriceInput(raw, now); return r.ok ? "ok" : r.error; };
    assert.equal(code({ provider: "Claude", model: "m", input: "1", output: "1" }), "INVALID_PROVIDER");
    assert.equal(code({ provider: "claude", model: "has space", input: "1", output: "1" }), "INVALID_MODEL");
    assert.equal(code({ provider: "claude", model: "m", input: "-1", output: "1" }), "INVALID_PRICE");
    assert.equal(code({ provider: "claude", model: "m", input: "1e3", output: "1" }), "INVALID_PRICE");
    assert.equal(code({ provider: "claude", model: "m", input: "1", output: "" }), "INVALID_PRICE");
    assert.equal(code({ provider: "claude", model: "m", input: "1", output: "1", from: "yesterday" }), "INVALID_DATE");
  });

  test("a price date is a real calendar day or instant in 2000-2100: 2026-02-30 and an hour 25 are refused, not rolled over, and a year the driver would store in local-time drift is refused", () => {
    const now = new Date("2026-12-10T00:00:00Z");
    const code = (from: unknown) => { const r = parsePriceInput({ provider: "claude", model: "m", input: "1", output: "1", from }, now); return r.ok ? "ok" : r.error; };
    for (const from of ["2026-02-30", "2027-13-01", "2027-00-10", "2027-01-01T25:00Z", "2027-01-01T10:61Z", "0000-01-01", "0050-06-01", "1999-12-31", "2101-01-01", "9999-12-31", 20261211]) {
      assert.equal(code(from), "INVALID_DATE", String(from));
    }
    assert.equal(code("2027-02-28"), "ok");
    assert.equal(code("2028-02-29"), "ok", "a real leap day");
    assert.equal(code("2027-02-29"), "INVALID_DATE", "not a leap year");
    assert.equal(code("2027-06-01T10:30:15Z"), "ok");
  });

  test("a price may not start in the past (it would rewrite what calls already recorded cost): PRICE_IN_PAST, a minute of clock slack, and an explicit allowPast for the operator's --backdate", () => {
    const now = new Date("2026-12-10T12:00:00Z");
    const code = (from: string | undefined, options?: { allowPast?: boolean }) => {
      const r = parsePriceInput({ provider: "claude", model: "m", input: "1", output: "1", ...(from ? { from } : {}) }, now, options);
      return r.ok ? "ok" : r.error;
    };
    assert.equal(code("2026-12-09"), "PRICE_IN_PAST");
    assert.equal(code("2026-12-10"), "PRICE_IN_PAST", "00:00 today is already past");
    assert.equal(code("2026-12-10T11:58:00Z"), "PRICE_IN_PAST");
    assert.equal(code("2026-12-10T11:59:30Z"), "ok", "within the minute of slack");
    assert.equal(code("2026-12-11"), "ok");
    assert.equal(code(undefined), "ok", "absent means now");
    assert.equal(code("2026-12-09", { allowPast: true }), "ok");
    assert.equal(code("1999-01-01", { allowPast: true }), "INVALID_DATE", "allowPast does not widen the year range");
  });

  test("recording runs in a short transaction with its own lock and statement timeouts, on a client of its own", async () => {
    const statements: string[] = [];
    const client = { query: async (text: string) => { statements.push(text.replace(/\s+/g, " ").trim().slice(0, 40)); return { rowCount: 1, rows: [] }; }, release: () => { statements.push("release"); } };
    const db = { query: async () => { throw new Error("must not use the pool directly"); }, connect: async () => client } as never;
    assert.equal(await recordUsageEvent(db, { service: "relay.interpret", outcome: "ok" }, { timeoutMs: 1500 }), true);
    assert.deepEqual(statements.slice(0, 3), ["BEGIN", "SET LOCAL lock_timeout = '1500ms'", "SET LOCAL statement_timeout = '1500ms'"]);
    assert.match(statements[3]!, /^INSERT INTO control_plane\.model_usage_ev/);
    assert.deepEqual(statements.slice(4), ["COMMIT", "release"]);
  });

  test("the ledger runs at most two writes at once, queues up to 100, drops the rest and says how many in ONE line when it drains", async () => {
    let inFlight = 0; let peak = 0; let started = 0;
    const waiting: Array<() => void> = [];
    const client = {
      query: async (text: string) => {
        if (text.startsWith("INSERT")) {
          started += 1; inFlight += 1; peak = Math.max(peak, inFlight);
          await new Promise<void>((resolve) => waiting.push(resolve));
          inFlight -= 1;
        }
        return { rowCount: 1, rows: [] };
      },
      release: () => {},
    };
    const lines: string[] = [];
    const ledger = databaseUsageLedger({ query: async () => ({ rowCount: 1, rows: [] }), connect: async () => client } as never, (line) => lines.push(line));
    for (let i = 0; i < 150; i += 1) ledger.record({ service: "relay.interpret", outcome: "ok" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(peak, 2, "two connections at most");
    assert.deepEqual(lines, [], "nothing is said until the burst is over");
    while (waiting.length || inFlight) { waiting.splice(0).forEach((resolve) => resolve()); await new Promise((resolve) => setImmediate(resolve)); }
    await ledger.flush();
    assert.equal(started, 100, "the 100 that fit were written; the other 50 were dropped");
    const dropped = lines.filter((line) => line.includes("usage_ledger.dropped"));
    assert.equal(dropped.length, 1);
    assert.match(dropped[0]!, /"count":50/);
  });
});
