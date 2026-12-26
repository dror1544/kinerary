/**
 * Owner dashboard F4, the relay's limit gate (docs/specs/sprint-10/x-owner-f4-strategy-profiles.md sections 3, 4 and 7): unit tests with
 * fakes. No database: the store's totals are a function here, and the gate's own writes go to a recording fake. The database-backed half
 * (an interview answer, a companion turn) is model-limits-relay-db.test.ts.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { limitGate, profileChainsOf, strategyChains, strategyProfilesSetting, strategyTick, USAGE_CACHE_MS, USAGE_CACHE_ENTRIES } from "../src/model-limits.js";
import { quotaChainRunner, type RunnerResult, type StructuredModelRequest, type StructuredModelRunner } from "../src/model-runner.js";
import { describeFor, switchableRunner, type TaskBinding } from "../src/model-task-settings.js";
import { extractItinerary } from "../src/itinerary-extract.js";
import { readBoundaryReply } from "../src/interpret.js";
import { createGroupJudge, JUDGE_TASK } from "../src/relay/group-judge.js";
import { NO_SCOPED_BINDINGS } from "../src/model-bindings.js";
import { NO_STRATEGY, type Strategy, type StrategyLimit, type StrategyProfile, type UsageBucket, type UsageTotals } from "../src/strategy-profiles.js";
import { withUsageLedger, type UsageEvent, type UsageLedger } from "../src/usage-ledger.js";

const NOW = new Date("2026-12-15T12:00:00Z");
const AT = (ms: number) => new Date(NOW.getTime() + ms);
const USER = "user_aaaaaaaa";
const OTHER = "user_bbbbbbbb";
const TRIP = "trip_aaaaaaaa";
const OTHER_TRIP = "trip_bbbbbbbb";
const OWNER = "user_owner001";

const bucket = (tokens: number, extra: Partial<UsageBucket> = {}): UsageBucket => ({ tokens, costUsd: 0, unpricedTokens: 0, unpricedCalls: 0, noTokenCalls: 0, ...extra });
/** Totals where `service` (and `all`) used `tokens` today and this month. */
const used = (tokens: number, service = "relay.interpret", monthTokens = tokens): UsageTotals => ({
  day: new Map([[service, bucket(tokens)], ["all", bucket(tokens)]]),
  month: new Map([[service, bucket(monthTokens)], ["all", bucket(monthTokens)]]),
});
const EMPTY: UsageTotals = { day: new Map(), month: new Map() };

const stop = (over: Partial<StrategyLimit> = {}): StrategyLimit => ({ service: "relay.interpret", subject: "user", unit: "tokens", period: "day", amount: 1000, atLimit: "stop", ...over });
const cheap: TaskBinding = { runner: "openrouter", model: "cheap/one" };
const swap = (over: Partial<StrategyLimit> = {}): StrategyLimit => stop({ atLimit: "switch", switchChain: cheap, ...over });

function strategyOf(limits: StrategyLimit[], extra: { chains?: StrategyProfile["chains"]; ceiling?: number | null; accountLimits?: Map<string, StrategyLimit[]> } = {}): Strategy {
  const profile: StrategyProfile = { id: "prof_aaaaaaaaaaaaaaaaaaaaaaaa", name: "P", isDefault: true, unpricedUsdPerMillion: extra.ceiling ?? null, chains: extra.chains ?? {}, limits };
  return {
    profiles: new Map([[profile.id, profile]]), defaultProfileId: profile.id, assigned: new Map(),
    accountLimits: extra.accountLimits ?? new Map(), tripOwner: new Map([[TRIP, OWNER], [OTHER_TRIP, OWNER]]),
  };
}

/** A database that records what the gate writes (only `recordLimitEvent` is ever sent to it). */
function fakeDb(options: { failWrites?: boolean } = {}) {
  const queries: { sql: string; params: unknown[] }[] = [];
  return {
    queries,
    events: () => queries.filter((q) => q.sql.includes("limit_events")).map((q) => ({
      subject: q.params[2], subjectId: q.params[3], service: q.params[4], period: q.params[6], action: q.params[7], amount: q.params[8], used: q.params[9],
      userId: q.params[11], tripId: q.params[12], refused: q.params[14],
    })),
    async query(sql: string, params: unknown[] = []) {
      queries.push({ sql, params });
      if (options.failWrites) throw new Error("db down");
      return { rows: [{ id: `lev_${queries.length}`, told_at: null }], rowCount: 1 };
    },
  };
}

interface Reads { subject: string; id: string }
function gateWith(strategy: Strategy | undefined, totalsFor: (subject: "user" | "trip", id: string) => UsageTotals | Promise<UsageTotals> = () => EMPTY, options: { ledgerOn?: boolean; readTimeoutMs?: number; db?: ReturnType<typeof fakeDb> } = {}) {
  const db = options.db ?? fakeDb();
  const reads: Reads[] = [];
  const gate = limitGate(db as never, {
    ledgerOn: () => options.ledgerOn ?? true,
    ...(options.readTimeoutMs ? { readTimeoutMs: options.readTimeoutMs } : {}),
    totals: async (subject, id) => { reads.push({ subject, id }); return totalsFor(subject, id); },
  });
  if (strategy) gate.applyStrategy(strategy);
  return { gate, db, reads };
}

