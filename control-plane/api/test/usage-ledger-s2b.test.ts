/**
 * Slice S2b's pure parts, with no database: a per-wrapper service label, the Hermes one-shots that go through no runner, the
 * sidecar's HTTP ledger and the shape of what it may report, who a call is attributed to, and the CSV's cell rules.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { attributionFor, type RunnerResult, type StructuredModelRequest, type StructuredModelRunner } from "../src/model-runner.js";
import { csvCell, usageCsv, usageCsvFilename } from "../src/owner-usage-csv.js";
import { REPORT_BUDGET_MAX, SessionReportBudget } from "../src/interview-usage.js";
import type { UsageReport } from "../src/owner-usage-queries.js";
import {
  REPORTED_MAX_LATENCY_MS, REPORTED_MAX_TOKENS, databaseUsageLedger, httpUsageLedger, parseReportedUsage, recordHermesCall, runWithUsageLedger, setProcessUsageLedger, withUsageLedger, UNWIRED_SOURCES,
  type UsageEvent, type UsageLedger,
} from "../src/usage-ledger.js";

function memoryLedger(): UsageLedger & { events: UsageEvent[] } {
  const events: UsageEvent[] = [];
  return { events, record: (event) => { events.push(event); }, flush: async () => {} };
}
const runnerReturning = (result: RunnerResult<unknown>): StructuredModelRunner => ({
  describe: () => ({ provider: "claude", model: "model-a" }),
  run: async () => result as never,
});
const request = (task: string, extra: Partial<StructuredModelRequest<unknown>> = {}): StructuredModelRequest<unknown> =>
  ({ task, prompt: "PROMPT-MARKER", parse: (raw) => raw, ...extra });

describe("withUsageLedger: a service label for a whole wrapper", () => {
  test("the interview sidecar's runner records every task as `interview`; without the option the task decides", async () => {
    const ledger = memoryLedger();
    const ok: RunnerResult<unknown> = { ok: true, value: {}, attempts: 1, ms: 5, usage: { inputTokens: 10, outputTokens: 2 } };
    await withUsageLedger(runnerReturning(ok), ledger, { service: "interview" }).run(request("extract_itinerary"));
    await withUsageLedger(runnerReturning(ok), ledger).run(request("extract_itinerary"));
    assert.deepEqual(ledger.events.map((e) => e.service), ["interview", "relay.extract"]);
  });

  test("a label that is not a service word is ignored (the task decides), never written", async () => {
    const ledger = memoryLedger();
    await withUsageLedger(runnerReturning({ ok: true, value: {}, attempts: 1, ms: 1 }), ledger, { service: "Not A Service!" }).run(request("interpret"));
    assert.equal(ledger.events[0]!.service, "relay.interpret");
  });
});

describe("recordHermesCall: the one-shots that print no token counts", () => {
  test("a good call is one row: service, `hermes`, latency, `ok`, and NO model and NO tokens (so its cost reads unknown)", async () => {
    const ledger = memoryLedger();
    setProcessUsageLedger(ledger);
    try {
      assert.equal(await recordHermesCall("enrichment", async () => "ANSWER-MARKER"), "ANSWER-MARKER", "the answer passes through");
    } finally { setProcessUsageLedger(undefined); }
    assert.equal(ledger.events.length, 1);
    const [event] = ledger.events;
    assert.equal(event!.service, "enrichment");
    assert.equal(event!.provider, "hermes");
    assert.equal(event!.model, null);
    assert.equal(event!.outcome, "ok");
    assert.equal(event!.inputTokens, undefined);
    assert.equal(event!.outputTokens, undefined);
    assert.equal(typeof event!.latencyMs, "number");
  });

  test("a failure is rethrown unchanged and recorded as a closed word; its message is recorded nowhere", async () => {
    const ledger = memoryLedger();
    setProcessUsageLedger(ledger);
    try {
      await assert.rejects(recordHermesCall("enrichment", async () => { throw new Error("hermes timed out (90000ms) — OUTPUT-MARKER"); }), /OUTPUT-MARKER/);
      await assert.rejects(recordHermesCall("enrichment", async () => { throw new Error("hermes exit 1 — OUTPUT-MARKER"); }), /exit 1/);
    } finally { setProcessUsageLedger(undefined); }
    assert.deepEqual(ledger.events.map((e) => e.outcome), ["timed_out", "failed"]);
    assert.equal(JSON.stringify(ledger.events).includes("MARKER"), false);
  });

  test("no ledger: the call just runs. A ledger that throws changes nothing", async () => {
    setProcessUsageLedger(undefined);
    assert.equal(await recordHermesCall("enrichment", async () => 7), 7);
    setProcessUsageLedger({ record: () => { throw new Error("db down"); }, flush: async () => {} });
    try { assert.equal(await recordHermesCall("enrichment", async () => 8), 8); } finally { setProcessUsageLedger(undefined); }
  });

  test("a scope relabels the extraction fallback `interview` but leaves a web search `enrichment`, and wins over the process ledger", async () => {
    const processLedger = memoryLedger();
    const scoped = memoryLedger();
    setProcessUsageLedger(processLedger);
    try {
      await runWithUsageLedger(scoped, async () => {
        await recordHermesCall("relay.extract", async () => "x");
        await recordHermesCall("enrichment", async () => "y");
      }, { service: "interview" });
    } finally { setProcessUsageLedger(undefined); }
    assert.deepEqual(scoped.events.map((e) => e.service), ["interview", "enrichment"]);
    assert.deepEqual(processLedger.events, []);
  });

  test("the boot line names what a total still leaves out", () => {
    assert.ok(UNWIRED_SOURCES.some((s) => /hermes one-shot/.test(s) && /unknown/.test(s)));
    assert.ok(UNWIRED_SOURCES.some((s) => /interview/.test(s) && /without the cost/.test(s)), "the interview service's missing cost is said at boot");
  });
});

describe("the sidecar's ledger and what it may report", () => {
  test("an event becomes one POST of counts and closed words, no trip and no person; a rejected POST is a warning line, never a throw", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const lines: string[] = [];
    let fail = false;
    const ledger = httpUsageLedger(async (body) => { bodies.push(body); if (fail) throw new Error("API-MARKER 500"); }, (l) => lines.push(l));
    ledger.record({ service: "interview", outcome: "ok", provider: "claude", model: "m", inputTokens: 5, outputTokens: 6, latencyMs: 7, tripId: "trip_abcdefgh1", userId: "user_abcdefgh1" });
    await ledger.flush();
    assert.equal(bodies.length, 1);
    assert.equal("tripId" in bodies[0]!, false);
    assert.equal("userId" in bodies[0]!, false);
    assert.deepEqual(Object.keys(bodies[0]!).sort(), ["inputTokens", "latencyMs", "model", "outcome", "outputTokens", "provider", "service", "totalTokens", "usedFallback"]);
    fail = true;
    ledger.record({ service: "interview", outcome: "failed" });
    await ledger.flush();
    assert.match(lines.join("\n"), /usage_ledger\.report_failed/);
    assert.equal(lines.join("\n").includes("MARKER"), false);
  });

  test("at most four reports are in flight; the rest are dropped and counted in one line", async () => {
    const lines: string[] = [];
    const release: Array<() => void> = [];
    const ledger = httpUsageLedger(() => new Promise<void>((resolve) => { release.push(resolve); }), (l) => lines.push(l));
    for (let i = 0; i < 10; i += 1) ledger.record({ service: "interview", outcome: "ok" });
    assert.equal(release.length, 4);
    release.splice(0).forEach((r) => r());
    await ledger.flush();
    const dropped = lines.filter((l) => l.includes("usage_ledger.dropped"));
    assert.equal(dropped.length, 1);
    assert.match(dropped[0]!, /"count":6/);
  });

  test("a report is a closed shape: only the sidecar's two services, a closed outcome, ledger-shaped model and provider, counts", () => {
    const base = { service: "interview", outcome: "ok", provider: "claude", model: "model-a", inputTokens: 1, outputTokens: 2, latencyMs: 3 };
    assert.equal(parseReportedUsage(base).ok, true);
    for (const bad of [null, [], "x", { ...base, service: "relay.judge" }, { ...base, service: "companion" }, { ...base, service: undefined }, { ...base, outcome: "ok!" }, { ...base, outcome: undefined }]) {
      assert.equal(parseReportedUsage(bad).ok, false, JSON.stringify(bad));
    }
    const odd = parseReportedUsage({ ...base, model: "a b", provider: "A", tripId: "trip_abcdefgh1", prompt: "PROMPT-MARKER" });
    assert.ok(odd.ok);
    if (odd.ok) {
      assert.equal(odd.event.model, null);
      assert.equal(odd.event.provider, null);
      assert.equal(odd.event.tripId, undefined, "a report cannot name a trip");
      assert.equal(JSON.stringify(odd.event).includes("MARKER"), false);
    }
    // The provider is one of the runners this product has: any other word, well shaped or not, is dropped and the call still counts.
    for (const provider of ["claude", "codex", "openrouter", "hermes"]) { const r = parseReportedUsage({ ...base, provider }); assert.ok(r.ok && r.event.provider === provider, provider); }
    for (const provider of ["constructor", "call-dana-0501234567", "anthropic", "Claude", "", 7, null]) { const r = parseReportedUsage({ ...base, provider }); assert.ok(r.ok && r.event.provider === null && r.event.inputTokens === 1, String(provider)); }
  });

  test("F1: every count is a whole number within its bound, or the report is refused whole (a token count is never clamped or rounded; a latency past its cap is clamped)", () => {
    const base = { service: "interview", outcome: "ok" };
    for (const [field, value] of [
      ["inputTokens", REPORTED_MAX_TOKENS + 1], ["outputTokens", 9e15], ["totalTokens", Number.MAX_SAFE_INTEGER], ["inputTokens", 1.5], ["outputTokens", -1],
      ["inputTokens", "5"], ["latencyMs", -1], ["latencyMs", 2.5], ["inputTokens", Number.NaN], ["inputTokens", Infinity], ["inputTokens", {}],
    ] as const) {
      assert.equal(parseReportedUsage({ ...base, [field]: value }).ok, false, `${field}=${String(value)}`);
    }
    const slow = parseReportedUsage({ ...base, inputTokens: 5, latencyMs: 9e15 });
    assert.ok(slow.ok, "a latency past the cap is not a reason to lose the call");
    if (slow.ok) assert.deepEqual([slow.event.latencyMs, slow.event.inputTokens], [REPORTED_MAX_LATENCY_MS, 5]);
    const edge = parseReportedUsage({ ...base, inputTokens: REPORTED_MAX_TOKENS, latencyMs: REPORTED_MAX_LATENCY_MS, outputTokens: 0, totalTokens: null });
    assert.ok(edge.ok);
    if (edge.ok) assert.deepEqual([edge.event.inputTokens, edge.event.outputTokens, edge.event.totalTokens, edge.event.latencyMs], [REPORTED_MAX_TOKENS, 0, null, REPORTED_MAX_LATENCY_MS]);
  });
});

describe("the per-session report budget and the sidecar's own queue", () => {
  test("at most the budget per window per session; the window passes; sessions are independent; the table of sessions is bounded", () => {
    let t = 0;
    const budget = new SessionReportBudget(() => t, 3, 1000);
    assert.deepEqual([1, 2, 3, 4].map(() => budget.take("a")), [true, true, true, false]);
    assert.equal(budget.take("b"), true);
    t = 1000;
    assert.equal(budget.take("a"), true, "a new window");
    assert.equal(REPORT_BUDGET_MAX, 20);
  });

  test("a queue of its own: one write at a time and the configured number waiting, the rest dropped, without touching another ledger's queue", async () => {
    let started = 0;
    const release: Array<() => void> = [];
    const db = { query: async () => ({ rows: [], rowCount: 1 }), connect: async () => ({
      query: async (sql: string) => { if (/INSERT/.test(sql)) { started += 1; await new Promise<void>((r) => release.push(r)); } return { rowCount: 1 }; },
      release: () => {},
    }) } as never;
    const lines: string[] = [];
    const small = databaseUsageLedger(db, (l) => lines.push(l), { concurrency: 1, maxPending: 5 });
    for (let i = 0; i < 50; i += 1) small.record({ service: "interview", outcome: "ok" });
    await new Promise((r) => setImmediate(r));
    assert.equal(started, 1, "one write at a time");
    const big = databaseUsageLedger(db, () => {});
    big.record({ service: "relay.judge", outcome: "ok" });
    await new Promise((r) => setImmediate(r));
    assert.equal(started, 2, "the other ledger's own write is not queued behind the flood");
    for (let i = 0; i < 40; i += 1) { release.splice(0).forEach((r) => r()); await new Promise((r) => setImmediate(r)); }
    await small.flush();
    assert.equal(started, 1 + 1 + 4, "5 of the 50 were kept (one running, four waiting); the rest were dropped");
    assert.match(lines.join("\n"), /"count":45/);
  });
});

describe("attribution", () => {
  test("a caller that knows neither the trip nor the person sends no attribution at all; one that knows only the trip sends only the trip", () => {
    assert.deepEqual(attributionFor({}), {});
    assert.deepEqual(attributionFor({ tripId: "trip_abcdefgh1" }), { attribution: { tripId: "trip_abcdefgh1" } });
    assert.deepEqual(attributionFor({ tripId: "trip_abcdefgh1", userId: "user_abcdefgh1" }), { attribution: { tripId: "trip_abcdefgh1", userId: "user_abcdefgh1" } });
    assert.deepEqual(attributionFor({ userId: "" }), {}, "an empty id is not a person");
  });

  test("the wrapper carries the person to the row; a platform id in that field would be dropped to NULL by the writer's own shape check", async () => {
    const ledger = memoryLedger();
    const ok: RunnerResult<unknown> = { ok: true, value: {}, attempts: 1, ms: 1 };
    await withUsageLedger(runnerReturning(ok), ledger).run(request("interpret", { attribution: { tripId: "trip_abcdefgh1", userId: "user_abcdefgh1" } }));
    assert.equal(ledger.events[0]!.userId, "user_abcdefgh1");
  });
});

describe("the CSV's cells", () => {
  test("a formula start is made inert (`=` `+` `-` `@` tab CR), numbers and nothing are left alone", () => {
    for (const start of ["=1+1", "+1", "-1", "@SUM(A1)", "\tx", "\rx", " =1+1", "\n=1+1", "\n", " "]) assert.match(csvCell(start), /^"?'/, JSON.stringify(start));
    assert.equal(csvCell("=1+1"), "'=1+1");
    assert.equal(csvCell(-3), "-3", "a number is a number");
    assert.equal(csvCell(null), "");
    assert.equal(csvCell(undefined), "");
    assert.equal(csvCell(Number.NaN), "");
  });

  test("RFC 4180: a comma, a quote, a line break or edge spaces get quoted, quotes doubled", () => {
    assert.equal(csvCell("a,b"), '"a,b"');
    assert.equal(csvCell('say "hi"'), '"say ""hi"""');
    assert.equal(csvCell("a\nb"), '"a\nb"');
    assert.equal(csvCell(" a"), "' a", "a leading space is neutralised (the quote then guards the cell)");
    assert.equal(csvCell("a "), '"a "');
    assert.equal(csvCell("plain"), "plain");
  });

  test("a whole report: a header, one row per group with an unpriced cost EMPTY, a TOTAL row, CRLF, and a name built from the parsed query", () => {
    const m = { calls: 2, okCalls: 2, fallbackCalls: 0, inputTokens: 10, outputTokens: 5, totalTokens: 0, noTokenCalls: 0, costUsd: "1.5", costSource: "mixed" as const, reportedCalls: 1, estimatedCalls: 0, computedCalls: 1, unpricedCalls: 0 };
    const report: UsageReport = {
      by: "trip", range: { from: "2026-12-01", to: "2026-12-05" }, filters: { trip: null, user: null, service: null },
      totals: { ...m, calls: 3, reportedCalls: 1, computedCalls: 1, unpricedCalls: 1 }, truncated: false, unpricedModels: [], firstRecordedAt: null,
      rows: [
        { key: "trip_abcdefgh1", label: "alsace", ...m },
        { key: null, label: null, ...m, calls: 1, costUsd: null, costSource: null, reportedCalls: 0, computedCalls: 0, unpricedCalls: 1 },
      ],
    };
    assert.equal(usageCsv(report), [
      "trip,label,calls,ok_calls,fallback_calls,input_tokens,output_tokens,total_tokens,no_token_calls,cost_usd,cost_source,reported_calls,estimated_calls,computed_calls,unpriced_calls",
      "trip_abcdefgh1,alsace,2,2,0,10,5,0,0,1.5,mixed,1,0,1,0",
      ",(unattributed),1,2,0,10,5,0,0,,,0,0,0,1",
      "TOTAL,,3,2,0,10,5,0,0,1.5,mixed,1,0,1,1",
      "",
    ].join("\r\n"));
    assert.equal(usageCsvFilename(report), "kinerary-cost-by-trip-2026-12-01_to_2026-12-05.csv");
  });
});
