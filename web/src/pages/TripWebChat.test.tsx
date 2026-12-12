import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../App";

// The organizer's web chat switch on the trip page (PUT /v1/trips/:id/web-chat). An unknown state draws no control.
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const base = {
  id: "trip_abcdefgh", title: "Thailand", destination: "Thailand", startDate: null, endDate: null, tripType: "family", lifecycleState: "ready_private",
  nextAction: "view_status", interview: null, provisioning: null, runtimeReady: false, invites: [], members: [],
  permissions: { role: "owner", dashboard: true, runtime: true, invite: true, requestProvisioning: true },
};
afterEach(() => vi.unstubAllGlobals());

function mount(trip: Record<string, unknown>) {
  const calls: { call: string; body?: string }[] = [];
  let webChat = (trip.ui as { webChat?: boolean } | undefined)?.webChat;
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const path = String(input); const call = `${init?.method || "GET"} ${path}`; calls.push({ call, body: init?.body as string | undefined });
    if (path === "/v1/me") return json({ id: "user_owner", displayName: "Dana" });
    if (call === "PUT /v1/trips/trip_abcdefgh/web-chat") { webChat = JSON.parse(String(init?.body)).enabled; return json({ enabled: webChat }); }
    if (path === "/v1/trips/trip_abcdefgh") return json({ ...base, ...trip, ...(webChat === undefined ? {} : { ui: { dashboardV2: false, webChat } }) });
    return json({ error: "NOT_FOUND" }, 404);
  }));
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}><MemoryRouter initialEntries={["/trips/trip_abcdefgh/setup"]}><App /></MemoryRouter></QueryClientProvider>);
  return calls;
}

it("shows the switch with the server's state and saves a change", async () => {
  const calls = mount({ ui: { dashboardV2: false, webChat: false } });
  const toggle = await screen.findByRole("switch", { name: /off/i });
  expect((toggle as HTMLInputElement).checked).toBe(false);
  fireEvent.click(toggle);
  await waitFor(() => expect(calls.some((c) => c.call === "PUT /v1/trips/trip_abcdefgh/web-chat" && c.body === JSON.stringify({ enabled: true }))).toBe(true));
  await waitFor(() => expect((screen.getByRole("switch") as HTMLInputElement).checked).toBe(true));
});

it("draws nothing while the server has not said what the state is", async () => {
  mount({});
  await screen.findByRole("heading", { name: "Thailand" });
  expect(screen.queryByRole("switch")).toBeNull();
});