describe("the gate: every row of spec section 4", () => {
  const over = used(5000, "relay.interpret");

  test("a limit on relay.interpret stops the interview answer, the boundary reply and native names (task `interpret`)", async () => {
    const { gate } = gateWith(strategyOf([stop()]), () => over);
    const decision = await gate.decide("interpret", { userId: USER, tripId: TRIP }, NOW);
    assert.equal(decision.kind, "stop");
  });

  test("relay.extract covers document and itinerary extraction (extract_intake, extract_itinerary)", async () => {
    for (const task of ["extract_intake", "extract_itinerary"]) {
      const { gate } = gateWith(strategyOf([stop({ service: "relay.extract" })]), () => used(5000, "relay.extract"));
      assert.equal((await gate.decide(task, { userId: USER, tripId: TRIP }, NOW)).kind, "stop", task);
    }
  });

  test("relay.vision covers image reading (read_image)", async () => {
    const { gate } = gateWith(strategyOf([stop({ service: "relay.vision" })]), () => used(5000, "relay.vision"));
    assert.equal((await gate.decide("read_image", { userId: USER, tripId: TRIP }, NOW)).kind, "stop");
  });

  test("a limit on one service never reaches another", async () => {
    const { gate } = gateWith(strategyOf([stop({ service: "relay.extract" })]), () => used(5000, "relay.extract"));
    assert.equal((await gate.decide("interpret", { userId: USER, tripId: TRIP }, NOW)).kind, "allow");
    assert.equal((await gate.decide("read_image", { userId: USER, tripId: TRIP }, NOW)).kind, "allow");
  });

  test("a limit on `all` applies to every gated call, and is counted from everything attributed", async () => {
    const { gate } = gateWith(strategyOf([stop({ service: "all" })]), () => used(5000, "plan_review"));
    for (const task of ["interpret", "extract_intake", "read_image"]) {
      assert.equal((await gate.decide(task, { userId: USER, tripId: TRIP }, NOW)).kind, "stop", task);
    }
  });

  test("the judge: a per-trip limit stops it, with no person; a per-person limit never reaches it", async () => {
    const trip = gateWith(strategyOf([stop({ service: "relay.judge", subject: "trip" })]), () => used(5000, "relay.judge"));
    assert.equal((await trip.gate.decide("group_judge", { tripId: TRIP }, NOW)).kind, "stop");
    const person = gateWith(strategyOf([stop({ service: "all", subject: "user" })]), () => used(5000, "relay.judge"));
    assert.equal((await person.gate.decide("group_judge", { tripId: TRIP }, NOW)).kind, "allow", "the judge call carries no person");
  });

  test("the judge is never switched: a switch limit on `all` reaches it only at its stop amount (F4-8)", async () => {
    const switching = gateWith(strategyOf([swap({ service: "all", subject: "trip", amount: 1000 })]), () => used(5000, "relay.judge"));
    assert.equal((await switching.gate.decide("group_judge", { tripId: TRIP }, NOW)).kind, "allow", "served by its usual chain");
    assert.equal((await switching.gate.decide("interpret", { tripId: TRIP }, NOW)).kind, "switch", "the same limit does switch an interview call");
    const stopping = gateWith(strategyOf([swap({ service: "all", subject: "trip", amount: 1000, stopAmount: 2000 })]), () => used(5000, "relay.judge"));
    assert.equal((await stopping.gate.decide("group_judge", { tripId: TRIP }, NOW)).kind, "stop");
  });

  test("plan review, the interview sidecar, enrichment and anything unmapped are counted under `all` and NEVER stopped or switched", async () => {
    const { gate, reads } = gateWith(strategyOf([stop({ service: "all" }), swap({ service: "all", amount: 10, period: "month" })]), () => used(5000, "plan_review"));
    for (const task of ["plan_review", "enrichment", "sidecar", "something_new"]) {
      assert.equal((await gate.decide(task, { userId: USER, tripId: TRIP }, NOW)).kind, "allow", task);
    }
    assert.equal(reads.length, 0, "not even looked at");
  });

  test("a per-person limit applies only with a person; a per-trip limit only with a trip", async () => {
    const person = gateWith(strategyOf([stop({ subject: "user" })]), () => over);
    assert.equal((await person.gate.decide("interpret", { tripId: TRIP }, NOW)).kind, "allow", "no person, no per-person limit");
    assert.equal(person.reads.length, 0);
    const trip = gateWith(strategyOf([stop({ subject: "trip" })]), () => over);
    assert.equal((await trip.gate.decide("interpret", { userId: USER }, NOW)).kind, "allow", "no trip, no per-trip limit");
    assert.equal((await trip.gate.decide("interpret", {}, NOW)).kind, "allow");
    assert.equal(trip.reads.length, 0);
    assert.equal((await trip.gate.decide("interpret", { userId: USER, tripId: TRIP }, NOW)).kind, "stop");
  });
});

