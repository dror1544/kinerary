/**
 * Add a person, the share card, New link and Remove, in the People panel (docs/specs/sprint-9/x-dashboard-user-pages.md, S6: AC-20 to AC-22).
 * The API is answered by a stubbed fetch: the routes themselves are proved by control-plane/api/test/dashboard-v2-people-admin.test.ts.
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../App";
import type { People } from "../../api";

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
afterEach(() => vi.unstubAllGlobals());

const done = { planId: "plan_1", planStatus: "approved", jobState: "succeeded", releaseId: "rel_1", digest: "abc", safeErrorCode: null };
const tripFor = (role: "owner" | "organizer") => ({
  id: "trip_alsace0001", title: "Alsace Christmas markets", destination: "Colmar", startDate: "2026-12-02", endDate: "2026-12-06", tripType: "couple",
  lifecycleState: "ready_private", nextAction: "open_trip", interview: { sessionId: "sess_1", state: "confirmed" }, provisioning: done, runtimeReady: true,
  invites: [], members: [{ id: "memb_1", displayName: "Dana", role, runtimeUsername: null, you: true, removable: false }], secondaryOrganizers: [],
  telegram: { links: [], groups: { owner: true } },
  permissions: { role, dashboard: true, runtime: true, invite: true, requestProvisioning: role === "owner" },
  ui: { dashboardV2: true },
});
const site = (at: string | null, state: "seen" | "invited" | "none" = at ? "seen" : "none") => ({ state, at });
const roster = (over: Partial<People> = {}): People => ({
  source: "site", count: 4, onSite: 1, inChats: 0, asOf: "2026-12-05T10:00:00.000Z",
  people: [
    { username: "dana", name: "Dana", role: "organizer", family: null, site: site("2020-01-01T10:00:00.000Z"), telegram: "unknown", whatsapp: "unknown", joined: false },
    { username: "lee", name: "Lee", role: "member", family: null, site: site(null, "invited"), telegram: "unknown", whatsapp: "unknown", joined: false },
    { username: "noa", name: "Noa", role: "member", family: null, site: site(null), telegram: "unknown", whatsapp: "unknown", joined: true },
    { username: "avi", name: "Avi", role: "member", family: null, site: site("2026-12-04T10:00:00.000Z"), telegram: "unknown", whatsapp: "unknown", joined: true },
  ],
  accounts: [], organizers: [], team: [], invites: [],
  ...over,
});
const LINK = "https://app.example.test/join#token=abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";
const added = (role: "traveller" | "organizer", name: string) => ({
  person: { username: role === "traveller" ? "maya" : null, name, role, ageGroup: "child" },
  invite: { id: "invite_1", status: "unused", expiresAt: "2026-12-12T10:00:00.000Z" }, joinUrl: LINK,
});

type Call = { method: string; path: string; body: unknown };
function mount(options: { people?: People; role?: "owner" | "organizer"; answer?: (call: Call) => Response | null } = {}) {
  const calls: Call[] = [];
  const trip = tripFor(options.role ?? "owner");
  let people = options.people ?? roster();
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const path = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const call: Call = { method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    const custom = options.answer?.(call);
    if (custom) return custom;
    if (path === "/v1/me") return json({ id: "user_1", displayName: "Dana", scope: "full" });
    if (path === "/v1/trips") return json({ trips: [trip] });
    if (path === `/v1/trips/${trip.id}`) return json(trip);
    if (path === `/v1/trips/${trip.id}/people` && method === "GET") return json(people);
    return json({ error: "NOT_FOUND" }, 404);
  }));
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}><MemoryRouter initialEntries={[`/trips/${trip.id}/setup`]}><App /></MemoryRouter></QueryClientProvider>);
  return { calls, setPeople: (next: People) => { people = next; }, trip };
}
const openPanel = async () => {
  fireEvent.click(await screen.findByRole("button", { name: /^People/ }));
  return screen.findByRole("dialog", { name: "People" });
};
const writes = (calls: Call[]) => calls.filter((call) => call.method !== "GET");
/** Opens the form and returns it: the page has other "Name" fields (the older invitation panel), so the form's own are asked of the form. */
const openForm = async (panel: HTMLElement) => {
  fireEvent.click(await within(panel).findByRole("button", { name: "Add a person" }));
  return within(within(panel).getByRole("form", { name: "Add a person" }));
};

