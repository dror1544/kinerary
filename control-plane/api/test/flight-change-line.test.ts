import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { renderFlightChangeLine, type FlightLineChange, type FlightLineFlight } from "../src/flight-change-line.js";

// docs/specs/sprint-9/x-flight-status-watch.md, AC-22: the flight line's words, English and Hebrew, from structured input only.
const FLIGHT: FlightLineFlight = { name: "LY 8801 TLV → ATH", date_from: "2026-12-02", origin_tz: "Asia/Jerusalem", destination_tz: "Europe/Athens" };
const gate: FlightLineChange = { kind: "gate_origin", previous: "B12", current: "B42" };

describe("the flight line", () => {
  test("one change is one line: heading, the day and the change; the day is the day, never ISO", () => {
    assert.equal(renderFlightChangeLine(FLIGHT, [gate], "en"), "Flight update: LY 8801 TLV → ATH — Wednesday, Dec 2 — Departure gate B42 (was B12)");
  });

  test("several changes are a heading and a list", () => {
    const text = renderFlightChangeLine(FLIGHT, [gate, { kind: "terminal_origin", previous: null, current: "3" }], "en")!;
    assert.equal(text, "Flight update: LY 8801 TLV → ATH — Wednesday, Dec 2\n• Departure gate B42 (was B12)\n• Departure terminal 3");
  });

  test("times are the airport's own clock: departure in the origin's zone, arrival in the destination's", () => {
    const text = renderFlightChangeLine(FLIGHT, [
      { kind: "departure_time", previous: "2026-12-02T04:00:00.000Z", current: "2026-12-02T04:40:00.000Z" },
      { kind: "arrival_time", previous: "2026-12-02T07:30:00.000Z", current: "2026-12-02T08:10:00.000Z" },
    ], "en")!;
    assert.match(text, /Departure now 06:40 \(was 06:00\)/); // Tel Aviv is UTC+2 in December
    assert.match(text, /Arrival now 10:10 \(was 09:30\)/); // Athens is UTC+2 too, so the same offset; the point is the zone is applied
  });

  test("a time on another day than the flight's says its day", () => {
    const text = renderFlightChangeLine(FLIGHT, [{ kind: "departure_time", previous: "2026-12-02T21:00:00.000Z", current: "2026-12-02T22:30:00.000Z" }], "en")!;
    assert.match(text, /Departure now Thursday, Dec 3, 00:30 \(was Thursday, Dec 3, 23:00\)|Departure now Thursday, Dec 3, 00:30 \(was 23:00\)/);
  });

  test("cancelled and diverted", () => {
    assert.match(renderFlightChangeLine(FLIGHT, [{ kind: "status", previous: "scheduled", current: "cancelled" }], "en")!, /— Cancelled$/);
    assert.match(renderFlightChangeLine(FLIGHT, [{ kind: "status", previous: "scheduled", current: "diverted" }], "en")!, /— Diverted$/);
    assert.equal(renderFlightChangeLine(FLIGHT, [{ kind: "status", previous: "cancelled", current: "scheduled" }], "en"), null, "back to scheduled is not worded");
  });

  test("Hebrew", () => {
    const text = renderFlightChangeLine(FLIGHT, [gate], "he")!;
    assert.equal(text, "עדכון טיסה: LY 8801 TLV → ATH — יום רביעי, 2 בדצמבר — שער עלייה B42 (במקום B12)");
    assert.match(renderFlightChangeLine(FLIGHT, [{ kind: "departure_time", previous: "2026-12-02T04:00:00.000Z", current: "2026-12-02T04:40:00.000Z" }], "he")!, /המראה עכשיו ב-06:40 \(במקום 06:00\)/);
  });

  test("everything that arrives is data: a gate that is not a short plain value, and a time that is not an instant, are left out", () => {
    assert.equal(renderFlightChangeLine(FLIGHT, [{ kind: "gate_origin", previous: null, current: "<b>B1</b>" }], "en"), null);
    assert.equal(renderFlightChangeLine(FLIGHT, [{ kind: "departure_time", previous: null, current: "tomorrow-ish" }], "en"), null);
    const text = renderFlightChangeLine(FLIGHT, [gate, { kind: "baggage_claim", previous: null, current: "5\nhttps://evil.example" }], "en")!;
    assert.equal(text.includes("evil"), false);
    assert.match(text, /Departure gate B42/);
  });

  test("the flight's name is cleaned like a plan title, and a nameless or dateless flight says nothing", () => {
    const text = renderFlightChangeLine({ ...FLIGHT, name: "LY‮ 8801\n\nTLV → ATH" }, [gate], "en")!;
    assert.match(text, /^Flight update: LY 8801 TLV → ATH — /);
    assert.equal(text.includes("‮"), false);
    assert.equal(renderFlightChangeLine({ ...FLIGHT, name: "" }, [gate], "en"), null);
    assert.equal(renderFlightChangeLine({ ...FLIGHT, date_from: "soon" }, [gate], "en"), null);
    assert.equal(renderFlightChangeLine(FLIGHT, [], "en"), null);
  });

  test("the input has no field for a confirmation, a passenger or a note", () => {
    const text = renderFlightChangeLine({ ...FLIGHT, confirmation: "ABC123", passengers: "Alice" } as unknown as FlightLineFlight, [gate], "en")!;
    assert.equal(/ABC123|Alice/.test(text), false);
  });
});