describe("the gate: rules 7 to 9", () => {
  test("rule 7: a stop is a stop at the amount, not before; it is recorded as refused, once, with the usage it stopped on", async () => {
    const { gate, db } = gateWith(strategyOf([stop()]), () => used(999));
    assert.equal((await gate.decide("interpret", { userId: USER, tripId: TRIP }, NOW)).kind, "allow");
    assert.equal(db.events().length, 0, "below the amount nothing is recorded");
    const at = gateWith(strategyOf([stop()]), () => used(1000));
    const decision = await at.gate.decide("interpret", { userId: USER, tripId: TRIP }, NOW);
    assert.equal(decision.kind, "stop");
    assert.ok(decision.kind === "stop" && decision.eventId?.startsWith("lev_") && decision.period === "day");
    assert.deepEqual(at.db.events(), [{ subject: "user", subjectId: USER, service: "relay.interpret", period: "day", action: "stop", amount: 1000, used: 1000, userId: USER, tripId: TRIP, refused: 1 }]);
  });

  test("rule 8: a switch serves the call from the limit's chain from its amount on; with a stop amount it stops there", async () => {
    const strategy = strategyOf([swap({ stopAmount: 2000 })]);
    const below = gateWith(strategy, () => used(999));
    assert.equal((await below.gate.decide("interpret", { userId: USER }, NOW)).kind, "allow");
    const between = gateWith(strategy, () => used(1500));
    const switched = await between.gate.decide("interpret", { userId: USER }, NOW);
    assert.deepEqual(switched, { kind: "switch", binding: cheap });
    assert.deepEqual(between.db.events().map((e) => [e.action, e.refused]), [["switch", 0]], "a switch refuses nothing");
    const beyond = gateWith(strategy, () => used(2000));
    const stopped = await beyond.gate.decide("interpret", { userId: USER }, NOW);
    assert.equal(stopped.kind, "stop");
    assert.deepEqual(beyond.db.events().map((e) => [e.action, e.amount, e.refused]), [["stop", 2000, 1]], "the event says the amount it stopped at");
  });

  test("rule 8: a switch whose chain cannot be built serves the call as usual and says the limit is not enforced", async () => {
    const { gate, db } = gateWith(strategyOf([swap()]), () => used(1500));
    const decision = await gate.decide("interpret", { userId: USER }, NOW, () => false);
    assert.deepEqual(decision, { kind: "allow" });
    assert.deepEqual(db.events().map((e) => [e.action, e.refused]), [["unenforced", 0]]);
  });

  test("rule 9: a stop wins over a switch", async () => {
    const strategy = strategyOf([swap({ service: "relay.interpret" }), stop({ service: "all", amount: 1500 })]);
    const { gate } = gateWith(strategy, () => used(1600));
    assert.equal((await gate.decide("interpret", { userId: USER }, NOW)).kind, "stop");
  });

  test("rule 9: between two switches the narrower scope wins: person over trip, a named service over `all`", async () => {
    const person = { runner: "openrouter", model: "person/chain" } as const;
    const trip = { runner: "openrouter", model: "trip/chain" } as const;
    const named = { runner: "openrouter", model: "named/chain" } as const;
    const all = { runner: "openrouter", model: "all/chain" } as const;
    const a = gateWith(strategyOf([swap({ subject: "user", switchChain: person }), swap({ subject: "trip", switchChain: trip })]), () => used(5000));
    assert.deepEqual(await a.gate.decide("interpret", { userId: USER, tripId: TRIP }, NOW), { kind: "switch", binding: person });
    const b = gateWith(strategyOf([swap({ service: "relay.interpret", switchChain: named }), swap({ service: "all", switchChain: all })]), () => used(5000));
    assert.deepEqual(await b.gate.decide("interpret", { userId: USER, tripId: TRIP }, NOW), { kind: "switch", binding: named });
  });

  test("a day and a month stop both met: the month is the event returned, because 'continue tomorrow' would be false", async () => {
    const strategy = strategyOf([stop({ period: "day", amount: 100 }), stop({ period: "month", amount: 100 })]);
    const { gate, db } = gateWith(strategy, () => used(500));
    const decision = await gate.decide("interpret", { userId: USER }, NOW);
    assert.ok(decision.kind === "stop" && decision.period === "month");
    assert.deepEqual(db.events().map((e) => [e.period, e.refused]).sort(), [["day", 1], ["month", 1]], "both limits are recorded as reached");
  });

  test("an account's own limit replaces its profile's for that key, or switches it off", async () => {
    const own = new Map([[USER, [stop({ amount: 5000 })]]]);
    const higher = gateWith(strategyOf([stop()], { accountLimits: own }), () => used(2000));
    assert.equal((await higher.gate.decide("interpret", { userId: USER }, NOW)).kind, "allow", "its own amount is the one in force");
    const off = new Map([[USER, [stop({ amount: null })]]]);
    const none = gateWith(strategyOf([stop()], { accountLimits: off }), () => used(9000));
    assert.equal((await none.gate.decide("interpret", { userId: USER }, NOW)).kind, "allow");
  });

  test("a cost limit counts calls with no cost at the profile's ceiling price (N4); with none it counts only the known cost", async () => {
    const totals: UsageTotals = { day: new Map([["relay.interpret", bucket(2_000_000, { costUsd: 1, unpricedTokens: 1_000_000, unpricedCalls: 3 })]]), month: new Map() };
    const priced = gateWith(strategyOf([stop({ unit: "cost", amount: 5 })], { ceiling: 10 }), () => totals);
    assert.equal((await priced.gate.decide("interpret", { userId: USER }, NOW)).kind, "stop", "1 + 10 at the ceiling is over 5");
    assert.equal(priced.db.events()[0]!.used, 11);
    const unpriced = gateWith(strategyOf([stop({ unit: "cost", amount: 5 })]), () => totals);
    assert.equal((await unpriced.gate.decide("interpret", { userId: USER }, NOW)).kind, "allow", "no ceiling: only the known 1 counts");
  });
});

