import { render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import OwnerApp from "./OwnerApp";
import type { OwnerFlightProvider, OwnerFlightService } from "./owner-api";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const SESSION = { owner: { id: "ownr_1", username: "dror" }, via: "session" };
const provider = (over: Partial<OwnerFlightProvider> = {}): OwnerFlightProvider => ({
  id: "aerodatabox", setup: "ready", key: "accepted", lastSuccessAt: "2026-12-09T08:00:00Z", lastKeyRefusedAt: null, lastFailureAt: null, lastFailureCode: null,
  used: 62, cap: 180, remaining: 118, nearlySpent: false, spent: false, tripCap: 45,
  trips: [{ slug: "alsace-2026", calls: 40, cap: 45, spent: false }, { slug: "japan-2025", calls: 22, cap: 45, spent: false }], ...over,
});
const noKey = (): OwnerFlightProvider => provider({ id: "aviationstack", setup: "no_key", key: "unknown", lastSuccessAt: null, used: 0, cap: 90, remaining: 90, tripCap: 22, trips: [] });
const report = (over: Partial<OwnerFlightService> = {}): OwnerFlightService => ({
  feed: { state: "running", reason: null }, order: ["aerodatabox", "aviationstack"], month: "2026-12", providers: [provider(), noKey()], ...over,
});
function stub(answer: () => Response) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/v1/owner/session") return json(SESSION);
    if (url === "/v1/owner/flight-service") return answer();
    return json({}, 404);
  }));
}
const renderPage = () => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter initialEntries={["/owner/flights"]}><Routes><Route path="/owner/*" element={<OwnerApp />} /></Routes></MemoryRouter>
  </QueryClientProvider>,
);

describe("the owner's Flights page", () => {
  beforeEach(() => vi.unstubAllGlobals());
  afterEach(() => vi.unstubAllGlobals());

  it("shows the order and, for each provider, its key state, its month's calls and each trip's share", async () => {
    stub(() => json(report()));
    renderPage();
    const table = await screen.findByRole("table", { name: "AeroDataBox service" });
    expect(screen.getByText("The flight service is running.")).toBeInTheDocument();
    expect(screen.getByText(/AeroDataBox, then Aviationstack/)).toBeInTheDocument();
    expect(within(table).getByText("Accepted")).toBeInTheDocument();
    expect(within(table).getByText("62 of 180 (118 left)")).toBeInTheDocument();
    const trips = screen.getByRole("table", { name: "AeroDataBox calls per trip" });
    expect(within(trips).getByText("alsace-2026").closest("tr")).toHaveTextContent("40of 45");
    const second = screen.getByRole("table", { name: "Aviationstack service" });
    expect(within(second).getByText("No key set")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says plainly when the service is not running and why", async () => {
    stub(() => json(report({ feed: { state: "disabled", reason: "no_key" }, providers: [provider({ setup: "no_key", key: "unknown", lastSuccessAt: null, used: 0, remaining: 180, trips: [] }), noKey()] })));
    renderPage();
    expect(await screen.findByText(/The flight service is not running\. No flight provider key is set/)).toBeInTheDocument();
  });

  it("warns per provider: a refused key in words, a month used up, a month nearly used", async () => {
    stub(() => json(report({ providers: [
      provider({ key: "refused", lastKeyRefusedAt: "2026-12-09T09:00:00Z", lastFailureAt: "2026-12-09T09:00:00Z", lastFailureCode: "PROVIDER_HTTP_403" }),
      provider({ id: "aviationstack", used: 90, cap: 90, remaining: 0, spent: true, nearlySpent: true, tripCap: 22, trips: [{ slug: "alsace-2026", calls: 22, cap: 22, spent: true }] }),
    ] })));
    renderPage();
    expect(await screen.findByText(/AeroDataBox refused the key: the provider refused the key \(403\): the account may not be subscribed/)).toBeInTheDocument();
    expect(screen.getByText(/Aviationstack: this month's 90 lookups are used up/)).toBeInTheDocument();
    expect(screen.getByText("all 22 used")).toBeInTheDocument();
  });

  it("says when a provider has a key this version cannot use, and shows no figures for it", async () => {
    stub(() => json(report({ providers: [provider(), provider({ id: "aviationstack", setup: "no_adapter", used: 0, cap: 90, remaining: 90, tripCap: 22, trips: [] })] })));
    renderPage();
    const second = await screen.findByRole("table", { name: "Aviationstack service" });
    expect(within(second).getByText(/A key is set, but this version cannot use it yet/)).toBeInTheDocument();
    expect(within(second).queryByText(/Calls in/)).toBeNull();
  });

  it("says so when it cannot load", async () => {
    stub(() => json({ error: "X" }, 500));
    renderPage();
    expect(await screen.findByText("Could not load the flight service.")).toBeInTheDocument();
  });
});
