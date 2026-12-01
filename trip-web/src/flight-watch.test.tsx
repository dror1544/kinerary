/**
 * The flight status watch on the site (docs/specs/sprint-9/x-flight-status-watch.md: AC-24 to AC-27): the Flights tab says the gate,
 * the terminal and the times and what changed; the Trip anchors mark a flight that changed; the organizer's board has the two
 * switches; an event moves the flights query. The whole App against the video-release fetch stand-in.
 */
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeChange, flightFacts, airportTime } from "./flight-changes";
import { config, dayItems, renderTrip, stubTripFetch, todayContext, useJsdomBasics } from "./test/video-fixtures";

beforeEach(() => { useJsdomBasics(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); window.location.hash = ""; });

const OBSERVATION = {
  status: "Scheduled", gate_origin: "B42", terminal_origin: "3", baggage_claim: null,
  scheduled_out: "2026-12-02T04:00:00.000Z", estimated_out: "2026-12-02T04:40:00.000Z", scheduled_in: "2026-12-02T07:30:00.000Z", estimated_in: "2026-12-02T08:10:00.000Z",
  origin_code: "TLV", destination_code: "ATH", origin_tz: "Asia/Jerusalem", destination_tz: "Europe/Athens",
};
const CHANGES = [
  { id: 2, kind: "departure_time", previous: "2026-12-02T04:00:00.000Z", current: "2026-12-02T04:40:00.000Z", observed_at: "2026-12-02T03:00:00.000Z" },
  { id: 1, kind: "gate_origin", previous: "B12", current: "B42", observed_at: "2026-12-02T02:00:00.000Z" },
];
const entry = (over: Record<string, unknown> = {}) => ({
  facts: { id: 7, name: "LY 8801 TLV → ATH", identifier: "LY8801" }, source: "flightaware", stale: false, status: OBSERVATION, changes: CHANGES, ...over,
});
const BOOKINGS = [
  { id: 7, phase: "colmar", type: "flight", name: "LY 8801 TLV → ATH", date_from: "2026-12-02" },
  { id: 8, phase: "colmar", type: "flight", name: "LY 8802 ATH → TLV", date_from: "2026-12-06" },
  { id: 9, phase: "colmar", type: "hotel", name: "Hôtel Le Colombier", date_from: "2026-12-02", date_to: "2026-12-06" },
];

function serve({ flights, bookings = BOOKINGS, features, user, settings }: { flights?: unknown[]; bookings?: unknown[]; features?: Record<string, boolean>; user?: Record<string, unknown>; settings?: Record<string, unknown> } = {}) {
  const items = dayItems();
  return stubTripFetch(() => ({ config: config(features), today: todayContext(items), items, flights, bookings, user, settings }));
}

describe("the words (flight-changes.ts)", () => {
  it("a time is the airport's own clock", () => {
    expect(airportTime("2026-12-02T04:40:00.000Z", "Asia/Jerusalem")).toBe("06:40");
    expect(airportTime("not a time", "Asia/Jerusalem")).toBeNull();
    expect(airportTime("2026-12-02T04:40:00.000Z", "Not/AZone")).toBeNull();
  });
  it("each kind of change in English and Hebrew", () => {
    const gate = { id: 1, kind: "gate_origin", previous: "B12", current: "B42", observed_at: "x" } as const;
    expect(describeChange(gate, null, "en")).toBe("Departure gate B42 (was B12)");
    expect(describeChange(gate, null, "he")).toBe("שער עלייה B42 (במקום B12)");
    expect(describeChange(CHANGES[0] as never, OBSERVATION, "en")).toBe("Departure now 06:40 (was 06:00)");
    expect(describeChange({ id: 3, kind: "status", previous: "scheduled", current: "cancelled", observed_at: "x" }, null, "en")).toBe("Cancelled");
    expect(describeChange({ id: 3, kind: "terminal_origin", previous: null, current: "3", observed_at: "x" }, null, "en")).toBe("Departure terminal 3");
  });
  it("the facts under a flight: gate, terminal, baggage, departure; nothing for an unknown observation", () => {
    expect(flightFacts(OBSERVATION, "en")).toEqual(["Gate B42", "Terminal 3", "Departs 06:40"]);
    expect(flightFacts(null, "en")).toEqual([]);
    expect(flightFacts("Delayed", "en")).toEqual([]);
  });
});