describe("AC-F4-1: switched off, or on with nothing saved, nothing is read", () => {
  test("no strategy applied: allow, no totals read, nothing written", async () => {
    const { gate, reads, db } = gateWith(undefined, () => used(1e9));
    for (const task of ["interpret", "extract_intake", "read_image", "group_judge"]) assert.equal((await gate.decide(task, { userId: USER, tripId: TRIP }, NOW)).kind, "allow");
    assert.equal(reads.length, 0);
    assert.equal(db.queries.length, 0);
  });

  test("NO_STRATEGY and a profile with no limit: allow, and the database is never touched", async () => {
    const empty = gateWith(NO_STRATEGY, () => used(1e9));
    const noLimits = gateWith(strategyOf([]), () => used(1e9));
    for (const { gate, reads, db } of [empty, noLimits]) {
      assert.equal((await gate.decide("interpret", { userId: USER, tripId: TRIP }, NOW)).kind, "allow");
      assert.equal(reads.length, 0);
      assert.equal(db.queries.length, 0);
    }
  });

  test("the relay's switchable runner with no gate reaches the same runner as before, and a counting database sees NOTHING", async () => {
    const counting = fakeDb();
    const reached: string[] = [];
    const base = fakeRunner("env", reached);
    const runner = switchableRunner(base, (task, entry) => fakeRunner(`${entry.runner}:${entry.model}`, reached));
    // The state of a relay with the switch off: no gate was constructed, and the refresh only says so.
    const written: unknown[] = [];
    await strategyTick({ db: counting as never, enabled: false, ledgerOn: true, log: () => {}, report: async (_db, process, state) => { written.push([process, state]); } })();
    const result = await runner.run(request("interpret", { userId: USER, tripId: TRIP }));
    assert.ok(result.ok);
    assert.deepEqual(reached, ["env"]);
    assert.equal(counting.queries.length, 0, "nothing was read from, or written to, the ledger or the limit tables");
    assert.deepEqual(written, [["relay", { enabled: false, ledgerOn: true, error: null }]], "the one thing it does is say it is off");
  });

  test("a gate that is on with no profile saved: every call reaches the same runner, no ledger read", async () => {
    const counting = fakeDb();
    const reached: string[] = [];
    const gate = limitGate(counting as never, { ledgerOn: () => true });
    gate.applyStrategy(NO_STRATEGY);
    const runner = switchableRunner(fakeRunner("env", reached), (task, entry) => fakeRunner(`${entry.runner}:${entry.model}`, reached), undefined, { limits: gate, profileChains: profileChainsOf });
    runner.applyStrategy(NO_STRATEGY);
    for (const task of ["interpret", "extract_intake", "read_image", "group_judge"]) assert.ok((await runner.run(request(task, { userId: USER, tripId: TRIP }))).ok);
    assert.deepEqual(reached, ["env", "env", "env", "env"]);
    assert.equal(counting.queries.length, 0);
  });
});

describe("AC-F4-2: one account's or trip's limit never stops, switches or counts another's", () => {
  test("user A over a limit is stopped; user B on the same trip is not, and each is read under its own id only", async () => {
    const { gate, reads } = gateWith(strategyOf([stop({ subject: "user" })]), (subject, id) => (id === USER ? used(5000) : used(10)));
    assert.equal((await gate.decide("interpret", { userId: USER }, NOW)).kind, "stop");
    assert.equal((await gate.decide("interpret", { userId: OTHER }, NOW)).kind, "allow");
    assert.deepEqual(reads, [{ subject: "user", id: USER }, { subject: "user", id: OTHER }]);
  });

  test("trip A over a trip limit is stopped; trip B is not", async () => {
    const { gate } = gateWith(strategyOf([stop({ subject: "trip" })]), (_subject, id) => (id === TRIP ? used(5000) : used(10)));
    assert.equal((await gate.decide("interpret", { tripId: TRIP }, NOW)).kind, "stop");
    assert.equal((await gate.decide("interpret", { tripId: OTHER_TRIP }, NOW)).kind, "allow");
  });

  test("a stop of one subject is recorded against that subject only", async () => {
    const { gate, db } = gateWith(strategyOf([stop({ subject: "user" })]), (_s, id) => (id === USER ? used(5000) : used(10)));
    await gate.decide("interpret", { userId: USER, tripId: TRIP }, NOW);
    await gate.decide("interpret", { userId: OTHER, tripId: TRIP }, NOW);
    assert.deepEqual(db.events().map((e) => e.subjectId), [USER]);
  });

  test("a limit set only on one account's own limits does not reach another account", async () => {
    const own = new Map([[USER, [stop({ amount: 10 })]]]);
    const { gate } = gateWith(strategyOf([], { accountLimits: own }), () => used(5000));
    assert.equal((await gate.decide("interpret", { userId: USER }, NOW)).kind, "stop");
    assert.equal((await gate.decide("interpret", { userId: OTHER }, NOW)).kind, "allow");
  });
});

