/**
 * The People tile and panel (docs/specs/sprint-9/x-dashboard-people-and-status.md, P3), on the trip page's new look. The API is answered by
 * a stubbed fetch: the route itself is proved by control-plane/api/test/dashboard-v2-people.test.ts.
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../App";
import { peopleTileLine, siteSentence } from "./PeoplePanel";
import type { People } from "../../api";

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
const site = (at: string | null, state: "seen" | "invited" | "none" = at ? "seen" : "none") => ({ state, at });
const roster: People = {
  source: "site", count: 3, onSite: 1, inChats: 2, asOf: "2026-12-05T10:00:00.000Z",
  people: [
    { username: "dana", name: "Dana", role: "organizer", family: "a", site: site("2020-01-01T10:00:00.000Z"), telegram: "in_group", whatsapp: "unknown" },
    { username: "lee", name: "Lee", role: "member", family: "a", site: site(null, "invited"), telegram: "unknown", whatsapp: "connected" },
    { username: "avi", name: "Avi", role: "member", family: null, site: site(null), telegram: "not_linked", whatsapp: "unknown" },
  ],
  accounts: [{ name: "Gil Account", role: "member", site: site(null) }],
  organizers: [{ name: "Sami" }],
};
const accounts: People = {
  source: "accounts", count: 2, onSite: 1, inChats: null, asOf: "2026-12-05T10:00:00.000Z", people: [],
  accounts: [{ name: "Dana Owner", role: "owner", site: site("2020-01-01T10:00:00.000Z") }, { name: "Noa Account", role: "member", site: site(null) }], organizers: [],
};

type SelfLinkStub = { id: string; username: string; name: string | null; telegramFirstName: string | null; telegramUsername: string | null; linkedAt: string };
function mount(people: People | Response, scope: "full" | "telegram" = "full", selfLinks: SelfLinkStub[] | "off" = "off") {
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const path = String(input);
    calls.push(init?.method && init.method !== "GET" ? `${init.method} ${path}` : path);
    // x-telegram-identity-link: "off" is a trip whose switch is off (the server's one 404); otherwise the list the server would send.
    if (path === `/v1/trips/${live.id}/telegram-identity-links` && selfLinks !== "off") return json({ links: selfLinks });
    if (path.startsWith(`/v1/trips/${live.id}/telegram-identity-links/`) && init?.method === "DELETE") return json({ status: "released" });
    if (path === "/v1/me") return json({ id: "user_1", displayName: "Dana", scope });
    if (path === "/v1/trips") return json({ trips: [live] });
    if (path === `/v1/trips/${live.id}`) return json(live);
    if (path === `/v1/trips/${live.id}/people`) return people instanceof Response ? people : json(people);
    return json({ error: "NOT_FOUND" }, 404);
  }));
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}><MemoryRouter initialEntries={[`/trips/${live.id}/setup`]}><App /></MemoryRouter></QueryClientProvider>);
  return calls;
}

describe("the People tile", () => {
  it("says 'N people · X on the site · Y in the chats' from the trip's own list", async () => {
    mount(roster);
    expect(await screen.findByRole("button", { name: /^People.*3 people · 1 on the site · 2 in the chats/ })).toBeInTheDocument();
  });

  it("with the account-based fallback the count is called 'people with a login', never the headcount", async () => {
    mount(accounts);
    const tile = await screen.findByRole("button", { name: /^People.*2 people with a login/ });
    expect(tile).toBeInTheDocument();
    expect(tile.textContent).not.toMatch(/in the chats/);
  });

  it.each([["a control plane that predates the route (404)", () => json({ error: "NOT_FOUND" }, 404)], ["a failure (500)", () => json({ error: "X" }, 500)]])(
    "keeps today's line after %s, with no error text",
    async (_label, answer) => {
      mount(answer());
      const tile = await screen.findByRole("button", { name: /^People.*1 person/ });
      await waitFor(() => expect(tile.textContent).not.toMatch(/with a login|in the chats/));
      expect(screen.queryByRole("alert")).toBeNull();
    },
  );

  it("is not asked of a Telegram-minted session, whose tile stays locked", async () => {
    const calls = mount(roster, "telegram");
    await screen.findByText("Invites and organizers");
    expect(calls.some((path) => path.endsWith("/people"))).toBe(false);
  });
});

describe("the People panel", () => {
  it("lists each person with the site, Telegram and WhatsApp in words, secondary organizers on their own line, logins apart", async () => {
    mount(roster);
    fireEvent.click(await screen.findByRole("button", { name: /^People/ }));
    const panel = await screen.findByRole("dialog", { name: "People" });
    const travellers = within(within(panel).getByRole("list", { name: "Travellers" }));
    const dana = travellers.getByText(/^Dana · organizer/).closest("li")!;
    expect(dana).toHaveTextContent("On the site on");
    expect(dana).toHaveTextContent("Telegram: In the group");
    expect(dana).toHaveTextContent("WhatsApp: Unknown");
    const lee = travellers.getByText("Lee").closest("li")!;
    expect(lee).toHaveTextContent("Invited, not opened yet");
    expect(lee).toHaveTextContent("Telegram: Couldn't check");
    expect(lee).toHaveTextContent("WhatsApp: Connected privately");
    const avi = travellers.getByText("Avi").closest("li")!;
    expect(avi).toHaveTextContent("Hasn't logged in yet");
    expect(avi).toHaveTextContent("Telegram: Not linked");
    expect(within(panel).getByText(/Also organizing, not counted: Sami/)).toBeInTheDocument();
    expect(within(panel).getByText(/Logins not on the trip's list \(not counted\)/)).toBeInTheDocument();
    // Nothing in the panel says "No" about a person's chats: not knowing is never "no".
    expect(travellers.queryByText(/WhatsApp: No\b/)).toBeNull();
  });

  it("the fallback panel says these are people with a login and not the headcount", async () => {
    mount(accounts);
    fireEvent.click(await screen.findByRole("button", { name: /^People/ }));
    const panel = await screen.findByRole("dialog", { name: "People" });
    expect(await within(panel).findByText(/not the headcount/)).toBeInTheDocument();
    expect(within(panel).queryByRole("list", { name: "Travellers" })).toBeNull();
    expect(within(panel).getByRole("list", { name: "Logins" })).toHaveTextContent("Dana Owner · owner");
  });
});

describe("Linked by themselves · Release (x-telegram-identity-link)", () => {
  const link: SelfLinkStub = { id: "tpl_abc", username: "lee", name: "Lee", telegramFirstName: "Leo", telegramUsername: "leo_tg", linkedAt: "2026-12-06T10:00:00.000Z" };

  it("marks only the traveller who linked themselves, with the first name and handle and a Release control; nobody else", async () => {
    mount(roster, "full", [link]);
    fireEvent.click(await screen.findByRole("button", { name: /^People/ }));
    const panel = await screen.findByRole("dialog", { name: "People" });
    const travellers = within(within(panel).getByRole("list", { name: "Travellers" }));
    const lee = travellers.getByText("Lee").closest("li")!;
    expect(await within(lee).findByText(/Linked by themselves \(Leo @leo_tg\)/)).toBeInTheDocument();
    expect(within(lee).getByRole("button", { name: "Release" })).toBeInTheDocument();
    expect(travellers.getByText("Avi").closest("li")).not.toHaveTextContent("Linked by themselves");
    expect(travellers.getByText(/^Dana · organizer/).closest("li")).not.toHaveTextContent("Release");
  });

  it("a trip whose switch is off (the list answers 404) shows no such line and no error", async () => {
    mount(roster, "full", "off");
    fireEvent.click(await screen.findByRole("button", { name: /^People/ }));
    const panel = await screen.findByRole("dialog", { name: "People" });
    await within(panel).findByRole("list", { name: "Travellers" });
    expect(panel).not.toHaveTextContent("Linked by themselves");
    expect(within(panel).queryByRole("alert")).toBeNull();
  });

  it("Release asks first, says what it does, can be kept, and only 'Yes, release' sends the DELETE for that link", async () => {
    const calls = mount(roster, "full", [link]);
    fireEvent.click(await screen.findByRole("button", { name: /^People/ }));
    const panel = await screen.findByRole("dialog", { name: "People" });
    fireEvent.click(await within(panel).findByRole("button", { name: "Release" }));
    expect(within(panel).getByText(/will not be asked again on this trip/)).toBeInTheDocument();
    expect(calls.some((c) => c.startsWith("DELETE"))).toBe(false);
    fireEvent.click(within(panel).getByRole("button", { name: "Keep" }));
    expect(within(panel).queryByText(/will not be asked again/)).toBeNull();
    fireEvent.click(within(panel).getByRole("button", { name: "Release" }));
    fireEvent.click(within(panel).getByRole("button", { name: "Yes, release" }));
    await waitFor(() => expect(calls).toContain(`DELETE /v1/trips/${live.id}/telegram-identity-links/tpl_abc`));
  });
});

describe("the words", () => {
  it("the tile line and the site sentence", () => {
    expect(peopleTileLine({ ...roster, count: 1, onSite: 0, inChats: 0 })).toBe("1 person · 0 on the site · 0 in the chats");
    expect(siteSentence(site(new Date().toISOString()))).toBe("On the site today");
    expect(siteSentence(site(null, "invited"))).toBe("Invited, not opened yet");
    expect(siteSentence(site(null))).toBe("Hasn't logged in yet");
  });
});