describe("AC-24: the Flights tab", () => {
  it("a recorded change puts the dot on the tab; the row shows the gate and terminal and each change; tapping it still opens the booking", async () => {
    serve({ flights: [entry()] });
    renderTrip();
    const tab = await screen.findByRole("tab", { name: "Flights — changed" });
    fireEvent.click(tab);
    const row = await screen.findByRole("button", { name: /LY 8801 TLV → ATH — changed — open the booking/ });
    expect(row).toHaveTextContent("Gate B42 · Terminal 3 · Departs 06:40");
    expect(row).toHaveTextContent("Departure gate B42 (was B12)");
    expect(row).toHaveTextContent("Departure now 06:40 (was 06:00)");
    expect(row.closest("li")).toHaveClass("flight-changed");
    fireEvent.click(row);
    expect(window.location.hash).toMatch(/^#(bookings|\/bookings\/7)/);
  });

  it("a fresh observation with no change says On schedule, and shows the gate without any 'was'", async () => {
    serve({ flights: [entry({ changes: [], status: { ...OBSERVATION, estimated_out: OBSERVATION.scheduled_out, estimated_in: OBSERVATION.scheduled_in } })] });
    renderTrip();
    const tab = await screen.findByRole("tab", { name: "Flights" });
    fireEvent.click(tab);
    const row = await screen.findByRole("button", { name: /LY 8801 TLV → ATH — open the booking/ });
    expect(row).toHaveTextContent("On schedule");
    expect(row).toHaveTextContent("Gate B42");
    expect(row).not.toHaveTextContent("was");
  });

  it("a site where the watch is off serves no changes key: the tab behaves as before", async () => {
    const { changes: _unused, ...plain } = entry({ status: { ...OBSERVATION, estimated_out: OBSERVATION.scheduled_out, estimated_in: OBSERVATION.scheduled_in } });
    void _unused;
    serve({ flights: [plain] });
    renderTrip();
    const tab = await screen.findByRole("tab", { name: "Flights" });
    expect(tab.querySelector(".tab-dot")).toBeNull();
  });

  it("Hebrew", async () => {
    localStorage.setItem("tripLang", "he");
    serve({ flights: [entry()] });
    renderTrip();
    fireEvent.click(await screen.findByRole("tab", { name: "טיסות — שינוי" }));
    const row = await screen.findByRole("button", { name: /LY 8801 TLV → ATH — השתנתה/ });
    expect(row).toHaveTextContent("שער עלייה B42 (במקום B12)");
  });
});

describe("AC-25: the Trip anchors", () => {
  async function card() {
    const region = await screen.findByRole("region", { name: "Trip anchors" });
    await waitFor(() => expect(region.querySelector(".anchor-list")).not.toBeNull());
    return region;
  }

  it("the flight that changed is marked and says what changed; the other flight and the hotel are untouched", async () => {
    serve({ flights: [entry(), entry({ facts: { id: 8, name: "LY 8802 ATH → TLV", identifier: "LY8802" }, changes: [] })] });
    renderTrip();
    const region = await card();
    await waitFor(() => expect(region.querySelector('[data-flight-changed="true"]')).not.toBeNull());
    const changed = region.querySelector('[data-flight-changed="true"]') as HTMLElement;
    expect(changed).toHaveTextContent("LY 8801 TLV → ATH");
    expect(changed).toHaveTextContent("Departure gate B42 (was B12) · Departure now 06:40 (was 06:00)".split(" · ").reverse().join(" · "));
    expect(region.querySelectorAll('[data-flight-changed="true"]')).toHaveLength(1);
    expect(within(region).getByRole("button", { name: /LY 8802 ATH → TLV/ })).not.toHaveClass("anchor-flight-changed");
    expect(within(region).getByRole("button", { name: /Hôtel Le Colombier/ })).not.toHaveClass("anchor-flight-changed");
    expect(region.querySelectorAll(".anchor-row")).toHaveLength(BOOKINGS.length);
  });

  it("with no changes, or a flights read that fails, no row is marked and none is lost", async () => {
    const base = serve({ flights: [entry({ changes: [] })] });
    renderTrip();
    let region = await card();
    expect(region.querySelectorAll('[data-flight-changed="true"]')).toHaveLength(0);
    cleanup();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) =>
      new URL(String(input), "http://trip.test").pathname === "/api/operations/flights" ? new Response("{}", { status: 500 }) : base(input)));
    renderTrip();
    region = await card();
    expect(region.querySelectorAll(".anchor-row")).toHaveLength(BOOKINGS.length);
    expect(region.querySelectorAll('[data-flight-changed="true"]')).toHaveLength(0);
  });
});