describe("AC-F4-3 and AC-F4-5: a ledger that cannot be read stops nobody, and says so", () => {
  test("a read that throws answers allow, never a stop and never zero, with the reason word", async () => {
    const { gate, db } = gateWith(strategyOf([stop()]), () => { throw new Error("connection refused"); });
    assert.equal((await gate.decide("interpret", { userId: USER }, NOW)).kind, "allow");
    assert.equal(gate.takeReason(), "usage_read_failed");
    assert.equal(gate.takeReason(), null, "taken once");
    assert.equal(db.events().length, 0, "no event: nothing was reached");
  });

  test("a read slower than the allowance answers allow with `usage_read_timeout`, and its late result is not an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", listener);
    try {
      const { gate } = gateWith(strategyOf([stop()]), () => new Promise<UsageTotals>((_resolve, reject) => setTimeout(() => reject(new Error("late")), 60)), { readTimeoutMs: 15 });
      const started = Date.now();
      assert.equal((await gate.decide("interpret", { userId: USER }, NOW)).kind, "allow");
      assert.ok(Date.now() - started < 50, "did not wait for the slow read");
      assert.equal(gate.takeReason(), "usage_read_timeout");
      await new Promise((resolve) => setTimeout(resolve, 120));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", listener);
    }
  });

  test("a failed read is remembered, so a broken ledger costs one wait and not one per call, and the reason is still said", async () => {
    let calls = 0;
    const { gate } = gateWith(strategyOf([stop()]), () => { calls += 1; throw new Error("down"); });
    await gate.decide("interpret", { userId: USER }, NOW);
    assert.equal(gate.takeReason(), "usage_read_failed");
    await gate.decide("interpret", { userId: USER }, AT(5_000));
    assert.equal(calls, 1);
    assert.equal(gate.takeReason(), "usage_read_failed", "the state the pages read stays true while it lasts");
    await gate.decide("interpret", { userId: USER }, AT(11_000));
    assert.equal(calls, 2, "tried again after the failure allowance");
  });

  test("one subject unreadable, the other readable: the readable one still stops", async () => {
    const { gate } = gateWith(strategyOf([stop({ subject: "user" }), stop({ subject: "trip" })]), (subject) => { if (subject === "user") throw new Error("down"); return used(5000); });
    assert.equal((await gate.decide("interpret", { userId: USER, tripId: TRIP }, NOW)).kind, "stop");
    assert.equal(gate.takeReason(), "usage_read_failed");
  });

  test("with the usage ledger off in this process nothing is read and nobody is stopped", async () => {
    const { gate, reads } = gateWith(strategyOf([stop()]), () => used(1e9), { ledgerOn: false });
    assert.equal((await gate.decide("interpret", { userId: USER }, NOW)).kind, "allow");
    assert.equal(reads.length, 0);
  });

  test("a stop whose event cannot be recorded is still a stop, with no event id (so nobody is told)", async () => {
    const { gate } = gateWith(strategyOf([stop()]), () => used(5000), { db: fakeDb({ failWrites: true }) });
    assert.deepEqual(await gate.decide("interpret", { userId: USER }, NOW), { kind: "stop", eventId: null, period: "day" });
  });

  test("the runner turns a stop into LIMIT_REACHED, with the event id only when there is one", async () => {
    const withId = switchableRunner(fakeRunner("env", []), () => undefined, undefined, { limits: { decide: async () => ({ kind: "stop", eventId: "lev_x", period: "day" }) } });
    assert.deepEqual(await withId.run(request("interpret", {})), { ok: false, reason: "LIMIT_REACHED", attempts: 0, ms: 0, limit: { eventId: "lev_x" } });
    const without = switchableRunner(fakeRunner("env", []), () => undefined, undefined, { limits: { decide: async () => ({ kind: "stop", eventId: null, period: "day" }) } });
    assert.deepEqual(await without.run(request("interpret", {})), { ok: false, reason: "LIMIT_REACHED", attempts: 0, ms: 0 });
  });

  test("a gate that throws never stops a call", async () => {
    const reached: string[] = [];
    const runner = switchableRunner(fakeRunner("env", reached), () => undefined, undefined, { limits: { decide: async () => { throw new Error("boom"); } } });
    assert.ok((await runner.run(request("interpret", {}))).ok);
    assert.deepEqual(reached, ["env"]);
  });
});

describe("the cache: 30 seconds per subject, bounded", () => {
  test("the same subject inside 30 seconds is one read; after it, another; the person and the trip are two subjects", async () => {
    const { gate, reads } = gateWith(strategyOf([stop({ subject: "user" }), stop({ subject: "trip" })]), () => used(10));
    await gate.decide("interpret", { userId: USER, tripId: TRIP }, NOW);
    await gate.decide("interpret", { userId: USER, tripId: TRIP }, AT(USAGE_CACHE_MS - 1));
    assert.deepEqual(reads, [{ subject: "user", id: USER }, { subject: "trip", id: TRIP }]);
    await gate.decide("interpret", { userId: USER, tripId: TRIP }, AT(USAGE_CACHE_MS + 1));
    assert.equal(reads.length, 4);
  });

  test("concurrent calls for one subject share one read", async () => {
    const { gate, reads } = gateWith(strategyOf([stop()]), async () => { await new Promise((r) => setTimeout(r, 10)); return used(10); });
    await Promise.all([1, 2, 3, 4].map(() => gate.decide("interpret", { userId: USER }, NOW)));
    assert.equal(reads.length, 1);
  });

  test("a read made before UTC midnight is not served after it, whatever its age", async () => {
    const { gate, reads } = gateWith(strategyOf([stop()]), () => used(10));
    await gate.decide("interpret", { userId: USER }, new Date("2026-12-15T23:59:59Z"));
    await gate.decide("interpret", { userId: USER }, new Date("2026-12-16T00:00:01Z"));
    assert.equal(reads.length, 2);
  });

  test("bounded: more subjects than the cache holds push the oldest out (and it is read again)", async () => {
    const { gate, reads } = gateWith(strategyOf([stop()]), () => used(10));
    for (let i = 0; i <= USAGE_CACHE_ENTRIES; i += 1) await gate.decide("interpret", { userId: `user_${String(i).padStart(8, "0")}` }, NOW);
    const before = reads.length;
    await gate.decide("interpret", { userId: "user_00000000" }, NOW);
    assert.equal(reads.length, before + 1, "the first subject was evicted");
    await gate.decide("interpret", { userId: `user_${String(USAGE_CACHE_ENTRIES).padStart(8, "0")}` }, NOW);
    assert.equal(reads.length, before + 1, "the newest is still held");
  });
});

describe("F4-7: the companion's turn", () => {
  test("a per-trip limit on `companion` or `all` stops it; a per-person limit never does; another trip is untouched", async () => {
    const companionUsed = used(5000, "companion");
    const trip = gateWith(strategyOf([stop({ service: "companion", subject: "trip" })]), (_s, id) => (id === TRIP ? companionUsed : EMPTY));
    assert.equal((await trip.gate.decideService("companion", { tripId: TRIP }, NOW)).kind, "stop");
    assert.equal((await trip.gate.decideService("companion", { tripId: OTHER_TRIP }, NOW)).kind, "allow");
    const all = gateWith(strategyOf([stop({ service: "all", subject: "trip" })]), () => companionUsed);
    assert.equal((await all.gate.decideService("companion", { tripId: TRIP }, NOW)).kind, "stop");
    const person = gateWith(strategyOf([stop({ service: "all", subject: "user" })]), () => companionUsed);
    assert.equal((await person.gate.decideService("companion", { tripId: TRIP, userId: USER }, NOW)).kind, "allow");
    assert.equal(person.reads.length, 0);
  });

  test("a switch limit never switches the companion: it reaches it only at its stop amount", async () => {
    const strategy = strategyOf([stop({ service: "all", subject: "trip", atLimit: "switch", switchChain: cheap, stopAmount: 9000 })]);
    const between = gateWith(strategy, () => used(5000, "companion"));
    assert.equal((await between.gate.decideService("companion", { tripId: TRIP }, NOW)).kind, "allow");
    assert.equal(between.db.events().length, 0);
    const beyond = gateWith(strategy, () => used(9500, "companion"));
    assert.equal((await beyond.gate.decideService("companion", { tripId: TRIP }, NOW)).kind, "stop");
  });

  test("no trip, or any other service, is allowed", async () => {
    const { gate } = gateWith(strategyOf([stop({ service: "all", subject: "trip" })]), () => used(5000, "companion"));
    assert.equal((await gate.decideService("companion", {}, NOW)).kind, "allow");
    assert.equal((await gate.decideService("relay.interpret", { tripId: TRIP }, NOW)).kind, "allow");
  });
});

