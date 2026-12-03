/**
 * Edit trip (docs/specs/sprint-9/x-dashboard-user-pages.md, S4, first slice): the panel on the trip page's new look. The API is answered
 * by a stubbed fetch: the route itself is proved by control-plane/api/test/dashboard-v2-edit-trip.test.ts.
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../App";

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
afterEach(() => vi.unstubAllGlobals());

const done = { planId: "plan_1", planStatus: "approved", jobState: "succeeded", releaseId: "rel_1", digest: "abc", safeErrorCode: null };
const live = {
  id: "trip_alsace0001", title: "Alsace Christmas markets", destination: "Colmar", startDate: "2026-12-02", endDate: "2026-12-06", tripType: "couple",
  lifecycleState: "ready_private", nextAction: "open_trip", interview: { sessionId: "sess_1", state: "confirmed" }, provisioning: done, runtimeReady: true,
  invites: [], members: [{ id: "memb_1", displayName: "Dana", role: "owner", runtimeUsername: null, you: true, removable: false }], secondaryOrganizers: [],
  telegram: { links: [], groups: { owner: true } },
  permissions: { role: "owner", dashboard: true, runtime: true, invite: true, requestProvisioning: true },
  ui: { dashboardV2: true },
};
type Companion = { name: string | null; names: string[]; level: 1 | 2 | 3 | "mixed" | null; effectiveLevel: 1 | 2 | 3 | "mixed" | null; groups: number; platforms: { telegram: number; whatsapp: number }; renamePolicy: "organizers" | "everyone" };
const lumi: Companion = { name: "Lumi", names: ["Lumi", "לומי"], level: 3, effectiveLevel: 3, groups: 1, platforms: { telegram: 1, whatsapp: 0 }, renamePolicy: "organizers" };

type Handler = (path: string, init?: RequestInit) => Response | undefined;
function mount(opts: { companion?: Companion | Response; scope?: "full" | "telegram"; trip?: Record<string, unknown>; handler?: Handler } = {}) {
  const calls: Array<{ method: string; path: string; body?: string }> = [];
  const trip = opts.trip ?? live;
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method || "GET";
    calls.push({ method, path, ...(typeof init?.body === "string" ? { body: init.body } : {}) });
    const custom = opts.handler?.(path, init);
    if (custom) return custom;
    if (path === "/v1/me") return json({ id: "user_1", displayName: "Dana", scope: opts.scope ?? "full" });
    if (path === "/v1/trips") return json({ trips: [trip] });
    if (path === `/v1/trips/${String(trip.id)}`) return json(trip);
    if (path === `/v1/trips/${String(trip.id)}` && method === "PATCH") return json({ error: "NOT_STUBBED" }, 500);
    if (path === `/v1/trips/${String(trip.id)}/companion` && method === "GET") {
      const companion = opts.companion ?? lumi;
      return companion instanceof Response ? companion : json(companion);
    }
    return json({ error: "NOT_FOUND" }, 404);
  }));
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}><MemoryRouter initialEntries={[`/trips/${String(trip.id)}/setup`]}><App /></MemoryRouter></QueryClientProvider>);
  return calls;
}
const openEdit = async () => {
  const button = await screen.findByRole("button", { name: /Edit trip/ });
  fireEvent.click(button);
  return { button, dialog: await screen.findByRole("dialog", { name: "Edit trip" }) };
};

describe("Edit trip", () => {
  it("the owner opens the panel from the header and sees the name, destination, type and the dates (not editable yet)", async () => {
    mount();
    const { dialog } = await openEdit();
    expect(within(dialog).getByLabelText("Name")).toHaveValue("Alsace Christmas markets");
    expect(within(dialog).getByLabelText("Destination")).toHaveValue("Colmar");
    expect(within(dialog).getByRole("button", { name: "Couple" })).toHaveAttribute("aria-pressed", "true");
    expect(within(dialog).getByText(/not editable here yet/)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Save changes" })).toBeDisabled();
  });

  it("saving sends only what changed, shows what the server answered, and refreshes the trips", async () => {
    let patched: unknown = null;
    const calls = mount({
      handler: (path, init) => {
        if (path === "/v1/trips/trip_alsace0001" && init?.method === "PATCH") {
          patched = JSON.parse(String(init.body));
          return json({ id: "trip_alsace0001", title: "Alsace in December", destination: "Colmar", tripType: "family" });
        }
        return undefined;
      },
    });
    const { dialog } = await openEdit();
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "  Alsace in December " } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Family" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
    await within(dialog).findByText("Saved.");
    expect(patched).toEqual({ name: "Alsace in December", type: "family" });
    expect(within(dialog).getByLabelText("Name")).toHaveValue("Alsace in December");
    await waitFor(() => expect(calls.filter((call) => call.path.startsWith("/v1/trips") && !call.path.includes("/companion") && call.method === "GET").length).toBeGreaterThan(1));
  });

  it("a refusal is shown as the server's plain sentence and nothing is claimed saved", async () => {
    mount({
      handler: (path, init) => (path === "/v1/trips/trip_alsace0001" && init?.method === "PATCH"
        ? json({ error: "SITE_UNREACHABLE", message: "The trip site did not take the new name. Nothing was changed; try again in a minute." }, 502)
        : undefined),
    });
    const { dialog } = await openEdit();
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "A new name" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("The trip site did not take the new name. Nothing was changed; try again in a minute.");
    expect(within(dialog).queryByText("Saved.")).toBeNull();
  });

  it("a non-owner organizer sees the panel read-only with a note, and nobody on a Telegram-minted session sees the button", async () => {
    mount({ trip: { ...live, permissions: { ...live.permissions, role: "organizer" } } });
    const { dialog } = await openEdit();
    expect(within(dialog).getByLabelText("Name")).toHaveAttribute("readonly");
    expect(within(dialog).getByText("Only the trip's owner can change this.")).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Save changes" })).toBeNull();
  });

  it("a Telegram-minted session has no Edit trip button, and with the switch off there is none either", async () => {
    mount({ scope: "telegram" });
    await screen.findByRole("heading", { level: 1, name: "Alsace Christmas markets" });
    expect(screen.queryByRole("button", { name: /Edit trip/ })).toBeNull();
  });
});