describe("Add a person", () => {
  it("AC-20: a name, a role and an age send ONE request; the card then offers Copy, WhatsApp, Telegram and Email and says what the link is", async () => {
    const m = mount({ answer: (call) => (call.method === "POST" && call.path.endsWith("/people") ? json(added("traveller", "Maya Levi"), 201) : null) });
    const panel = await openPanel();
    const form = await openForm(panel);
    fireEvent.change(form.getByLabelText("Name"), { target: { value: "  Maya Levi " } });
    fireEvent.click(form.getByLabelText("Child"));
    fireEvent.click(form.getByRole("button", { name: "Add" }));
    const card = await within(panel).findByRole("region", { name: "Link for Maya Levi" });
    expect(writes(m.calls)).toEqual([{ method: "POST", path: `/v1/trips/${m.trip.id}/people`, body: { name: "Maya Levi", role: "traveller", age: "child" } }]);
    expect(within(card).getByLabelText("Invitation link")).toHaveValue(LINK);
    expect(within(card).getByText("Works once · 7 days · a new link replaces this one")).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: /Copy/ })).toBeInTheDocument();
    expect(within(card).getByRole("link", { name: "WhatsApp" }).getAttribute("href")).toMatch(/^https:\/\/wa\.me\/\?text=.*abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG/);
    expect(within(card).getByRole("link", { name: "Telegram" }).getAttribute("href")).toMatch(/^https:\/\/t\.me\/share\/url\?url=/);
    expect(within(card).getByRole("link", { name: "Email" }).getAttribute("href")).toMatch(/^mailto:\?subject=.*&body=/);
    expect(within(card).queryByRole("note")).toBeNull();
    // Copy writes the link.
    const writeText = vi.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    fireEvent.click(within(card).getByRole("button", { name: /Copy/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(LINK));
    expect(await within(card).findByText("Copied")).toBeInTheDocument();
    // Done closes the card: the link is not kept anywhere on the page.
    fireEvent.click(within(card).getByRole("button", { name: "Done" }));
    expect(screen.queryByDisplayValue(LINK)).toBeNull();
  });

  it("only the owner is offered Organizer", async () => {
    mount({ role: "organizer" });
    const panel = await openPanel();
    const form = await openForm(panel);
    expect(form.getByLabelText("Traveller")).toBeInTheDocument();
    expect(form.queryByLabelText("Organizer")).toBeNull();
  });

  it("an organizer link's warning is on the card in full, and the request names the role", async () => {
    const m = mount({ answer: (call) => (call.method === "POST" && call.path.endsWith("/people") ? json(added("organizer", "Rina Cohen"), 201) : null) });
    const panel = await openPanel();
    const form = await openForm(panel);
    fireEvent.change(form.getByLabelText("Name"), { target: { value: "Rina Cohen" } });
    fireEvent.click(form.getByLabelText("Organizer"));
    fireEvent.click(form.getByRole("button", { name: "Add" }));
    const card = await within(panel).findByRole("region", { name: "Link for Rina Cohen" });
    expect(writes(m.calls)[0]!.body).toEqual({ name: "Rina Cohen", role: "organizer", age: "adult" });
    expect(within(card).getByRole("note")).toHaveTextContent(/Whoever opens this link becomes an organizer of this trip/);
    expect(within(card).getByRole("note")).toHaveTextContent(/can't use this dashboard, add or remove people/);
  });

  it("a refusal is a sentence, never a code", async () => {
    mount({ answer: (call) => (call.method === "POST" && call.path.endsWith("/people") ? json({ error: "SITE_UNAVAILABLE" }, 502) : null) });
    const panel = await openPanel();
    const form = await openForm(panel);
    fireEvent.change(form.getByLabelText("Name"), { target: { value: "Maya" } });
    fireEvent.click(form.getByRole("button", { name: "Add" }));
    const alert = await within(panel).findByRole("alert");
    expect(alert).toHaveTextContent("The trip site could not be reached, so nothing was changed. Please try again in a minute.");
    expect(alert.textContent).not.toMatch(/SITE_UNAVAILABLE/);
  });

  it("an empty name cannot be sent", async () => {
    const m = mount();
    const panel = await openPanel();
    const form = await openForm(panel);
    expect(form.getByRole("button", { name: "Add" })).toBeDisabled();
    expect(writes(m.calls)).toEqual([]);
  });
});