describe("the runner: LIMIT_REACHED, the switch, and where a profile's chain sits", () => {
  test("a stopped call builds and calls NO runner, and never reaches a quota chain", async () => {
    const reached: string[] = [];
    let built = 0;
    const gate = limitGate(fakeDb() as never, { ledgerOn: () => true, totals: async () => used(5000) });
    gate.applyStrategy(strategyOf([stop()]));
    const runner = switchableRunner(fakeRunner("env", reached), (task, entry) => { built += 1; return fakeRunner(`${entry.runner}:${entry.model}`, reached); }, undefined, { limits: gate, profileChains: profileChainsOf });
    runner.apply(new Map([["interpret", { runner: "claude", model: "a", fallbacks: [{ runner: "openrouter", model: "b" }] }]]));
    const result = await runner.run(request("interpret", { userId: USER }));
    assert.ok(!result.ok && result.reason === "LIMIT_REACHED" && result.attempts === 0 && result.ms === 0 && result.limit?.eventId.startsWith("lev_"));
    assert.deepEqual(reached, []);
    assert.equal(built, 0, "not even built");
  });

  test("a quota chain advances only on RATE_LIMITED: a LIMIT_REACHED leg is returned, and the next leg is not asked", async () => {
    const reached: string[] = [];
    const limited: StructuredModelRunner = { describe: () => ({ provider: "a", model: "1" }), async run() { reached.push("a"); return { ok: false, reason: "LIMIT_REACHED", attempts: 0, ms: 0 }; } };
    const chain = quotaChainRunner([{ runner: limited }, { runner: fakeRunner("b", reached) }], "interpret");
    const result = await chain.run(request("interpret", {}));
    assert.ok(!result.ok && result.reason === "LIMIT_REACHED");
    assert.deepEqual(reached, ["a"]);
  });

  test("the usage ledger writes no row for a stopped call, and one for a call that was made", async () => {
    const rows: UsageEvent[] = [];
    const ledger: UsageLedger = { record: (event) => { rows.push(event); }, flush: async () => {} };
    const stopped = withUsageLedger(switchableRunner(fakeRunner("env", []), () => undefined, undefined, { limits: { decide: async () => ({ kind: "stop", eventId: "lev_x", period: "day" }) } }), ledger);
    const result = await stopped.run(request("interpret", { userId: USER }));
    assert.ok(!result.ok && result.reason === "LIMIT_REACHED");
    assert.deepEqual(rows, []);
    const open = withUsageLedger(switchableRunner(fakeRunner("env", []), () => undefined), ledger);
    await open.run(request("interpret", { userId: USER }));
    assert.equal(rows.length, 1);
  });

  test("a switch runs the limit's chain, built through the same builder, and says who served it", async () => {
    const reached: string[] = [];
    const gate = limitGate(fakeDb() as never, { ledgerOn: () => true, totals: async () => used(1500) });
    gate.applyStrategy(strategyOf([swap({ stopAmount: 2000 })]));
    const runner = switchableRunner(fakeRunner("env", reached), (task, entry) => fakeRunner(`${entry.runner}:${entry.model}`, reached), undefined, { limits: gate, profileChains: profileChainsOf });
    const result = await runner.run(request("interpret", { userId: USER }));
    assert.ok(result.ok);
    assert.deepEqual(reached, ["openrouter:cheap/one"]);
    assert.deepEqual(result.servedBy, { provider: "openrouter", model: "cheap/one" });
  });

  test("a switch whose chain does not build is served as usual (and the limit says it is not enforced)", async () => {
    const reached: string[] = [];
    const db = fakeDb();
    const gate = limitGate(db as never, { ledgerOn: () => true, totals: async () => used(1500) });
    gate.applyStrategy(strategyOf([swap()]));
    const runner = switchableRunner(fakeRunner("env", reached), () => undefined, undefined, { limits: gate, profileChains: profileChainsOf });
    assert.ok((await runner.run(request("interpret", { userId: USER }))).ok);
    assert.deepEqual(reached, ["env"]);
    assert.deepEqual(db.events().map((e) => e.action), ["unenforced"]);
  });

  test("resolution order: account, trip, profile, global override, environment; effective and describeFor name the source", async () => {
    const reached: string[] = [];
    const strategy = strategyOf([], { chains: { interpret: { runner: "claude", model: "profile-model" } } });
    const runner = switchableRunner(fakeRunner("env", reached), (task, entry) => fakeRunner(`${entry.runner}:${entry.model}`, reached), undefined, { profileChains: profileChainsOf });
    const who = { userId: USER, tripId: TRIP };
    assert.equal(runner.effective("interpret", who).source, "environment", "before any strategy: the environment's");
    runner.applyStrategy(strategy);
    assert.deepEqual(runner.effective("interpret", who), { binding: { runner: "claude", model: "profile-model" }, source: "profile" });
    assert.deepEqual(describeFor(runner, "interpret", who), { provider: "claude", model: "profile-model" });
    // The profile's chain beats the global override…
    runner.apply(new Map([["interpret", { runner: "claude", model: "override-model" }]]));
    assert.equal(runner.effective("interpret", who).binding?.model, "profile-model");
    // …and is beaten by the trip's, which is beaten by the account's.
    runner.applyScoped({ trip: new Map([[TRIP, new Map([["interpret", { runner: "claude", model: "trip-model" }]])]]), user: new Map() });
    assert.deepEqual(runner.effective("interpret", who), { binding: { runner: "claude", model: "trip-model" }, source: "trip" });
    runner.applyScoped({ trip: new Map([[TRIP, new Map([["interpret", { runner: "claude", model: "trip-model" }]])]]), user: new Map([[USER, new Map([["interpret", { runner: "claude", model: "account-model" }]])]]) });
    assert.deepEqual(runner.effective("interpret", who), { binding: { runner: "claude", model: "account-model" }, source: "account" });
    runner.applyScoped(NO_SCOPED_BINDINGS);
    // A call with no attribution is the global one, as ever.
    assert.equal(runner.effective("interpret").source, "override");
    // A profile-served call is stamped with who served it, exactly as a scoped one is.
    runner.applyScoped(NO_SCOPED_BINDINGS);
    runner.apply(new Map());
    const result = await runner.run(request("interpret", who));
    assert.ok(result.ok);
    assert.deepEqual(result.servedBy, { provider: "claude", model: "profile-model" });
    assert.equal(reached.at(-1), "claude:profile-model");
  });

  test("a trip's profile chain is the OWNER's profile: a person's own profile wins when the call has one", async () => {
    const mine: StrategyProfile = { id: "prof_bbbbbbbbbbbbbbbbbbbbbbbb", name: "Mine", isDefault: false, unpricedUsdPerMillion: null, chains: { interpret: { runner: "claude", model: "mine" } }, limits: [] };
    const base = strategyOf([], { chains: { interpret: { runner: "claude", model: "default" } } });
    const strategy: Strategy = { ...base, profiles: new Map([...base.profiles, [mine.id, mine]]), assigned: new Map([[USER, mine.id]]) };
    const runner = switchableRunner(fakeRunner("env", []), (_task, entry) => fakeRunner(entry.model, []), undefined, { profileChains: profileChainsOf });
    runner.applyStrategy(strategy);
    assert.equal(runner.effective("interpret", { userId: USER, tripId: TRIP }).binding?.model, "mine");
    assert.equal(runner.effective("interpret", { tripId: TRIP }).binding?.model, "default", "no person: the trip owner's (here the default)");
    assert.equal(runner.effective("interpret", { userId: OTHER, tripId: TRIP }).binding?.model, "default");
  });
});

