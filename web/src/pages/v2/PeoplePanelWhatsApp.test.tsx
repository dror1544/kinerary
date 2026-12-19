/**
 * "Who is who on WhatsApp" in the People panel (docs/specs/sprint-9/x-whatsapp-identity-link.md, Behaviour 2, 3, 5): the tile's words, the
 * organizer's one-pass list with its suggestions (shown, never applied), Confirm, "Confirm all N" with its pair list, "Not a member", and
 * Release. The API is answered by a stubbed fetch: the routes are proved by control-plane/api/test/whatsapp-identity-routes.test.ts.
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../App";
import { whatsappChatSentence, whatsappWords } from "./PeoplePanel";
import type { People, WhatsAppPeople } from "../../api";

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
const none = { state: "none" as const, at: null };
const roster: People = {
  source: "site", count: 3, onSite: 0, inChats: 1, asOf: "2026-12-05T10:00:00.000Z",
  people: [
    { username: "noa", name: "Noa Levi", role: "member", family: null, site: none, telegram: "unknown", whatsapp: "unknown", whatsappChat: { state: "seen", at: "2026-12-03T10:00:00.000Z" } },
    { username: "lee", name: "Lee", role: "member", family: null, site: none, telegram: "unknown", whatsapp: "unknown", whatsappChat: { state: "left", at: "2026-12-01T10:00:00.000Z" } },
    { username: "avi", name: "Avi", role: "member", family: null, site: none, telegram: "unknown", whatsapp: "unknown", whatsappChat: none },
  ],
  accounts: [], organizers: [],
};
const list = (over: Partial<WhatsAppPeople> = {}): WhatsAppPeople => ({
  rows: [
    { id: "wip_1", displayName: "Noa L", firstSeen: "2026-12-01T10:00:00.000Z", lastSeen: "2026-12-04T10:00:00.000Z", lastPhoto: "2026-12-03T10:00:00.000Z", photoCount: 3, state: "seen", contested: false, suggestion: { username: "noa", name: "Noa Levi", nameEn: "Noa Levi", basis: "exact_name" } },
    { id: "wip_2", displayName: "Leonard", firstSeen: "2026-12-01T10:00:00.000Z", lastSeen: "2026-12-02T10:00:00.000Z", lastPhoto: null, photoCount: null, state: "seen", contested: false, suggestion: { username: "lee", name: "Lee", nameEn: "Lee", basis: "first_name" } },
    { id: "wip_3", displayName: null, firstSeen: "2026-12-01T10:00:00.000Z", lastSeen: "2026-12-02T10:00:00.000Z", lastPhoto: null, photoCount: null, state: "seen", contested: false, suggestion: null },
    { id: "wip_4", displayName: "Avi K", firstSeen: "2026-12-01T10:00:00.000Z", lastSeen: "2026-12-02T10:00:00.000Z", lastPhoto: null, photoCount: 1, state: "seen", contested: false, suggestion: { username: "avi", name: "Avi", nameEn: "Avi", basis: "site_assignment" } },
  ],
  hidden: [{ id: "wip_9", lastSeen: "2026-11-30T10:00:00.000Z" }],
  travellers: [{ username: "noa", name: "Noa Levi", nameEn: "Noa Levi" }, { username: "lee", name: "Lee", nameEn: "Lee" }, { username: "avi", name: "Avi", nameEn: "Avi" }],
  siteRead: true, rosterRead: true, ...over,
});

function mount(options: { people?: WhatsAppPeople | "off"; links?: unknown[] | "off" } = {}) {
  const calls: Array<{ call: string; body?: unknown }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    calls.push({ call: `${method} ${path}`, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (path === "/v1/me") return json({ id: "user_1", displayName: "Dana", scope: "full" });
    if (path === "/v1/trips") return json({ trips: [live] });
    if (path === `/v1/trips/${live.id}`) return json(live);
    if (path === `/v1/trips/${live.id}/people`) return json(roster);
    if (path === `/v1/trips/${live.id}/whatsapp-people` && method === "GET") return options.people === "off" ? json({ error: "NOT_FOUND" }, 404) : json(options.people ?? list());
    if (path.startsWith(`/v1/trips/${live.id}/whatsapp-people/confirm-many`)) return json({ applied: ["wip_1", "wip_4"], refused: [] });
    if (path.startsWith(`/v1/trips/${live.id}/whatsapp-people/`) && method === "POST") return json({ status: "linked" });
    if (path === `/v1/trips/${live.id}/whatsapp-identity-links` && method === "GET") return options.links === undefined || options.links === "off" ? json({ error: "NOT_FOUND" }, 404) : json({ links: options.links });
    if (path.startsWith(`/v1/trips/${live.id}/whatsapp-identity-links/`) && method === "DELETE") return json({ status: "released" });
    return json({ error: "NOT_FOUND" }, 404);
  }));
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}><MemoryRouter initialEntries={[`/trips/${live.id}/setup`]}><App /></MemoryRouter></QueryClientProvider>);
  return calls;
}

describe("the WhatsApp words on the tile", () => {
  const now = new Date("2026-12-05T12:00:00.000Z");
  it("says what was SEEN, never 'not in the chat'", () => {
    expect(whatsappChatSentence({ state: "seen", at: "2026-12-03T10:00:00.000Z" }, now)).toMatch(/^In the chat · last seen /);
    expect(whatsappChatSentence({ state: "seen", at: "2026-12-05T08:00:00.000Z" }, now)).toBe("In the chat · last seen today");
    expect(whatsappChatSentence({ state: "left", at: null }, now)).toBe("Left the chat");
    expect(whatsappChatSentence({ state: "none", at: null }, now)).toBeNull();
    expect(whatsappChatSentence(undefined, now)).toBeNull();
    for (const chat of [{ state: "seen" as const, at: null }, { state: "left" as const, at: null }, { state: "none" as const, at: null }, undefined]) {
      expect(whatsappChatSentence(chat, now) ?? "").not.toMatch(/\bnot in\b|\bnot a member\b|\bno\b/i);
    }
  });
  it("joins a private chat and a sighting, and says Unknown only when there is nothing to say", () => {
    expect(whatsappWords({ whatsapp: "connected", whatsappChat: { state: "seen", at: "2026-12-03T10:00:00.000Z" } }, now)).toMatch(/^Connected privately · In the chat · last seen /);
    expect(whatsappWords({ whatsapp: "connected" }, now)).toBe("Connected privately");
    expect(whatsappWords({ whatsapp: "unknown", whatsappChat: { state: "none", at: null } }, now)).toBe("Unknown");
    expect(whatsappWords({ whatsapp: "unknown" }, now)).toBe("Unknown");
  });
});

describe("Who is who on WhatsApp", () => {
  const openPanel = async () => {
    fireEvent.click(await screen.findByRole("button", { name: /^People/ }));
    return screen.findByRole("dialog", { name: "People" });
  };
  const section = async () => {
    await openPanel();
    return within(await screen.findByRole("region", { name: "Who is who on WhatsApp" }));
  };

  it("shows each sender as plain text with when they were seen, one suggestion and why, and pre-selects the picker without linking anyone", async () => {
    const calls = mount();
    const s = await section();
    expect(s.getByText("Noa L")).toBeTruthy();
    expect(s.getByText(/Maybe Noa Levi \(the same name\)/)).toBeTruthy();
    expect(s.getByText(/Maybe Lee \(a similar name\)/)).toBeTruthy();
    expect(s.getByText(/Maybe Avi \(you already chose this on the photo senders page\)/)).toBeTruthy();
    expect(s.getByText(/3 photos/)).toBeTruthy();
    expect((s.getByLabelText("Who is Noa L?") as HTMLSelectElement).value).toBe("noa");
    expect((s.getByLabelText("Who is this sender?") as HTMLSelectElement).value).toBe("");
    expect(calls.filter((c) => c.call.startsWith("POST"))).toEqual([]);
  });

  it("Confirm links exactly the picked traveller, and is not offered with no pick", async () => {
    const calls = mount();
    const s = await section();
    const row = s.getByText("Leonard").closest("li")!;
    fireEvent.change(within(row).getByLabelText("Who is Leonard?"), { target: { value: "avi" } });
    fireEvent.click(within(row).getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(calls.some((c) => c.call === "POST /v1/trips/trip_alsace0001/whatsapp-people/wip_2/confirm")).toBe(true));
    expect(calls.find((c) => c.call.endsWith("/wip_2/confirm"))!.body).toEqual({ username: "avi" });
    const empty = s.getByLabelText("Who is this sender?").closest("li")!;
    expect((within(empty).getByRole("button", { name: "Confirm" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("Confirm all lists the pairs first, leaves out a similar-name match, and sends exactly those pairs", async () => {
    const calls = mount();
    const s = await section();
    fireEvent.click(s.getByRole("button", { name: "Confirm all 2" }));
    const dialog = within(screen.getByRole("dialog", { name: "Confirm all" }));
    expect(dialog.getByText("Noa L → Noa Levi")).toBeTruthy();
    expect(dialog.getByText("Avi K → Avi")).toBeTruthy();
    expect(dialog.queryByText(/Leonard/)).toBeNull();
    expect(calls.filter((c) => c.call.includes("confirm-many"))).toEqual([]);
    fireEvent.click(dialog.getByRole("button", { name: "Link these 2" }));
    await waitFor(() => expect(calls.some((c) => c.call.endsWith("/whatsapp-people/confirm-many"))).toBe(true));
    expect(calls.find((c) => c.call.endsWith("/confirm-many"))!.body).toEqual({ pairs: [{ rowId: "wip_1", username: "noa" }, { rowId: "wip_4", username: "avi" }] });
  });

  it("a contested row (another sender matches the same traveller) is left out of Confirm all and of its dialog, says why, and is never in the request", async () => {
    // wip_4 and a second sender both suggest "avi": the server marks them contested, so the page must not offer to bulk-link either of them.
    const contested = list();
    contested.rows = contested.rows.map((row) => (row.id === "wip_4" ? { ...row, contested: true } : row));
    const calls = mount({ people: contested });
    const s = await section();
    expect(s.getByRole("button", { name: "Confirm all 1" })).toBeTruthy();
    expect(s.queryByRole("button", { name: "Confirm all 2" })).toBeNull();
    fireEvent.click(s.getByRole("button", { name: "Confirm all 1" }));
    const dialog = within(screen.getByRole("dialog", { name: "Confirm all" }));
    expect(dialog.getByText("Noa L → Noa Levi")).toBeTruthy();
    expect(dialog.queryByText(/Avi K/)).toBeNull();
    expect(s.getByText(/another sender matches the same name, so please choose by hand/)).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Link these 1" }));
    await waitFor(() => expect(calls.some((c) => c.call.endsWith("/whatsapp-people/confirm-many"))).toBe(true));
    expect(calls.find((c) => c.call.endsWith("/confirm-many"))!.body).toEqual({ pairs: [{ rowId: "wip_1", username: "noa" }] });
    // The contested row can still be confirmed by hand, one at a time.
    expect((within(s.getByLabelText("Who is Avi K?").closest("li")!).getByRole("button", { name: "Confirm" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("Not a member hides a sender, Hidden brings it back, and the section is absent when the server says 404", async () => {
    const calls = mount();
    const s = await section();
    fireEvent.click(within(s.getByText("Noa L").closest("li")!).getByRole("button", { name: "Not a member" }));
    await waitFor(() => expect(calls.some((c) => c.call.endsWith("/whatsapp-people/wip_1/ignore"))).toBe(true));
    fireEvent.click(s.getByText(/Hidden \(1\)/));
    fireEvent.click(s.getByRole("button", { name: "Show again" }));
    await waitFor(() => expect(calls.some((c) => c.call.endsWith("/whatsapp-people/wip_9/unignore"))).toBe(true));
  });

  it("is absent when the switch is off (404), and says so when the trip site's earlier senders or the roster cannot be read", async () => {
    const calls = mount({ people: "off" });
    const panel = await openPanel();
    await within(panel).findByText("Noa Levi");
    await waitFor(() => expect(calls.some((c) => c.call.endsWith("/whatsapp-people"))).toBe(true));
    expect(screen.queryByRole("region", { name: "Who is who on WhatsApp" })).toBeNull();
    expect(within(panel).getByText("Noa Levi").closest("li")).toHaveTextContent("WhatsApp: In the chat · last seen");
  });
  it("tells the organizer when the site or the roster cannot be read", async () => {
    mount({ people: list({ siteRead: false, rosterRead: false }) });
    const s = await section();
    expect(s.getByText(/earlier photo senders can't be read yet/)).toBeTruthy();
    expect(s.getByText(/list of travellers can't be read right now/)).toBeTruthy();
  });

  it("a link the site's \"Not a member\" paused says so, and can still be Released", async () => {
    const calls = mount({ links: [{ id: "tpl_abc", username: "noa", name: "Noa Levi", via: "group_membership", linkedAt: "2026-12-04T10:00:00.000Z", lastSeen: null, suspended: true }] });
    await openPanel();
    const line = await screen.findByText(/WhatsApp linked by themselves · paused: marked "Not a member" on the photo senders page/);
    fireEvent.click(within(line.closest("span")!).getByRole("button", { name: "Release" }));
    fireEvent.click(await screen.findByRole("button", { name: "Yes, release" }));
    await waitFor(() => expect(calls.some((c) => c.call === "DELETE /v1/trips/trip_alsace0001/whatsapp-identity-links/tpl_abc")).toBe(true));
  });

  it("a link made from the group shows how it was made and can be Released after a question", async () => {
    const calls = mount({ links: [{ id: "tpl_abc", username: "noa", name: "Noa Levi", via: "organizer_confirmed", linkedAt: "2026-12-04T10:00:00.000Z", lastSeen: null }] });
    await openPanel();
    const line = await screen.findByText(/WhatsApp confirmed by an organizer/);
    fireEvent.click(within(line.closest("span")!).getByRole("button", { name: "Release" }));
    fireEvent.click(await screen.findByRole("button", { name: "Yes, release" }));
    await waitFor(() => expect(calls.some((c) => c.call === "DELETE /v1/trips/trip_alsace0001/whatsapp-identity-links/tpl_abc")).toBe(true));
  });
});
