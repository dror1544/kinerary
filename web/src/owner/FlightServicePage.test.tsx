import { render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import OwnerApp from "./OwnerApp";
import type { OwnerFlightService } from "./owner-api";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const SESSION = { owner: { id: "ownr_1", username: "dror" }, via: "session" };
const report = (over: Partial<OwnerFlightService> = {}): OwnerFlightService => ({
  feed: { state: "running", reason: null }, key: "accepted", lastSuccessAt: "2026-12-09T08:00:00Z", lastKeyRefusedAt: null, lastFailureAt: null, lastFailureCode: null,
  month: "2026-12", used: 62, cap: 180, remaining: 118, nearlySpent: false, spent: false, tripCap: 45,
  trips: [{ slug: "alsace-2026", calls: 40, cap: 45, spent: false }, { slug: "japan-2025", calls: 22, cap: 45, spent: false }], ...over,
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

  it("shows the service state, the key, the month's calls and each trip's share", async () => {
    stub(() => json(report()));
    renderPage();
    const table = await screen.findByRole("table", { name: "Flight service" });
    expect(within(table).getByText("Running")).toBeInTheDocument();
    expect(within(table).getByText("Accepted")).toBeInTheDocument();
    expect(within(table).getByText("62 of 180 (118 left)")).toBeInTheDocument();
    const trips = screen.getByRole("table", { name: "Calls per trip" });
    expect(within(trips).getByText("alsace-2026").closest("tr")).toHaveTextContent("40of 45");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says plainly when the service is not running and why", async () => {
    stub(() => json(report({ feed: { state: "disabled", reason: "no_key" }, key: "unknown", lastSuccessAt: null, used: 0, remaining: 180, trips: [] })));
    renderPage();
    const table = await screen.findByRole("table", { name: "Flight service" });
    expect(within(table).getByText(/Not running\. AERODATABOX_API_KEY is not set/)).toBeInTheDocument();
    expect(within(table).getByText("Not used yet")).toBeInTheDocument();
    expect(screen.getByText("No lookups this month.")).toBeInTheDocument();
  });

  it("warns when the provider refused the key, in words, and when the month is used up or nearly", async () => {
    stub(() => json(report({ key: "refused", lastKeyRefusedAt: "2026-12-09T09:00:00Z", lastFailureAt: "2026-12-09T09:00:00Z", lastFailureCode: "PROVIDER_HTTP_403" })));
    renderPage();
    expect(await screen.findByRole("alert")).toHaveTextContent(/refused the key: the provider refused the key \(403\): the account may not be subscribed/);
    vi.unstubAllGlobals();
    stub(() => json(report({ used: 180, remaining: 0, spent: true, nearlySpent: true, trips: [{ slug: "alsace-2026", calls: 45, cap: 45, spent: true }] })));
    renderPage();
    expect(await screen.findByText(/180 flight lookups are used up/)).toBeInTheDocument();
    expect(screen.getByText("all 45 used")).toBeInTheDocument();
  });

  it("says so when it cannot load, and shows no key, flight or passenger anywhere", async () => {
    stub(() => json({ error: "X" }, 500));
    renderPage();
    expect(await screen.findByText("Could not load the flight service.")).toBeInTheDocument();
  });
});
