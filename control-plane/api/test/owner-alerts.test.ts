/**
 * Owner dashboard F6, alerts: the pure parts (docs/specs/sprint-10/x-owner-f6-provider-status-alerts.md, sections 4 and 9).
 * Threshold validation, the 20-call floor, the words of a notice, the switch. No database.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { BACKUP_RATE_MIN_CALLS, backupRateBreached, ownerAlertText, parseThresholds, startAlertLoop } from "../src/owner-alerts.js";

describe("F6 alerts: thresholds (rule 9)", () => {
  test("a number or null for each of the three; zero and null both mean off", () => {
    assert.deepEqual(parseThresholds({ tripDailyUsd: 5, accountDailyUsd: 10, backupRatePercent: 20 }), { ok: true, value: { tripDailyUsd: 5, accountDailyUsd: 10, backupRatePercent: 20 } });
    assert.deepEqual(parseThresholds({ tripDailyUsd: 0, accountDailyUsd: null, backupRatePercent: 0 }), { ok: true, value: { tripDailyUsd: null, accountDailyUsd: null, backupRatePercent: null } });
    assert.deepEqual(parseThresholds({ tripDailyUsd: 0.5, accountDailyUsd: 10000, backupRatePercent: 100 }), { ok: true, value: { tripDailyUsd: 0.5, accountDailyUsd: 10000, backupRatePercent: 100 } });
  });
  test("outside the bounds, not a number, a missing key, NaN, Infinity and a non-object are refused", () => {
    const ok = { tripDailyUsd: 5, accountDailyUsd: 10, backupRatePercent: 20 };
    for (const bad of [
      { ...ok, tripDailyUsd: 10000.01 }, { ...ok, accountDailyUsd: -1 }, { ...ok, backupRatePercent: 100.5 }, { ...ok, backupRatePercent: -0.1 },
      { ...ok, tripDailyUsd: "5" }, { ...ok, tripDailyUsd: true }, { ...ok, accountDailyUsd: undefined }, { tripDailyUsd: 5, accountDailyUsd: 10 },
      { ...ok, tripDailyUsd: Number.NaN }, { ...ok, tripDailyUsd: Number.POSITIVE_INFINITY }, {}, [], null, "5", 5,
    ]) assert.deepEqual(parseThresholds(bad), { ok: false }, JSON.stringify(bad));
  });
});

describe("F6 alerts: a backup rate needs volume (F6-6)", () => {
  test("20 calls is enough, 19 is not; the rate must be OVER the threshold; no threshold is never an alert", () => {
    assert.equal(BACKUP_RATE_MIN_CALLS, 20);
    assert.equal(backupRateBreached(2, 2, 20), false, "two calls, both on a backup, is not a problem of 100 percent");
    assert.equal(backupRateBreached(19, 19, 20), false);
    assert.equal(backupRateBreached(5, 20, 20), true, "25 percent of 20 calls is over 20");
    assert.equal(backupRateBreached(4, 20, 20), false, "exactly the threshold is not over it");
    assert.equal(backupRateBreached(20, 20, null), false);
  });
});

describe("F6 alerts: the words of a notice (rule 8)", () => {
  const trip = "trip_abcdefgh12345678";
  const base = { day: "2026-12-26", unknown_cost_calls: 0 };

  test("a trip's cost names the trip by id, the figure, the limit and UTC", () => {
    const text = ownerAlertText({ ...base, kind: "trip_cost", subject: trip, value: 6.2, threshold: 5 })!;
    assert.match(text, new RegExp(`Trip ${trip} cost \\$6\\.20`));
    assert.match(text, /over the \$5\.00 limit/);
    assert.match(text, /UTC day 2026-12-26/);
    assert.doesNotMatch(text, /no known cost/);
  });

  test("AC-F6-4: calls with no known cost are counted, and the figure is said to be a floor", () => {
    const text = ownerAlertText({ ...base, kind: "account_cost", subject: "user_abcdefgh12345678", value: 12, threshold: 10, unknown_cost_calls: 3 })!;
    assert.match(text, /Account user_abcdefgh12345678 cost \$12\.00/);
    assert.match(text, /3 calls have no known cost and are left out, so the real cost is at least \$12\.00\./);
    assert.match(ownerAlertText({ ...base, kind: "trip_cost", subject: trip, value: 6, threshold: 5, unknown_cost_calls: 1 })!, /1 call has no known cost and is left out/);
  });

  test("a backup rate says the share, the calls and the limit; a refused key names the provider and no key", () => {
    assert.match(ownerAlertText({ ...base, kind: "backup_rate", subject: "fleet", value: 31.5, threshold: 20, calls: 52 })!, /31\.5% of 52 calls .*over the 20% limit/);
    const refused = ownerAlertText({ ...base, kind: "credential_refused", subject: "anthropic", value: 1, threshold: null })!;
    assert.match(refused, /Provider anthropic refused its key 1 time \(UTC day/);
  });

  test("nothing but the closed fields is ever printed: a slug, a name, an email, message text, a key-like string are all dropped; a subject that is not an id is refused", () => {
    const hostile = {
      ...base, kind: "trip_cost", subject: trip, value: 6.2, threshold: 5,
      slug: "japan-2027", trip_title: "Dana's honeymoon", organizer: "dana@example.test", message: "where are we staying", credential: "sk-ant-api03-LEAK", provider_body: "LEAKED-BODY",
    };
    const text = ownerAlertText(hostile)!;
    for (const leak of ["japan", "honeymoon", "Dana", "example.test", "staying", "LEAK", "sk-"]) assert.ok(!text.includes(leak), `the notice must not carry ${leak}`);
    assert.equal(ownerAlertText({ ...hostile, subject: "japan-2027 Dana" }), null);
    assert.equal(ownerAlertText({ ...hostile, subject: "trip_abc" }), null, "an id of the wrong shape");
    assert.equal(ownerAlertText({ ...hostile, kind: "credential_refused", subject: "sk-ant-api03-LEAK" }), null);
    assert.equal(ownerAlertText({ ...hostile, kind: "something_else" }), null);
    assert.equal(ownerAlertText({ ...hostile, day: "yesterday" }), null);
    assert.equal(ownerAlertText(null), null);
  });
});

describe("F6 alerts: the evaluation is off unless the switch is exactly 1 (AC-F6-3)", () => {
  const explode = new Proxy({}, { get() { throw new Error("touched"); } }) as never;
  for (const env of [{}, { OWNER_ALERTS_ENABLED: "" }, { OWNER_ALERTS_ENABLED: "0" }, { OWNER_ALERTS_ENABLED: "true" }, { OWNER_ALERTS_ENABLED: "yes" }]) {
    test(`env ${JSON.stringify(env)} starts nothing and touches no database`, () => {
      assert.equal(startAlertLoop({ env, db: explode, now: Date.now }), null);
    });
  }
});