describe("the refresh step", () => {
  const strategy = strategyOf([stop()], { chains: { interpret: { runner: "codex", model: "gpt-x" } } });

  test("switched on: loads, verifies every chain, applies to the gate and the runner, and reports with the ledger flag", async () => {
    const gate = limitGate(fakeDb() as never, { ledgerOn: () => true, totals: async () => used(5000) });
    const applied: Strategy[] = [];
    const verified: string[][] = [];
    const reports: unknown[] = [];
    await strategyTick({
      db: fakeDb() as never, enabled: true, ledgerOn: true, gate, apply: (s) => applied.push(s), verify: async (chains) => { verified.push([...chains.keys()]); },
      log: () => {}, load: async () => strategy, report: async (_db, process, state) => { reports.push([process, state]); },
    })();
    assert.deepEqual(applied, [strategy]);
    assert.equal(verified[0]!.length, 1, "the codex chain of the profile is probed before it can serve");
    assert.deepEqual(reports, [["relay", { enabled: true, ledgerOn: true, error: null }]]);
    assert.equal((await gate.decide("interpret", { userId: USER }, NOW)).kind, "stop", "the gate holds it");
  });

  test("a failed load keeps the strategy already in force and records a reason word", async () => {
    const gate = limitGate(fakeDb() as never, { ledgerOn: () => true, totals: async () => used(5000) });
    const reports: { error?: string | null }[] = [];
    const lines: string[] = [];
    const tick = (load: () => Promise<Strategy>) => strategyTick({
      db: fakeDb() as never, enabled: true, ledgerOn: true, gate, log: (l) => lines.push(l), load, report: async (_d, _p, state) => { reports.push(state); },
    })();
    await tick(async () => strategy);
    await tick(async () => { throw new Error("connection refused: secret-host"); });
    assert.equal(reports[1]!.error, "strategy_load_failed");
    assert.equal((await gate.decide("interpret", { userId: USER }, NOW)).kind, "stop", "the last strategy is still in force");
    assert.ok(!lines.join("\n").includes("secret-host"), "the reason is a word, not the message");
  });

  test("a usage read that failed since the last tick is the reason it reports, once", async () => {
    const gate = limitGate(fakeDb() as never, { ledgerOn: () => true, totals: async () => { throw new Error("down"); } });
    const reports: { error?: string | null }[] = [];
    const tick = () => strategyTick({ db: fakeDb() as never, enabled: true, ledgerOn: true, gate, log: () => {}, load: async () => strategy, report: async (_d, _p, s) => { reports.push(s); } })();
    await tick();
    await gate.decide("interpret", { userId: USER }, NOW);
    await tick();
    await tick();
    assert.deepEqual(reports.map((r) => r.error), [null, "usage_read_failed", null]);
  });

  test("a failure to write the state is logged and changes nothing", async () => {
    const lines: string[] = [];
    await strategyTick({ db: fakeDb() as never, enabled: false, ledgerOn: false, log: (l) => lines.push(l), report: async () => { throw Object.assign(new Error("nope"), { code: "ECONNREFUSED" }); } })();
    assert.ok(lines.some((l) => l.includes("relay.limit_state_failed")));
  });

  test("the switch: only 1 enables it; an unrecognised value is off and said", () => {
    assert.deepEqual(strategyProfilesSetting({}), { enabled: false, unrecognized: false });
    assert.deepEqual(strategyProfilesSetting({ STRATEGY_PROFILES_ENABLED: "1" }), { enabled: true, unrecognized: false });
    assert.deepEqual(strategyProfilesSetting({ STRATEGY_PROFILES_ENABLED: "true" }), { enabled: false, unrecognized: true });
    assert.deepEqual(strategyProfilesSetting({ STRATEGY_PROFILES_ENABLED: "0" }), { enabled: false, unrecognized: false });
  });

  test("strategyChains lists profile chains and every limit's switch chain, so none reaches a call unprobed", () => {
    const withSwitch = strategyOf([swap({ switchChain: { runner: "codex", model: "x" } })], { chains: { interpret: { runner: "codex", model: "y" } }, accountLimits: new Map([[USER, [swap({ switchChain: { runner: "codex", model: "z" }, unit: "cost" })]]]) });
    assert.equal(strategyChains(withSwitch).size, 3);
  });
});