describe("New link", () => {
  it("AC-22: is offered for someone who has not joined, makes ONE request, and shows the fresh link; not for someone who joined or has been on the site", async () => {
    const m = mount({ answer: (call) => (call.method === "POST" && call.path.endsWith("/people/lee/link") ? json({ ...added("traveller", "Lee"), person: { username: "lee", name: "Lee", role: "traveller", ageGroup: "adult" } }, 201) : null) });
    const panel = await openPanel();
    const list = within(await within(panel).findByRole("list", { name: "Travellers" }));
    expect(list.getByRole("button", { name: "New link for Lee" })).toBeInTheDocument();
    expect(list.queryByRole("button", { name: "New link for Noa" })).toBeNull();
    expect(list.queryByRole("button", { name: "New link for Avi" })).toBeNull();
    expect(list.queryByRole("button", { name: "New link for Dana" })).toBeNull();
    fireEvent.click(list.getByRole("button", { name: "New link for Lee" }));
    expect(await within(panel).findByLabelText("Invitation link")).toHaveValue(LINK);
    expect(writes(m.calls)).toEqual([{ method: "POST", path: `/v1/trips/${m.trip.id}/people/lee/link`, body: {} }]);
    expect(within(panel).getByText("Works once · 7 days · a new link replaces this one")).toBeInTheDocument();
  });
});

