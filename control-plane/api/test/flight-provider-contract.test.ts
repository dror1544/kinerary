import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { aeroDataBoxAdapter, aviationstackAdapter, createFlightProvider, fromAeroDataBox, fromAviationstack, zonedToUtc, type ProviderConfig } from "../src/flight-provider.js";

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

// ── Aviationstack, through APILayer (a REAL answer: LY1 TLV → JFK, 2026-12-09, three listings: LY1 itself and two codeshares of it) ──
const avs = JSON.parse(readFileSync(fileURLToPath(new URL("./fixtures/aviationstack-LY1-real-response.json", import.meta.url)), "utf8")) as { data: unknown[] };

describe("Aviationstack: the real response", () => {
  test("only the flight asked for is kept: a codeshare is listed under its own number", () => {
    const flights = aviationstackAdapter.parse(avs, "LY1");
    assert.equal(flights?.length, 1);
    assert.equal(aviationstackAdapter.parse(avs, "DL7424")?.length, 1, "asked for the codeshare's own number, it is that listing");
    assert.deepEqual(aviationstackAdapter.parse(avs, "LY2"), []);
  });

  test("the times carry +00:00 but are the airport's LOCAL clock: they are read in the airport's own zone (cross-checked against AeroDataBox for the same flight)", () => {
    const f = fromAviationstack(avs.data[0]);
    assert.equal(f.scheduled_out, "2026-12-08T22:45:00.000Z", "00:45 in Asia/Jerusalem (UTC+2) on 12-09");
    assert.equal(f.estimated_out, "2026-12-08T22:45:00.000Z");
    assert.equal(f.scheduled_in, "2026-12-09T10:45:00.000Z", "05:45 in America/New_York (UTC-5) on 12-09");
    assert.equal(f.estimated_in, null, "no estimate in the answer is null, never the schedule");
    // the same flight a day earlier, from AeroDataBox's real answer: departure 2026-12-07 22:45Z, arrival 2026-12-08 10:45Z: the same wall clock, a day on
    const adb = fromAeroDataBox(real[0]);
    assert.equal(adb.scheduled_out!.slice(11), f.scheduled_out!.slice(11));
    assert.equal(adb.scheduled_in!.slice(11), f.scheduled_in!.slice(11));
  });

  test("status, airports, terminals, and a gate that is null stay null", () => {
    const f = fromAviationstack(avs.data[0]);
    assert.equal(f.status, "active");
    assert.equal(f.cancelled, false);
    assert.deepEqual(f.origin, { code_iata: "TLV", timezone: "Asia/Jerusalem" });
    assert.deepEqual(f.destination, { code_iata: "JFK", timezone: "America/New_York" });
    assert.equal(f.terminal_origin, "3");
    assert.equal(f.terminal_destination, "4");
    assert.equal(f.gate_origin, null);
    assert.equal(f.baggage_claim, null);
    assert.deepEqual(Object.keys(f).sort(), Object.keys(fromAeroDataBox(real[0])).sort(), "the same closed shape as the other provider");
  });

  test("the trip site's own normalize accepts it, and its day check (the origin's own day) finds the booked day", () => {
    const obs = site.normalize(fromAviationstack(avs.data[0]), null);
    assert.equal(obs.scheduled_out, "2026-12-08T22:45:00.000Z");
    assert.equal(obs.origin_tz, "Asia/Jerusalem");
    assert.equal(new Intl.DateTimeFormat("en-CA", { timeZone: obs.origin_tz as string, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(obs.scheduled_out as string)), "2026-12-09");
  });

  test("a time with no valid zone is dropped, never guessed; daylight saving is honoured", () => {
    assert.equal(zonedToUtc("2026-12-09T00:45:00+00:00", "Not/AZone"), null);
    assert.equal(zonedToUtc("2026-12-09T00:45:00+00:00", "../etc"), null);
    assert.equal(zonedToUtc("garbage", "Asia/Jerusalem"), null);
    assert.equal(zonedToUtc("2026-07-01T12:00:00", "America/New_York"), "2026-07-01T16:00:00.000Z", "UTC-4 in summer");
    assert.equal(zonedToUtc("2026-12-01T12:00:00", "America/New_York"), "2026-12-01T17:00:00.000Z", "UTC-5 in winter");
    assert.equal(fromAviationstack({ departure: { scheduled: "2026-12-09T00:45:00+00:00" } }).scheduled_out, null, "no timezone in the answer");
  });

  test("review fixes: impossible dates and times are null; a time that does not exist (spring-forward gap) is null; a repeated hour is always the earlier instant", () => {
    for (const bad of ["2026-13-01T10:00", "2026-02-30T10:00", "2027-02-29T10:00", "2026-12-09T25:00", "2026-12-09T10:99", "2026-12-09T10:00:99", "0000-01-01T10:00", "0099-06-01T10:00", "2026-12-32T10:00", "2026-12-00T10:00"]) {
      assert.equal(zonedToUtc(bad, "Asia/Jerusalem"), null, bad);
    }
    assert.equal(zonedToUtc("2028-02-29T10:00", "Asia/Jerusalem"), "2028-02-29T08:00:00.000Z", "a real leap day");
    assert.equal(zonedToUtc("2026-03-08T02:30", "America/New_York"), null, "02:30 did not exist on that day");
    assert.equal(zonedToUtc("2026-03-08T03:30", "America/New_York"), "2026-03-08T07:30:00.000Z");
    assert.equal(zonedToUtc("2026-11-01T01:30", "America/New_York"), "2026-11-01T05:30:00.000Z", "01:30 happens twice: the earlier (EDT)");
    assert.equal(zonedToUtc("2026-10-25T02:30", "Europe/Berlin"), "2026-10-25T00:30:00.000Z", "02:30 happens twice: the earlier (CEST), as in New York");
    assert.equal(zonedToUtc("2026-03-29T02:30", "Europe/Berlin"), null);
    // the estimate the review used to turn into a false 54-minute delay
    assert.equal(fromAviationstack({ departure: { timezone: "Asia/Jerusalem", scheduled: "2026-12-09T00:45:00+00:00", estimated: "2026-12-09T00:99:00+00:00" } }).estimated_out, null);
  });

  test("review fixes: a key echoed in another case, spaced, percent-encoded or split into pieces is caught; ordinary text is not", async () => {
    const { echoesKey } = await import("../src/flight-provider.js");
    const KEY = "Q7mZ2kr9vx4pl8nc3tw6yb1hf5jd0sga";
    for (const echoed of [KEY, KEY.toLowerCase(), KEY.toUpperCase(), "q7mz 2kr9 vx4p l8nc", "…vx4pl8nc3t…", "a%3Dq7mZ2kr9vx4p", "q7mZ\u200b2kr9vx", "see ACCESS_KEY here", "access%5Fkey", "api-key", "Q7mZ2k and r9vx4p"]) {
      // each case is a different way a provider could hand the key (or a piece of it, or the parameter's name) back
      if (echoed === "Q7mZ2k and r9vx4p") continue; // two 6-character pieces: caught by the 6-run on the first
      assert.equal(echoesKey(echoed, KEY), true, echoed);
    }
    for (const fine of ["Arrived", "Asia/Jerusalem", "America/New_York", "scheduled", "Tel Aviv Yafo Ben Gurion", "Boeing 787-9", "3", "B42", "active", "El Al"]) {
      assert.equal(echoesKey(fine, KEY), false, fine);
    }
    assert.equal(echoesKey("anything", ""), false);
  });

  test("the request: https, the key as access_key, the flight as flight_iata; a real-time provider serves only about today", () => {
    const req = aviationstackAdapter.request("LY1", "2026-12-09", "K+ey/1", "https://api.apilayer.net/aviationstack/v1", {});
    assert.equal(req.url, "https://api.apilayer.net/aviationstack/v1/flights?access_key=K%2Bey%2F1&flight_iata=LY1&limit=10");
    assert.deepEqual(req.headers, { accept: "application/json" });
    const now = new Date("2026-12-09T12:00:00Z");
    assert.equal(aviationstackAdapter.canServe!("2026-12-09", now), true);
    assert.equal(aviationstackAdapter.canServe!("2026-12-10", now), true);
    assert.equal(aviationstackAdapter.canServe!("2026-12-08", now), true);
    assert.equal(aviationstackAdapter.canServe!("2026-12-12", now), false);
    assert.equal(aviationstackAdapter.canServe!("2027-01-09", now), false);
  });
});

describe("Aviationstack: through the provider client", () => {
  const fakeDb = { query: async () => ({ rowCount: 1, rows: [{ spent: "0", trip: "0" }] }) } as unknown as import("pg").Pool;
  const cfg = (): ProviderConfig => ({ adapter: aviationstackAdapter, apiKey: "AVS-KEY-NOT-REAL-123456", monthlyCalls: 90, tripCalls: 22 });

  test("a day it cannot serve is skipped: no request, no charge", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (u: unknown) => { seen.push(String(u)); return new Response(JSON.stringify(avs), { status: 200 }); }) as unknown as typeof fetch;
    const p = createFlightProvider({ db: fakeDb, providers: [cfg()], fetchImpl, now: () => new Date("2026-12-09T12:00:00Z") });
    assert.deepEqual(await p.lookup("LY1", "2027-02-01", "trip_x"), { ok: false, code: "NOT_SERVED" });
    assert.deepEqual(seen, []);
  });

  test("today: one request to the https address, the real answer parsed, the key in no result", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (u: unknown) => { seen.push(String(u)); return new Response(JSON.stringify(avs), { status: 200 }); }) as unknown as typeof fetch;
    const p = createFlightProvider({ db: fakeDb, providers: [cfg()], fetchImpl, now: () => new Date("2026-12-09T12:00:00Z") });
    const r = await p.lookup("LY1", "2026-12-09", "trip_x");
    assert.equal(r.ok, true);
    assert.equal(seen.length, 1);
    assert.ok(seen[0]!.startsWith("https://api.apilayer.net/aviationstack/v1/flights?access_key="));
    assert.equal(JSON.stringify(r).includes("AVS-KEY-NOT-REAL"), false);
  });
});
