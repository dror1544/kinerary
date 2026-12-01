import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { flightChangesSchema, MAX_FLIGHT_CHANGES } from "../src/flight-change-poller.js";
import { FLIGHT_CHANGE_KINDS } from "../src/flight-change-line.js";

// The contract between the trip site's flight-changes route and this poller (spec AC-23). The fixture is the real route's answer,
// written by tests/flight-changes-route.test.js (UPDATE_FLIGHT_CHANGES_FIXTURE=1 regenerates it on purpose). No database.
const fixture = JSON.parse(readFileSync(fileURLToPath(new URL("./fixtures/flight-changes-site-response.json", import.meta.url)), "utf8")) as { route_answer: Record<string, unknown> };

describe("the site route's real answer fits the poller's STRICT schema", () => {
  test("every key and the entry are accepted as they stand", () => {
    const parsed = flightChangesSchema.safeParse(fixture.route_answer);
    assert.equal(parsed.success, true, parsed.success ? "" : JSON.stringify(parsed.error.issues.slice(0, 3)));
  });

  test("a site that adds a change kind this build does not know is refused, never worded", () => {
    const answer = structuredClone(fixture.route_answer) as { changes: Array<Record<string, unknown>> };
    answer.changes[0]!.kind = "seat_number";
    assert.equal(flightChangesSchema.safeParse(answer).success, false);
  });

  test("the kinds the site writes are the kinds the poller knows (the site's CHECK list)", () => {
    assert.deepEqual([...FLIGHT_CHANGE_KINDS].sort(), ["arrival_time", "baggage_claim", "departure_time", "gate_destination", "gate_origin", "status", "terminal_destination", "terminal_origin"]);
    assert.equal(MAX_FLIGHT_CHANGES, 50);
  });
});
