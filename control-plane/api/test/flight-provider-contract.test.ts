import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { aeroDataBoxAdapter, fromAeroDataBox } from "../src/flight-provider.js";

// A REAL AeroDataBox answer (LY1 TLV → JFK, 2026-12-08, through RapidAPI, saved with the key redacted: a public schedule and nothing else), so the
// mapper is held to what the provider actually sends and not to a hand-written guess. Times are "YYYY-MM-DD HH:mmZ"; an arrived flight has a terminal but no gate.
const real = JSON.parse(readFileSync(fileURLToPath(new URL("./fixtures/aerodatabox-LY1-real-response.json", import.meta.url)), "utf8")) as unknown[];
const require = createRequire(import.meta.url);
const site = require("../../../server/flight-watch.js") as { normalize: (f: unknown, previous: unknown) => Record<string, unknown> };

describe("AeroDataBox: the real response", () => {
  test("the adapter reads the answer as a flight list", () => {
    const flights = aeroDataBoxAdapter.parse(real);
    assert.ok(flights && flights.length === 1);
  });

  test("it maps to the closed feed instance, times as ISO instants, the airports and zones as the provider names them", () => {
    const f = fromAeroDataBox(real[0]);
    assert.equal(f.status, "Arrived");
    assert.equal(f.cancelled, false);
    assert.equal(f.diverted, false);
    assert.equal(f.scheduled_out, "2026-12-07T22:45:00.000Z");
    assert.equal(f.estimated_out, "2026-12-07T23:14:00.000Z", "the revised time is the estimate");
    assert.equal(f.scheduled_in, "2026-12-08T10:45:00.000Z");
    assert.equal(f.estimated_in, "2026-12-08T10:40:00.000Z");
    assert.deepEqual(f.origin, { code_iata: "TLV", timezone: "Asia/Jerusalem" });
    assert.deepEqual(f.destination, { code_iata: "JFK", timezone: "America/New_York" });
    assert.equal(f.terminal_origin, "3");
    assert.equal(f.terminal_destination, "4");
    assert.equal(f.gate_origin, null, "the real answer has no gate for this flight: null, never a guess");
    assert.equal(f.baggage_claim, null);
  });

  test("the trip site's own normalize accepts exactly what the mapper sends", () => {
    const obs = site.normalize(fromAeroDataBox(real[0]), null);
    assert.equal(obs.scheduled_out, "2026-12-07T22:45:00.000Z");
    assert.equal(obs.estimated_in, "2026-12-08T10:40:00.000Z");
    assert.equal(obs.origin_code, "TLV");
    assert.equal(obs.origin_tz, "Asia/Jerusalem");
    assert.equal(obs.terminal_origin, "3");
    assert.equal(obs.cancelled, false);
    assert.equal(obs.status, "Arrived");
  });

  test("nothing of the provider's other fields (aircraft, call sign, distances) is passed on", () => {
    assert.equal(JSON.stringify(fromAeroDataBox(real[0])).includes("4X-EDO"), false);
    assert.deepEqual(Object.keys(fromAeroDataBox(real[0])).sort(), ["baggage_claim", "cancelled", "destination", "diverted", "estimated_in", "estimated_out", "gate_destination", "gate_origin", "origin", "scheduled_in", "scheduled_out", "status", "terminal_destination", "terminal_origin"]);
  });
});