describe("the reads that stay silent at a limit (spec section 4): itinerary extraction and the boundary reply", () => {
  const limitedRunner: StructuredModelRunner = {
    describe: () => ({ provider: "claude", model: "m" }),
    async run() { return { ok: false, reason: "LIMIT_REACHED", attempts: 0, ms: 0, limit: { eventId: "lev_x" } }; },
  };

  test("itinerary extraction fails as an extraction that did not happen, and does not go on to the Hermes fallback", async () => {
    const result = await extractItinerary({ destination: "Lisbon", phases: [], travelers: [], documentText: "Day 1 Lisbon" } as never, limitedRunner);
    assert.deepEqual([result.ok, !result.ok && result.reason], [false, "EXTRACTION_FAILED"], "not EXTRACT_NOT_CONFIGURED, which is what the fallback would have started on");
    assert.match(!result.ok ? result.detail ?? "" : "", /LIMIT_REACHED/);
  });

  test("the boundary reply is a failed read the caller falls back from, in silence", async () => {
    const result = await readBoundaryReply(limitedRunner, { sourceText: "yes", language: "en" } as never);
    assert.ok(!result.ok && result.reason === "LIMIT_REACHED");
  });
});

describe("F4-8: the group judge at a limit is silent, and is not a provider failure", () => {
  const JUDGE_INPUT = { chatId: "-1001", text: "what time is check-in?", assistantNames: ["Tripper"], language: "en" as const };
  const yes = { forAssistant: true, confidence: 0.9 };

  function judgeUnderLimit(totalsFor: (id: string) => UsageTotals) {
    const asked: (string | undefined)[] = [];
    const lines: string[] = [];
    const base: StructuredModelRunner = {
      describe: () => ({ provider: "openrouter", model: "judge/model" }),
      async run<T>(req: StructuredModelRequest<T>): Promise<RunnerResult<T>> {
        asked.push(req.attribution?.tripId);
        return { ok: true, value: yes as T, attempts: 1, ms: 1 };
      },
    };
    const gate = limitGate(fakeDb() as never, { ledgerOn: () => true, totals: async (_s, id) => totalsFor(id) });
    gate.applyStrategy(strategyOf([stop({ service: "relay.judge", subject: "trip" })]));
    const runner = switchableRunner(base, () => undefined, undefined, { limits: gate, profileChains: profileChainsOf });
    runner.apply(new Map());
    const judge = createGroupJudge({ runner, rateLimiter: { allow: () => true } as never, log: (l) => lines.push(l) });
    return { judge, asked, lines };
  }

  test("a stopped judgement is a fallback outcome (the message is not addressed), the provider is never asked, and the breaker stays closed for every trip", async () => {
    const { judge, asked, lines } = judgeUnderLimit((id) => (id === TRIP ? used(5000, "relay.judge") : used(1, "relay.judge")));
    // Far more than the breaker's threshold of five, all from the one trip.
    for (let i = 0; i < 12; i += 1) {
      const outcome = await judge.judge({ ...JUDGE_INPUT, tripId: TRIP });
      assert.equal(outcome.kind, "fallback");
      assert.equal(outcome.kind === "fallback" ? outcome.reason : "", "rate_limited");
    }
    assert.deepEqual(asked, [], "no provider was contacted for the stopped trip");
    // Another trip's judgement is untouched: the breaker is process-wide, and a stopped trip must not have opened it.
    const other = await judge.judge({ ...JUDGE_INPUT, tripId: OTHER_TRIP });
    assert.equal(other.kind, "yes");
    assert.deepEqual(asked, [OTHER_TRIP]);
    assert.ok(!lines.some((l) => l.includes("circuit_open")), "no circuit opened and no operator-facing line was written");
  });

  test("JUDGE_TASK is the group_judge task the ledger counts as relay.judge", () => {
    assert.equal(JUDGE_TASK, "group_judge");
  });
});

// ── fakes ────────────────────────────────────────────────────────────────────

function fakeRunner(name: string, reached: string[]): StructuredModelRunner {
  const [provider, model] = name.includes(":") ? (name.split(":", 2) as [string, string]) : ["env", name];
  return {
    describe: () => ({ provider, model }),
    async run<T>(req: StructuredModelRequest<T>): Promise<RunnerResult<T>> {
      reached.push(name);
      return { ok: true, value: req.parse({}) ?? ({} as T), attempts: 1, ms: 1 };
    },
  };
}

function request(task: string, attribution: { userId?: string; tripId?: string }): StructuredModelRequest<unknown> {
  return { task, prompt: "p", parse: (raw) => raw ?? {}, attribution };
}