describe("AC-26: the organizer's Flights section", () => {
  const ON = { flight_status_watch: true };
  const MEMBER = { username: "bat", name: "בת", name_en: "Bat", is_organizer: false };

  /** The trip stand-in, plus a record of every PATCH to the settings. */
  function serveSettings(features: Record<string, boolean> | undefined, user?: Record<string, unknown>, settings: Record<string, unknown> = {}) {
    const base = serve({ features, user, flights: [], settings: { flight_status_check: true, flight_group_report: true, flight_status_provider: "flightaware", ...settings } });
    const patches: unknown[] = [];
    let stored: Record<string, unknown> = { timezone: null, group_change_line: true, nav_app: "google", flight_status_check: true, flight_group_report: true, flight_status_provider: "flightaware", ...settings };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input), "http://trip.test").pathname === "/api/settings") {
        if (init?.method === "PATCH") { const body = JSON.parse(String(init.body)); patches.push(body); stored = { ...stored, ...body }; }
        return new Response(JSON.stringify(stored), { status: 200, headers: { "content-type": "application/json" } });
      }
      return base(input);
    }));
    return patches;
  }
  async function openSettings() {
    fireEvent.click(await screen.findByRole("button", { name: /^(More|עוד)$/ }));
    const menu = await screen.findByRole("dialog", { name: "Trip menu" });
    fireEvent.click(within(menu).getByRole("button", { name: "Organizer settings" }));
    return screen.findByRole("heading", { level: 2, name: "Organizer settings" });
  }

  it("an organizer sees the Flights section with both switches on; a toggle PATCHes only its own key", async () => {
    const patches = serveSettings(ON);
    renderTrip();
    await openSettings();
    expect(await screen.findByRole("heading", { name: "Flights" })).toBeInTheDocument();
    const check = await screen.findByRole("switch", { name: "Check flight status on flight days" });
    const report = screen.getByRole("switch", { name: "Tell the group about flight changes" });
    expect(check).toBeChecked();
    expect(report).toBeChecked();
    fireEvent.click(report);
    await waitFor(() => expect(patches).toEqual([{ flight_group_report: false }]));
    await waitFor(() => expect(report).not.toBeChecked());
    expect(check).toBeChecked();
  });

  it("the gate switch is off by default, PATCHes only its own key, and is disabled while the group line is off", async () => {
    const patches = serveSettings(ON, undefined, { flight_gate_report: false });
    renderTrip();
    await openSettings();
    const gate = await screen.findByRole("switch", { name: "Also tell the group about gate changes" });
    expect(gate).not.toBeChecked();
    fireEvent.click(gate);
    await waitFor(() => expect(patches).toEqual([{ flight_gate_report: true }]));
    await waitFor(() => expect(gate).toBeChecked());
    fireEvent.click(screen.getByRole("switch", { name: "Tell the group about flight changes" }));
    await waitFor(() => expect(gate).toBeDisabled());
  });

  it("the group switch is disabled while the check is off", async () => {
    serveSettings(ON, undefined, { flight_status_check: false });
    renderTrip();
    await openSettings();
    const report = await screen.findByRole("switch", { name: "Tell the group about flight changes" });
    expect(report).toBeDisabled();
    expect(screen.getByRole("switch", { name: "Check flight status on flight days" })).not.toBeChecked();
  });

  it("a trip with no flight source says so", async () => {
    serveSettings(ON, undefined, { flight_status_provider: null });
    renderTrip();
    await openSettings();
    expect(await screen.findByText(/no flight status source yet/)).toBeInTheDocument();
  });

  it("the switch off: no section; a member: no settings page at all", async () => {
    serveSettings({});
    renderTrip();
    await openSettings();
    await screen.findByRole("heading", { name: "Signing in" });
    expect(screen.queryByRole("heading", { name: "Flights" })).toBeNull();
    cleanup();
    serveSettings(ON, MEMBER);
    renderTrip();
    fireEvent.click(await screen.findByRole("button", { name: /^(More|עוד)$/ }));
    const menu = await screen.findByRole("dialog", { name: "Trip menu" });
    expect(within(menu).queryByRole("button", { name: "Organizer settings" })).toBeNull();
  });

  it("Hebrew labels", async () => {
    localStorage.setItem("tripLang", "he");
    serveSettings(ON);
    renderTrip();
    fireEvent.click(await screen.findByRole("button", { name: /^(More|עוד)$/ }));
    const menu = await screen.findByRole("dialog", { name: "Trip menu" });
    fireEvent.click(within(menu).getByRole("button", { name: "הגדרות מארגן" }));
    expect(await screen.findByRole("switch", { name: "לבדוק מצב טיסות ביום הטיסה" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "לעדכן את הקבוצה על שינויים בטיסה" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "לעדכן את הקבוצה גם על שינוי שער" })).toBeInTheDocument();
  });
});
