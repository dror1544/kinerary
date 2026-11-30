/**
 * The organizer dashboard's new look (docs/specs/sprint-9/x-dashboard-user-pages.md, S1), AC-1 to AC-4 and AC-R1 to AC-R4.
 * Nothing here edits an existing test: the old page's own tests keep running unchanged and are the evidence for AC-R1 and AC-R3.
 * (AC-5, 375 px, is the Playwright spec web/e2e/dashboard-v2.spec.ts.)
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../App";

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
afterEach(() => vi.unstubAllGlobals());

const tomorrow = () => new Date(Date.now() + 15 * 60_000).toISOString();
const link = { id: "otl_0123456789abcdef", via: "interview_link", linkedAt: "2026-10-03T10:00:00.000Z", firstSignedInAt: null, lastSignedInAt: null };
const done = { planId: "plan_1", planStatus: "approved", jobState: "succeeded", releaseId: "rel_1", digest: "abc", safeErrorCode: null };
const live = {
  id: "trip_alsace0001", title: "Alsace Christmas markets", destination: "Colmar", startDate: "2026-12-02", endDate: "2026-12-06", tripType: "couple",
  lifecycleState: "ready_private", nextAction: "open_trip", interview: { sessionId: "sess_1", state: "confirmed" }, provisioning: done, runtimeReady: true,
  invites: [{ id: "inv_1", displayName: "Tal", runtimeUsername: "tal", status: "unused", expiresAt: "2026-12-09T00:00:00.000Z" }],
  members: [
    { id: "memb_1", displayName: "Dana", role: "owner", runtimeUsername: null, you: true, removable: false },
    { id: "memb_2", displayName: "Noa", role: "member", runtimeUsername: "noa", you: false, removable: true },
  ],
  secondaryOrganizers: [{ id: "so_1", name: "Sec", username: "sec", joinedAt: "2026-11-01T00:00:00.000Z" }],
  telegram: { links: [link], groups: { owner: true } },
  whatsapp: { number: "15550100123", owner: true },
  permissions: { role: "owner", dashboard: true, runtime: true, invite: true, requestProvisioning: true },
  ui: { dashboardV2: true },
};
const draft = { ...live, id: "trip_japan00001", title: "Japan in spring", destination: "Tokyo, Kyoto", lifecycleState: "draft", nextAction: "continue_interview", interview: null, provisioning: null, runtimeReady: false, telegram: { links: [] }, whatsapp: undefined, invites: [], members: [], secondaryOrganizers: [] };

type Handler = (path: string, init?: RequestInit) => Response | undefined;
function mount(route: string, opts: { me?: Record<string, unknown>; trip?: Record<string, unknown>; trips?: Record<string, unknown>[]; handler?: Handler } = {}) {
  const calls: Array<{ method: string; path: string }> = [];
  const trip = opts.trip ?? live;
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method || "GET";
    calls.push({ method, path });
    const custom = opts.handler?.(path, init);
    if (custom) return custom;
    if (path === "/v1/me") return json({ id: "user_1", displayName: "Dana", scope: "full", ...opts.me });
    if (path === "/v1/trips") return json({ trips: opts.trips ?? [trip] });
    if (path === `/v1/trips/${String(trip.id)}`) return json(trip);
    if (path.endsWith("/telegram-groups") && method === "GET") return json({ groups: [{ bindingId: "tcb_group1", name: "Colmar trip", connectedAt: "2026-11-01T10:00:00.000Z" }] });
    if (path.endsWith("/whatsapp-connections") && method === "GET") return json({ connections: [{ bindingId: "tcb_wa1", kind: "group", name: "Family", via: "group_code", connectedAt: "2026-11-02T10:00:00.000Z" }] });
    if (path.endsWith("/photo-library") && method === "GET") return json({ syncEnabled: true, switchEnabled: true, library: { id: "pc_1", service: "immich", serverHost: "photos.example.net" } });
    if (path.endsWith("/telegram-link")) return json({ deepLink: "https://t.me/example_bot?start=abc", expiresAt: tomorrow() }, 201);
    if (path.endsWith("/telegram-group-link")) return json({ link: "https://t.me/example_bot?startgroup=abc&admin=pin_messages", expiresAt: tomorrow() }, 201);
    if (path.endsWith("/secondary-organizer-link")) return json({ deepLink: "https://t.me/example_bot?start=org", expiresAt: tomorrow() }, 201);
    if (path.endsWith("/whatsapp-codes")) return json({ link: "https://wa.me/15550100123?text=KWA-ABCDEFGH", expiresAt: tomorrow() }, 201);
    if (path === "/v1/photo-connections") return json({ connections: [] });
    if (method === "DELETE") return json({ status: "ok" });
    return json({ error: "NOT_FOUND" }, 404);
  }));
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}><MemoryRouter initialEntries={[route]}><App /></MemoryRouter></QueryClientProvider>);
  return calls;
}
const tile = (name: RegExp) => screen.getByRole("button", { name });
const SIX = [
  /Signed in with Telegram: to link another Telegram account/, /Signed in with Telegram: to connect WhatsApp/, /Signed in with Telegram: to connect a photo library/,
  /Signed in with Telegram: to remove people/, /Signed in with Telegram: to add or remove an organizer/, /Signed in with Telegram: to invite or remove people/,
];

describe("the trip page (switch dashboard_v2)", () => {
  it("AC-R2 / AC-2: with the switch on a live trip shows the new layout: one 'Setup complete' line and a tile per connection", async () => {
    mount(`/trips/${live.id}/setup`);
    expect(await screen.findByRole("heading", { level: 1, name: "Alsace Christmas markets" })).toBeInTheDocument();
    expect(screen.getByText("Setup complete")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Setup progress" })).toBeNull();
    expect(screen.getByText(/Colmar · Dec 2 – 6, 2026 · Couple/)).toBeInTheDocument();
    expect(screen.getByText("Live")).toBeInTheDocument();
    for (const name of [/^Telegram/, /^WhatsApp/, /^People/]) expect(tile(name)).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: /^Immich/ })).toBeInTheDocument();
    // today's page is not drawn beside it
    expect(screen.queryByText("Trip setup")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Site invitations" })).toBeNull();
    // "Show steps" brings the four steps back
    fireEvent.click(screen.getByRole("button", { name: "Show steps" }));
    expect(screen.getByRole("heading", { name: "Setup progress" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Hide steps" }));
    expect(screen.queryByRole("heading", { name: "Setup progress" })).toBeNull();
  });

  it("a trip before ready_private keeps its four steps on screen and no 'Setup complete' line", async () => {
    mount(`/trips/${draft.id}/setup`, { trip: draft });
    expect(await screen.findByRole("heading", { name: "Setup progress" })).toBeInTheDocument();
    expect(screen.queryByText("Setup complete")).toBeNull();
    expect(screen.getByRole("button", { name: "Prepare Telegram interview" })).toBeInTheDocument();
    expect(screen.getByText("Interview · step 1 of 4")).toBeInTheDocument();
  });

  it.each([
    ["the switch is off", { ...live, ui: { dashboardV2: false } }],
    ["the payload has no ui (a member, an older server)", (() => { const { ui: _ui, ...rest } = live; return rest; })()],
    ["the ui is malformed (AC-R4)", { ...live, ui: { dashboardV2: "yes" } }],
    ["the ui is the wrong type (AC-R4)", { ...live, ui: "on" }],
  ])("AC-R1 / AC-R4: when %s, today's page renders and the trip still loads", async (_label, trip) => {
    mount(`/trips/${live.id}/setup`, { trip });
    expect(await screen.findByText("Trip setup")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Setup progress" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Site invitations" })).toBeInTheDocument();
    expect(screen.queryByText("Setup complete")).toBeNull();
    expect(screen.queryByRole("button", { name: /^People/ })).toBeNull();
  });

  it("AC-2: a tile opens its panel on click, focus moves in, Escape closes it and focus goes back to the tile", async () => {
    mount(`/trips/${live.id}/setup`);
    const telegram = await screen.findByRole("button", { name: /^Telegram/ });
    fireEvent.click(telegram);
    const dialog = await screen.findByRole("dialog", { name: "Telegram" });
    expect(dialog).toHaveFocus();
    expect(dialog).toContainElement(await screen.findByRole("button", { name: /Unlink Telegram · linked/ }));
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(telegram).toHaveFocus();
  });

  it("AC-2: the Close button closes it, and a click on the dimmed page too", async () => {
    mount(`/trips/${live.id}/setup`);
    const people = await screen.findByRole("button", { name: /^People/ });
    fireEvent.click(people);
    fireEvent.click(within(await screen.findByRole("dialog", { name: "People" })).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(people).toHaveFocus();
    fireEvent.click(people);
    await screen.findByRole("dialog", { name: "People" });
    fireEvent.click(document.querySelector(".side-panel-backdrop")!);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("a panel's content mounts only while it is open: no connect code is asked for on page load, one when WhatsApp opens", async () => {
    const calls = mount(`/trips/${live.id}/setup`, { trip: { ...live, telegram: { links: [], groups: { owner: true } } } });
    const whatsapp = await screen.findByRole("button", { name: /^WhatsApp/ });
    await screen.findByRole("button", { name: /^Telegram/ });
    expect(calls.filter((call) => call.method === "POST" && /telegram-link|whatsapp-codes/.test(call.path))).toHaveLength(0);
    fireEvent.click(whatsapp);
    expect(await screen.findByRole("link", { name: "Link WhatsApp" })).toHaveAttribute("href", expect.stringContaining("https://wa.me/"));
    expect(calls.filter((call) => call.method === "POST" && /whatsapp-codes/.test(call.path))).toHaveLength(1);
  });

  it("explanations sit behind the (i): hidden until it is pressed, and the (i) is not drawn where a panel has none", async () => {
    mount(`/trips/${live.id}/setup`);
    fireEvent.click(await screen.findByRole("button", { name: /^Telegram/ }));
    const dialog = await screen.findByRole("dialog", { name: "Telegram" });
    await within(dialog).findByRole("button", { name: /Unlink Telegram · linked/ });
    expect(within(dialog).queryByText("Talk to the trip's companion on Telegram.")).toBeNull();
    const info = within(dialog).getByRole("button", { name: "How this works" });
    expect(info).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(info);
    expect(info).toHaveAttribute("aria-expanded", "true");
    expect(within(dialog).getByText("Talk to the trip's companion on Telegram.")).toBeInTheDocument();
    expect(within(dialog).getByText(/Link Telegram sets your main Telegram account/)).toBeInTheDocument();
    fireEvent.click(info);
    expect(within(dialog).queryByText("Talk to the trip's companion on Telegram.")).toBeNull();
  });

  it("AC-4: unlinking a Telegram account still asks first, with today's consequence sentence, then sends one request", async () => {
    const calls = mount(`/trips/${live.id}/setup`);
    fireEvent.click(await screen.findByRole("button", { name: /^Telegram/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Unlink Telegram · linked/ }));
    const ask = await screen.findByRole("group", { name: "Confirm unlink" });
    expect(ask).toHaveTextContent(/Unlink this Telegram account \(linked .*\)\? It will stop opening this trip, and it will disappear from the bot's trip list\./);
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    fireEvent.click(within(ask).getByRole("button", { name: "Confirm unlink" }));
    await waitFor(() => expect(calls).toContainEqual({ method: "DELETE", path: `/v1/account/telegram-links/${link.id}` }));
  });

  it("AC-4: unlinking a Telegram group keeps its consequence sentence visible, with and without the (i)", async () => {
    const calls = mount(`/trips/${live.id}/setup`);
    fireEvent.click(await screen.findByRole("button", { name: /^Telegram/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Unlink Telegram group/ }));
    expect(await screen.findByRole("group", { name: "Confirm unlink" })).toHaveTextContent("The companion leaves the group quietly and posts nothing there. You can add it again from this page.");
    // the standing consequence line is not an explanation, so it is not behind the (i)
    expect(screen.getByText("Unlinking a group makes the companion leave it quietly: nothing is posted there.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Confirm unlink" }));
    await waitFor(() => expect(calls).toContainEqual({ method: "DELETE", path: `/v1/trips/${live.id}/telegram-groups/tcb_group1` }));
  });

  it("AC-4: unlinking a WhatsApp chat asks first with today's sentence", async () => {
    const calls = mount(`/trips/${live.id}/setup`);
    fireEvent.click(await screen.findByRole("button", { name: /^WhatsApp/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Unlink WhatsApp · linked/ }));
    expect(await screen.findByRole("group", { name: "Confirm unlink" })).toHaveTextContent("Unlink this WhatsApp group (connected");
    expect(screen.getByRole("group", { name: "Confirm unlink" })).toHaveTextContent("Nothing is sent to it, and anyone still in the group can connect again by messaging the number.");
    fireEvent.click(screen.getByRole("button", { name: "Confirm unlink" }));
    await waitFor(() => expect(calls).toContainEqual({ method: "DELETE", path: `/v1/trips/${live.id}/whatsapp-connections/tcb_wa1` }));
  });

  it("AC-4: People holds the invitations, the members and the other organizers under one panel; removing asks first and the warnings stay visible", async () => {
    const calls = mount(`/trips/${live.id}/setup`);
    fireEvent.click(await screen.findByRole("button", { name: /^People/ }));
    const dialog = await screen.findByRole("dialog", { name: "People" });
    expect(within(dialog).getByRole("heading", { name: "Site invitations" })).toBeInTheDocument();
    expect(within(dialog).getByRole("heading", { name: "People on this trip" })).toBeInTheDocument();
    expect(within(dialog).getByRole("heading", { name: "Other organizers" })).toBeInTheDocument();
    // consequence sentences are visible without pressing the (i)
    expect(within(dialog).getByText("Removing someone ends their access: their trip password, their sign-ins and the invitation they used.")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    expect(within(dialog).getByRole("button", { name: "Confirm remove" })).toBeInTheDocument();
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm remove" }));
    await waitFor(() => expect(calls).toContainEqual({ method: "DELETE", path: `/v1/trips/${live.id}/members/memb_2` }));
    // adding an organizer: the warning that whoever opens the link becomes an organizer is shown with the link, never behind the (i)
    fireEvent.click(within(dialog).getByRole("button", { name: "Add an organizer" }));
    expect(await within(dialog).findByText(/Whoever opens it in Telegram becomes an organizer of this trip/)).toBeInTheDocument();
    // its explanation, on the other hand, is behind the (i)
    expect(within(dialog).queryByText(/Add someone who helps organize this trip/)).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "How this works" }));
    expect(within(dialog).getByText(/Add someone who helps organize this trip/)).toBeInTheDocument();
  });

  it("AC-3 (paired): a Telegram-scoped session sees today's six sentences with the switch off, and ONE banner, Locked tiles and none of the six with it on", async () => {
    const scopedOwner = { ...live, whatsapp: { number: "15550100123", owner: true } };
    // switch off: the six sentences are there to be removed (so the grep below cannot pass vacuously)
    mount(`/trips/${live.id}/setup`, { me: { scope: "telegram" }, trip: { ...scopedOwner, ui: { dashboardV2: false } } });
    await screen.findByText("Trip setup");
    await waitFor(() => { for (const sentence of SIX.filter((s) => !/photo library/.test(String(s)))) expect(screen.getAllByText(sentence).length).toBeGreaterThan(0); });
    expect(screen.getByText(/Signed in with Telegram: to change this trip's photo library setting/)).toBeInTheDocument();
    document.body.innerHTML = "";
    vi.unstubAllGlobals();

    // switch on
    mount(`/trips/${live.id}/setup`, { me: { scope: "telegram" }, trip: scopedOwner });
    await screen.findByRole("heading", { level: 1, name: "Alsace Christmas markets" });
    const text = () => document.body.textContent ?? "";
    await waitFor(() => expect(screen.getAllByText("Locked").length).toBeGreaterThanOrEqual(3));
    expect(screen.getAllByRole("status").filter((el) => /signed in with Telegram, so you see only the trips linked/.test(el.textContent ?? ""))).toHaveLength(1);
    expect(screen.getAllByRole("link", { name: /Sign in with password/ })).toHaveLength(1);
    for (const sentence of SIX) expect(text()).not.toMatch(sentence);
    expect(text()).not.toMatch(/Signed in with Telegram:/);
    expect(text()).not.toMatch(/sign in with your password/i);
    // the locked tiles are not buttons
    expect(screen.queryByRole("button", { name: /^People/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^WhatsApp/ })).toBeNull();
    // the Telegram tile stays open: a scoped session can still Unlink the account it signed in with
    fireEvent.click(screen.getByRole("button", { name: /^Telegram/ }));
    const dialog = await screen.findByRole("dialog", { name: "Telegram" });
    await within(dialog).findByRole("button", { name: /Unlink Telegram · linked/ });
    expect(within(dialog).queryByRole("link", { name: "Link Telegram" })).toBeNull();
    expect(dialog.textContent).not.toMatch(/Signed in with Telegram/);
  });

  it("a scoped session's setup steps do not repeat the sentence either (the seventh one, in the interview step)", async () => {
    const scopedDraft = { ...draft, ui: { dashboardV2: true } };
    mount(`/trips/${draft.id}/setup`, { me: { scope: "telegram" }, trip: scopedDraft });
    await screen.findByRole("heading", { name: "Setup progress" });
    expect(document.body.textContent).not.toMatch(/to prepare or replace an interview link/);
    expect(screen.getAllByRole("link", { name: /Sign in with password/ })).toHaveLength(1);
  });

  it("Photos: the tile reads the trip's setting and opens today's switch; a deployment without a photo library shows no tile", async () => {
    mount(`/trips/${live.id}/setup`);
    fireEvent.click(await screen.findByRole("button", { name: /^Immich/ }));
    const dialog = await screen.findByRole("dialog", { name: "Photos" });
    expect(await within(dialog).findByRole("switch")).toBeChecked();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
    mount(`/trips/${live.id}/setup`, { handler: (path) => path.endsWith("/photo-library") ? json({ error: "photo_library_not_configured" }, 503) : undefined });
    await screen.findByRole("button", { name: /^Telegram/ });
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Immich/ })).toBeNull());
    expect(screen.queryByText("Photos")).toBeNull();
  });

  it("Photos: a trip whose photo_library switch is off still has a tile that opens, and the panel says so, as today's card does", async () => {
    mount(`/trips/${live.id}/setup`, { handler: (path, init) => path.endsWith("/photo-library") && (init?.method || "GET") === "GET" ? json({ syncEnabled: false, switchEnabled: false, library: null }) : undefined });
    const photos = await screen.findByRole("button", { name: /^Photos/ });
    expect(photos).toHaveTextContent("Not available yet");
    fireEvent.click(photos);
    const dialog = await screen.findByRole("dialog", { name: "Photos" });
    expect(await within(dialog).findByText(/Copying photos to a photo library is not turned on for this trip yet/)).toBeInTheDocument();
    expect(within(dialog).getByRole("switch")).toBeDisabled();
  });

  it("WhatsApp: no tile at all unless the server sent the section", async () => {
    mount(`/trips/${live.id}/setup`, { trip: { ...live, whatsapp: undefined } });
    await screen.findByRole("button", { name: /^Telegram/ });
    expect(screen.queryByRole("button", { name: /^WhatsApp/ })).toBeNull();
    expect(screen.queryByText("WhatsApp")).toBeNull();
  });
});

describe("My trips (config web.dashboard_v2)", () => {
  const ended = { ...live, id: "trip_lisbon0001", title: "Lisbon long weekend", destination: "Lisbon", startDate: "2026-10-09", endDate: "2026-10-12", lifecycleState: "completed", nextAction: "view_trip", telegram: { links: [] }, whatsapp: undefined };
  const building = { ...draft, id: "trip_building01", title: "Greek islands", destination: "Naxos", lifecycleState: "provisioning", nextAction: "track_provisioning", interview: { sessionId: "s", state: "confirmed" }, provisioning: { ...done, planStatus: "approved", jobState: "running" } };
  const all = [live, draft, building, ended];

  it("AC-1: each trip is one row with exactly one status pill and one action, and the services card lists the account's services with their state", async () => {
    mount("/trips", { me: { ui: { dashboardV2: true } }, trips: all });
    await screen.findByRole("heading", { level: 1, name: "My trips" });
    const rows = await screen.findAllByRole("listitem");
    expect(rows).toHaveLength(4);
    const expected: Record<string, { pill: string; action: string }> = {
      "Alsace Christmas markets": { pill: "Live", action: "Open trip" },
      "Japan in spring": { pill: "Interview · step 1 of 4", action: "Continue interview" },
      "Greek islands": { pill: "Setup · step 4 of 4", action: "Track provisioning" },
      "Lisbon long weekend": { pill: "Ended", action: "Open trip" },
    };
    for (const row of rows) {
      const title = row.querySelector(".v2-row-title")!.textContent!;
      expect(row.querySelectorAll(".state-pill")).toHaveLength(1);
      expect(row.querySelector(".state-pill")!.textContent).toBe(expected[title]!.pill);
      const actions = row.querySelectorAll(".v2-row-action");
      expect(actions).toHaveLength(1);
      expect(actions[0]!.textContent).toBe(expected[title]!.action);
    }
    // the chat icons of today's card, with their menus
    expect(screen.getByRole("button", { name: "Telegram options for Alsace Christmas markets" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "WhatsApp options for Alsace Christmas markets" })).toBeInTheDocument();
    // the services card
    const services = screen.getByRole("complementary", { name: "Your services" });
    expect(within(services).getByText("Telegram")).toBeInTheDocument();
    expect(within(services).getByText("Linked on 1 of 4 trips")).toBeInTheDocument();
    expect(await within(services).findByText("Not connected")).toBeInTheDocument();
    expect(within(services).getByText("Google Photos")).toBeInTheDocument();
    expect(within(services).getByText("Soon")).toBeInTheDocument();
    expect(screen.getByText("1 coming up · 2 being planned · 1 past")).toBeInTheDocument();
    // today's cards and its inline photo section are not drawn
    expect(screen.queryByText("Personal space")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Photo library" })).toBeNull();
  });

  it("the account's photo library is in the services card's panel, unchanged: its heading, its Connect button and its explanation behind the (i)", async () => {
    mount("/trips", { me: { ui: { dashboardV2: true } }, trips: [live] });
    fireEvent.click(await screen.findByRole("button", { name: /^Immich/ }));
    const dialog = await screen.findByRole("dialog", { name: "Photo library" });
    expect(await within(dialog).findByRole("button", { name: "Connect Immich" })).toBeInTheDocument();
    expect(within(dialog).queryByText(/Connect your own photo library and Kinerary adds your trips' photos/)).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "How this works" }));
    expect(within(dialog).getByText(/Connect your own photo library and Kinerary adds your trips' photos/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("a connection that needs reconnecting is a tile that needs attention", async () => {
    mount("/trips", {
      me: { ui: { dashboardV2: true } }, trips: [live],
      handler: (path) => path === "/v1/photo-connections" ? json({ connections: [{ id: "pc_1", service: "immich", serverUrl: "https://photos.example.net", publicUrl: null, state: "needs_reconnect", isDefault: true, lastCheckedAt: null, lastErrorCode: null }] }) : undefined,
    });
    const immich = await screen.findByRole("button", { name: /^Immich/ });
    expect(immich).toHaveTextContent("Key no longer accepted · photos are safe");
    expect(immich).toHaveTextContent("Reconnect");
  });

  it.each([
    ["web.dashboard_v2 is false", { ui: { dashboardV2: false } }],
    ["the payload has no ui (an older server)", {}],
    ["the ui is malformed (AC-R4)", { ui: { dashboardV2: 1 } }],
  ])("AC-R3 / AC-R4: when %s, My trips is today's page", async (_label, me) => {
    mount("/trips", { me, trips: all });
    expect(await screen.findByText("Personal space")).toBeInTheDocument();
    expect(await screen.findByRole("link", { name: "Plan a new trip" })).toBeInTheDocument();
    expect(screen.queryByRole("complementary", { name: "Your services" })).toBeNull();
    expect(document.querySelector(".v2-row")).toBeNull();
  });

  it("AC-3 (paired): a Telegram-scoped My trips has ONE banner, no photo-library sentence, a Locked tile and no new-trip button; with the switch off the sentence is there", async () => {
    mount("/trips", { me: { scope: "telegram", ui: { dashboardV2: false } }, trips: [live] });
    expect(await screen.findByText(/Signed in with Telegram: to connect a photo library/)).toBeInTheDocument();
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
    mount("/trips", { me: { scope: "telegram", ui: { dashboardV2: true } }, trips: [live] });
    await screen.findByRole("heading", { level: 1, name: "My trips" });
    expect(await screen.findByText("Locked")).toBeInTheDocument();
    expect(screen.getAllByRole("status").filter((el) => /signed in with Telegram, so you see only the trips linked/.test(el.textContent ?? ""))).toHaveLength(1);
    expect(document.body.textContent).not.toMatch(/Signed in with Telegram:/);
    expect(screen.queryByRole("link", { name: "Plan a new trip" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Immich/ })).toBeNull();
  });

  it("the empty states say what they said before", async () => {
    mount("/trips", { me: { ui: { dashboardV2: true } }, trips: [] });
    expect(await screen.findByRole("heading", { name: "Your first trip starts here." })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Create a trip" })).toBeInTheDocument();
  });
});
