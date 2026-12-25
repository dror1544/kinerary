/**
 * Owner dashboard F5 (docs/specs/sprint-10/x-owner-f5-helpfulness.md, section 3 and 5.1): the pure half of the helpfulness scorecard, with no
 * database. A total over several days is the sum of the days' counts with the latencies pooled, then derived; it is never an average of
 * daily rates (the first test is built so the two disagree). The range and zone checks that run before any query are here too.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { emptyDayRollup } from "../src/analytics/rates.js";
import type { DayRollup } from "../src/analytics/store.js";
import {
  backupModelOf, buildScorecard, HELPFULNESS_CAVEATS, HELPFULNESS_NOT_MEASURABLE, HELPFULNESS_MAX_DAYS, parseHelpfulnessQuery, sumRollups,
  type LedgerRow,
} from "../src/owner-helpfulness.js";

const TRIP = "trip_pure00000001";
const day = (local: string, over: Partial<DayRollup> = {}): DayRollup => ({ ...emptyDayRollup(TRIP, local), ...over });
const turns = (replied: number, unanswered: number, lost = 0) => ({ reply_delivered_substantive_outcome_unknown: replied, unanswered, lost });

describe("sumRollups: counts summed, latencies pooled, rates derived once from the sums", () => {
  const day1 = day("2027-01-10", {
    requests_forwarded: 1, turns: turns(1, 0), reply_latency_ms: [100],
    group: { addressed: 1, not_addressed: 0 },
    replies: { delivered: 1, failed: 0, suppressed: 0, unattributed_delivered: 0, silent_on_addressed: 0 },
  });
  const day2 = day("2027-01-11", {
    requests_forwarded: 3, requests_to_relay: 2, turns: turns(1, 2, 1), reply_latency_ms: [900],
    group: { addressed: 1, not_addressed: 7 },
    replies: { delivered: 1, failed: 2, suppressed: 1, unattributed_delivered: 0, silent_on_addressed: 1 },
    assistant_tool_outcomes: { grounded_answer: 4, failed_tool: 1, missing_data: 3, missing_data_by_tool: { get_budget: 2, get_bookings: 1 } },
    documents: { held: 0, joined: 0, forwarded: 0, forwarded_reply_delivered_substantive_outcome_unknown: 0, forwarded_unanswered: 0, relay_read: { correction_proposed: 2, failed_tool: 1 } },
    judge: { yes: 1, no: 4, below_threshold: 0, fallback: 5, fallback_by_reason: { timeout: 5 }, missed: 2, over_eager: 0, latency_ms: [10, 30], by_model: { m: 10 } },
    proactive: { raised: 1, lowered: 3, groups_by_level: { "2": 4 } },
  });

  test("the total's rate is pooled (2 of 4), not the mean of the days' rates (1 and 1/3)", () => {
    const card = buildScorecard(sumRollups(TRIP, [day1, day2]), []);
    assert.deepEqual(card.replyDelivered, { value: 0.5, numerator: 2, denominator: 4 });
    assert.deepEqual(card.noReply, { value: 0.5, numerator: 2, denominator: 4 });
    assert.deepEqual(card.lostRate, { value: 1 / 7, numerator: 1, denominator: 7 });
    assert.equal(card.asked, 7);
    assert.equal(card.forwarded, 4);
    assert.equal(card.toRelay, 2);
    assert.equal(card.lost, 1);
  });

  test("the two reply times come from the pooled latencies, over the number of replied turns", () => {
    const card = buildScorecard(sumRollups(TRIP, [day1, day2]), []);
    assert.deepEqual(card.replyP50Ms, { value: 100, numerator: 100, denominator: 2 });
    assert.deepEqual(card.replyP95Ms, { value: 900, numerator: 900, denominator: 2 });
  });

  test("every other count is the sum of the days", () => {
    const card = buildScorecard(sumRollups(TRIP, [day1, day2]), []);
    assert.equal(card.repliesDelivered, 2);
    assert.equal(card.repliesRefused, 2);
    assert.equal(card.silentWhenNamed, 1);
    assert.deepEqual(card.groupAddressed, { value: 2 / 9, numerator: 2, denominator: 9 });
    assert.deepEqual(card.toolGrounded, { value: 0.5, numerator: 4, denominator: 8 });
    assert.deepEqual(card.toolMissing, { value: 3 / 8, numerator: 3, denominator: 8 });
    assert.equal(card.toolFailed, 1);
    assert.equal(card.toolOutcomes, 8);
    assert.deepEqual(card.missingByTool, [{ tool: "get_budget", count: 2 }, { tool: "get_bookings", count: 1 }]);
    assert.deepEqual(card.judgeNoAnswer, { value: 0.5, numerator: 5, denominator: 10 });
    assert.deepEqual(card.askedAgain, { value: 0.5, numerator: 2, denominator: 4 });
    assert.equal(card.correctionsProposed, 2);
    assert.equal(card.documentReads, 3);
    assert.equal(card.proactiveLowered, 3);
    assert.equal(card.proactiveRaised, 1);
  });

  test("the inputs are not changed, and the one snapshot value in the rollup is not carried", () => {
    const before = JSON.stringify([day1, day2]);
    const total = sumRollups(TRIP, [day1, day2]);
    assert.equal(JSON.stringify([day1, day2]), before);
    assert.deepEqual(total.proactive.groups_by_level, {});
    total.reply_latency_ms.push(1);
    assert.equal(JSON.stringify([day1, day2]), before);
  });

  test("no days is an all-zero total whose every rate is 'no data', never 0", () => {
    const card = buildScorecard(sumRollups(TRIP, []), []);
    for (const rate of [card.replyDelivered, card.noReply, card.lostRate, card.replyP50Ms, card.replyP95Ms, card.groupAddressed, card.toolGrounded,
      card.toolMissing, card.judgeNoAnswer, card.askedAgain, card.backupModel.overall]) {
      assert.equal(rate.value, null);
      assert.equal(rate.denominator, 0);
    }
    assert.equal(card.asked, 0);
    assert.deepEqual(card.missingByTool, []);
    assert.equal(card.backupModel.recorded, false);
  });

  test("the top missing tools: most first, ties by name, at most five", () => {
    const many = day("2027-01-12", {
      assistant_tool_outcomes: {
        grounded_answer: 0, failed_tool: 0, missing_data: 21,
        missing_data_by_tool: { t_g: 1, t_f: 2, t_e: 3, t_d: 4, t_c: 5, t_b: 5, t_a: 1 },
      },
    });
    const card = buildScorecard(sumRollups(TRIP, [many, many]), []);
    assert.deepEqual(card.missingByTool.map((m) => `${m.tool}:${m.count}`), ["t_b:10", "t_c:10", "t_d:8", "t_e:6", "t_f:4"]);
  });
});

describe("the backup-model line comes from the ledger rows alone", () => {
  const rows: LedgerRow[] = [
    { tripId: TRIP, day: "2027-01-10", service: "relay.interpret", calls: 8, fallbackCalls: 2 },
    { tripId: TRIP, day: "2027-01-10", service: "relay.extract", calls: 2, fallbackCalls: 0 },
    { tripId: TRIP, day: "2027-01-11", service: "relay.interpret", calls: 10, fallbackCalls: 0 },
  ];
  test("calls with used_fallback over calls, overall and per service (by name)", () => {
    const line = backupModelOf(rows);
    assert.equal(line.recorded, true);
    assert.deepEqual(line.overall, { value: 0.1, numerator: 2, denominator: 20 });
    assert.deepEqual(line.byService, [
      { service: "relay.extract", rate: { value: 0, numerator: 0, denominator: 2 } },
      { service: "relay.interpret", rate: { value: 2 / 18, numerator: 2, denominator: 18 } },
    ]);
  });
  test("no ledger row: not recorded, no value, no services", () => {
    assert.deepEqual(backupModelOf([]), { recorded: false, overall: { value: null, numerator: 0, denominator: 0 }, byService: [] });
  });
  test("a scorecard takes its backup line from the rows it is given, whatever the events say", () => {
    const card = buildScorecard(day("2027-01-10"), rows.slice(0, 2));
    assert.equal(card.asked, 0);
    assert.equal(card.backupModel.recorded, true);
    assert.equal(card.backupModel.overall.numerator, 2);
  });
});

describe("what the page says it cannot measure, and the caveats", () => {
  test("the two the rates already name, and the three that need message content, each with a one-sentence reason", () => {
    const keys = HELPFULNESS_NOT_MEASURABLE.map((n) => n.key);
    assert.deepEqual(keys, ["traveller_self_service_rate", "post_write_trust_rate", "person_corrected_assistant", "repeat_question", "reply_solved_it"]);
    for (const { reason } of HELPFULNESS_NOT_MEASURABLE) {
      assert.ok(reason.length > 20);
      assert.equal(reason.split(/[.!?](\s|$)/).filter((p) => p.trim().length > 1).length, 1, reason);
    }
  });
  test("the relay-restart caveat is carried, with the per-day, not per-channel, sentence", () => {
    assert.match(HELPFULNESS_CAVEATS[0]!, /^On a day the relay was restarted, .*\.$/);
    assert.equal(HELPFULNESS_CAVEATS.length, 2);
    assert.match(HELPFULNESS_CAVEATS[1]!, /per day/);
    assert.match(HELPFULNESS_CAVEATS[1]!, /channel/);
  });
});

describe("parseHelpfulnessQuery: zone first, then the days; nothing is computed on a refusal", () => {
  const NOW = Date.UTC(2027, 0, 15, 23, 30); // 2027-01-15T23:30Z: already the 16th in Asia/Jerusalem
  const ok = (raw: Record<string, unknown>) => {
    const parsed = parseHelpfulnessQuery(raw, NOW);
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    return parsed as Extract<typeof parsed, { ok: true }>;
  };
  const refused = (raw: Record<string, unknown>) => {
    const parsed = parseHelpfulnessQuery(raw, NOW);
    assert.equal(parsed.ok, false, JSON.stringify(raw));
    return (parsed as Extract<typeof parsed, { ok: false }>).error;
  };

  test("the default is UTC and the last seven local days ending today", () => {
    assert.deepEqual(ok({}), { ok: true, timeZone: "UTC", from: "2027-01-09", until: "2027-01-15" });
  });
  test("'today' is today in the named zone, from the injected clock", () => {
    assert.deepEqual(ok({ tz: "Asia/Jerusalem" }), { ok: true, timeZone: "Asia/Jerusalem", from: "2027-01-10", until: "2027-01-16" });
  });
  test("a from alone runs to today; an until alone starts six days earlier", () => {
    assert.equal(ok({ from: "2027-01-13" }).until, "2027-01-15");
    assert.equal(ok({ until: "2027-03-01" }).from, "2027-02-23");
  });
  test("a range of exactly 31 days is allowed, 32 is range_too_long", () => {
    assert.equal(HELPFULNESS_MAX_DAYS, 31);
    ok({ from: "2027-01-01", until: "2027-01-31" });
    assert.equal(refused({ from: "2027-01-01", until: "2027-02-01" }), "range_too_long");
    assert.equal(refused({ from: "2020-01-01", until: "2027-01-01" }), "range_too_long");
  });
  test("a malformed or unreal date, a reversed range and a non-string are bad_range", () => {
    for (const raw of [
      { from: "2027-1-1" }, { from: "20270101" }, { from: "2027-02-30" }, { from: "2027-13-01" }, { until: "tomorrow" }, { from: "2027-01-01T00:00:00Z" },
      { from: "2027-01-10", until: "2027-01-09" }, { from: ["2027-01-01", "2027-01-02"] }, { until: "" }, { from: " 2027-01-01" },
    ]) assert.equal(refused(raw), "bad_range", JSON.stringify(raw));
  });
  test("a zone that is not an IANA name is bad_time_zone, however it is dressed", () => {
    for (const tz of [
      "", "Nowhere/Land", "Asia/Jerusalem'; DROP TABLE x; --", "+02:00", "UTC+2", "../etc/passwd", "Asia//Jerusalem", "a".repeat(70), "Asia/Jerusalem\u0000",
      "Asia Jerusalem", ["UTC", "UTC"], 5, "Europe/Zurich/Extra/Deep/Down",
    ]) assert.equal(refused({ tz }), "bad_time_zone", JSON.stringify(tz));
  });
  test("real names pass, in any case Postgres also accepts", () => {
    for (const tz of ["UTC", "Asia/Jerusalem", "America/Argentina/Buenos_Aires", "Etc/GMT+3", "America/Port-au-Prince", "Europe/London"]) ok({ tz });
  });
  test("a bad zone is reported before a bad range", () => {
    assert.equal(refused({ tz: "Nowhere/Land", from: "nope" }), "bad_time_zone");
  });
});