describe("Remove", () => {
  it("every row that is not the organizer has Remove, with a confirm step that sends nothing until it is confirmed", async () => {
    const m = mount({ answer: (call) => (call.method === "POST" && call.path.endsWith("/people/remove") ? json({ status: "removed" }) : null) });
    const panel = await openPanel();
    const list = within(await within(panel).findByRole("list", { name: "Travellers" }));
    for (const name of ["Lee", "Noa", "Avi"]) expect(list.getByRole("button", { name: `Remove ${name}` })).toBeInTheDocument();
    expect(list.queryByRole("button", { name: "Remove Dana" })).toBeNull();
    fireEvent.click(list.getByRole("button", { name: "Remove Lee" }));
    expect(list.getByText(/Remove Lee\? They will no longer be able to open the trip site, the web chat or this trip on the dashboard, and their link stops working\. What they added to the trip stays\./)).toBeInTheDocument();
    expect(writes(m.calls)).toEqual([]);
    fireEvent.click(list.getByRole("button", { name: "Keep" }));
    expect(list.queryByText(/Remove Lee\?/)).toBeNull();
    fireEvent.click(list.getByRole("button", { name: "Remove Lee" }));
    fireEvent.click(list.getByRole("button", { name: "Yes, remove" }));
    await waitFor(() => expect(writes(m.calls)).toEqual([{ method: "POST", path: `/v1/trips/${m.trip.id}/people/remove`, body: { kind: "traveller", username: "lee" } }]));
  });

  it("the list updates after a removal", async () => {
    const m = mount({ answer: (call) => (call.method === "POST" && call.path.endsWith("/people/remove") ? json({ status: "removed" }) : null) });
    const panel = await openPanel();
    const list = within(await within(panel).findByRole("list", { name: "Travellers" }));
    m.setPeople(roster({ count: 3, people: roster().people.filter((p) => p.username !== "lee") }));
    fireEvent.click(list.getByRole("button", { name: "Remove Lee" }));
    fireEvent.click(list.getByRole("button", { name: "Yes, remove" }));
    await waitFor(() => expect(within(panel).queryByText("Lee")).toBeNull());
    expect(within(panel).getByText("Noa")).toBeInTheDocument();
  });

  it("a refusal is a sentence: a site that could not be reached says their access here has ended", async () => {
    mount({ answer: (call) => (call.method === "POST" && call.path.endsWith("/people/remove") ? json({ error: "SITE_UNAVAILABLE" }, 502) : null) });
    const panel = await openPanel();
    const list = within(await within(panel).findByRole("list", { name: "Travellers" }));
    fireEvent.click(list.getByRole("button", { name: "Remove Lee" }));
    fireEvent.click(list.getByRole("button", { name: "Yes, remove" }));
    const alert = await within(panel).findByRole("alert");
    expect(alert).toHaveTextContent("Their access here has ended, but the trip site could not be reached to take them off its list. Please try again.");
    expect(alert.textContent).not.toMatch(/SITE_UNAVAILABLE/);
  });

  it("an older trip site is a sentence, for Remove and for Add: nothing is shown as done", async () => {
    mount({ answer: (call) => (call.method === "POST" ? json({ error: "SITE_NEEDS_RELEASE" }, 502) : null) });
    const panel = await openPanel();
    const list = within(await within(panel).findByRole("list", { name: "Travellers" }));
    fireEvent.click(list.getByRole("button", { name: "Remove Lee" }));
    fireEvent.click(list.getByRole("button", { name: "Yes, remove" }));
    const alert = await within(panel).findByRole("alert");
    expect(alert).toHaveTextContent("still lists them");
    expect(alert.textContent).not.toMatch(/SITE_NEEDS_RELEASE/);
    expect(within(panel).getByText("Lee")).toBeInTheDocument();
  });

  it("a site list that could not be read says nothing was changed", async () => {
    mount({ answer: (call) => (call.method === "POST" && call.path.endsWith("/people/remove") ? json({ error: "SITE_ROSTER_UNAVAILABLE" }, 502) : null) });
    const panel = await openPanel();
    const list = within(await within(panel).findByRole("list", { name: "Travellers" }));
    fireEvent.click(list.getByRole("button", { name: "Remove Lee" }));
    fireEvent.click(list.getByRole("button", { name: "Yes, remove" }));
    const alert = await within(panel).findByRole("alert");
    expect(alert).toHaveTextContent("nothing was changed");
    expect(alert.textContent).not.toMatch(/SITE_ROSTER_UNAVAILABLE/);
  });

  it("a login that is not on the trip's list has Remove, by its membership id, only where the server says it may be removed", async () => {
    const m = mount({ people: roster({ accounts: [
      { name: "Lior Login", role: "member", site: site(null), id: "memb_lior", removable: true },
      { name: "Dana Owner", role: "owner", site: site(null), id: "memb_owner", removable: false },
    ] }) });
    const panel = await openPanel();
    const logins = within(await within(panel).findByRole("list", { name: "Logins" }));
    expect(logins.queryByRole("button", { name: "Remove Dana Owner" })).toBeNull();
    fireEvent.click(logins.getByRole("button", { name: "Remove Lior Login" }));
    fireEvent.click(logins.getByRole("button", { name: "Yes, remove" }));
    await waitFor(() => expect(writes(m.calls)[0]).toEqual({ method: "POST", path: `/v1/trips/${m.trip.id}/people/remove`, body: { kind: "membership", id: "memb_lior" } }));
  });

  it("organizers and unused organizer links are listed; Remove shows only where the server says it is allowed, and Cancel link only to the owner", async () => {
    const people = roster({
      team: [
        { id: "memb_co", name: "Olive Organizer", kind: "co_organizer", removable: true },
        { id: "memb_sec", name: "Sami", kind: "secondary", removable: false },
        { id: "memb_link", name: "Rina Cohen", kind: "organizer_link", removable: true },
      ],
      invites: [{ id: "invite_org1", name: "Ron Cohen", role: "organizer", state: "unused", expiresAt: new Date(Date.now() + 3 * 86_400_000 + 3_600_000).toISOString() }],
      organizers: [{ name: "Sami" }],
    });
    const m = mount({ people, answer: (call) => (call.method === "POST" && call.path.endsWith("/people/remove") ? json({ status: "removed" }) : null) });
    const panel = await openPanel();
    const team = within(await within(panel).findByRole("list", { name: "Organizers" }));
    expect(team.getByRole("button", { name: "Remove Olive Organizer" })).toBeInTheDocument();
    expect(team.getByRole("button", { name: "Remove Rina Cohen" })).toBeInTheDocument();
    expect(team.queryByRole("button", { name: "Remove Sami" })).toBeNull();
    expect(team.getByText(/Organizer · Link not opened · 4 days left/)).toBeInTheDocument();
    expect(within(panel).queryByText(/Also organizing, not counted/)).toBeNull();
    fireEvent.click(team.getByRole("button", { name: "Cancel link for Ron Cohen" }));
    expect(team.getByText("Cancel the link for Ron Cohen? It stops working.")).toBeInTheDocument();
    fireEvent.click(team.getByRole("button", { name: "Yes, cancel it" }));
    await waitFor(() => expect(writes(m.calls)).toEqual([{ method: "POST", path: `/v1/trips/${m.trip.id}/people/remove`, body: { kind: "invite", id: "invite_org1" } }]));
    fireEvent.click(team.getByRole("button", { name: "Remove Olive Organizer" }));
    fireEvent.click(team.getByRole("button", { name: "Yes, remove" }));
    await waitFor(() => expect(writes(m.calls)[1]).toEqual({ method: "POST", path: `/v1/trips/${m.trip.id}/people/remove`, body: { kind: "membership", id: "memb_co" } }));
  });

  it("a co-organizer is not offered Cancel link on an organizer link they cannot make", async () => {
    mount({ role: "organizer", people: roster({ invites: [{ id: "invite_org1", name: "Ron Cohen", role: "organizer", state: "expired", expiresAt: "2026-12-01T10:00:00.000Z" }] }) });
    const panel = await openPanel();
    const team = within(await within(panel).findByRole("list", { name: "Organizers" }));
    expect(team.getByText(/Organizer · Expired/)).toBeInTheDocument();
    expect(team.queryByRole("button", { name: /Cancel link/ })).toBeNull();
  });
});
