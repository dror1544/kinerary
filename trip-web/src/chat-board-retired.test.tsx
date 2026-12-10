/**
 * The old board steps aside for the chat (docs/specs/sprint-9/x-web-group-chat.md, slice S10, first half; D5, AC-36).
 *
 * With `web_chat` on, nothing sends a member to the async "Trip conversation" page any more: the menu entry and `#companion` open
 * the chat dock, and what lived on that page apart from the board (scheduled tasks, the Telegram group link, the binding command,
 * the latest group update) is on the organizer's own page. With the switch off nothing changes (the AC-3 row in
 * deep-link-app.test.tsx stays the proof for the address; the cases here pin the menu, the page and the organizer page).
 *
 * The whole App against a fetch stand-in that plays the chat and companion routes, recording every call so a test can say
 * "no board request was made". When the room cannot be read the dock draws nothing, so `#companion` and the menu entry fall back to
 * the board page rather than lead nowhere.
 */
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config, dayItems, renderTrip, stubTripFetch, todayContext, useJsdomBasics } from "./test/video-fixtures";

const TASKS = { available: true, scheduler_running: true, tasks: [{ id: "morning", label: { he: "עדכון בוקר", en: "Morning update" }, enabled: true, audience: "group", schedule: "0 8 * * *", timezone: "Europe/Paris", next_run: "2026-12-04T08:00:00+01:00" }] };

function serve(opts: { web_chat?: boolean; organizer?: boolean; groupUrl?: string | null; command?: string | null; update?: string | null } = {}) {
  const { web_chat = true, organizer = true, groupUrl = "https://t.me/+trip", command = "/group KIN-ABCDEFGH", update = "Meet at nine" } = opts;
  const calls: string[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const all = stubTripFetch(() => ({
    config: config(web_chat ? { web_chat: true } : undefined), today: todayContext(dayItems()), items: dayItems(),
    user: { username: "avi", name: "אבי", name_en: "Avi", is_organizer: organizer },
  }));
  const base = all.getMockImplementation()!;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://trip.test");
    if (url.pathname === "/api/events") return new Response(null, { status: 404 });
    if (url.pathname.startsWith("/api/chat/")) {
      if (url.pathname === "/api/chat/messages") return json({ messages: [], has_more: false, cursor: 0, unread: 0 });
      if (url.pathname === "/api/chat/changes") return json({ changes: [], has_more: false, cursor: 0, unread: 0 });
      if (url.pathname === "/api/chat/read") return json({ ok: true, unread: 0 });
      if (url.pathname === "/api/chat/organizer") return json({ items: [], companion: { status: "connected", last_pull_at: null } });
      return json({ error: "not stubbed" }, 404);
    }
    if (url.pathname.startsWith("/api/companion/")) {
      calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
      if (url.pathname === "/api/companion/conversation") {
        return json({ inbox_active: true, connection: groupUrl ? { group_url: groupUrl } : null, messages: [],
          latest_update: update ? { id: "u", author: "companion", text: update, kind: "group_update", reply_to: null, created_at: "2026-12-03T09:00:00Z" } : null });
      }
      if (url.pathname === "/api/companion/connection") return json({ binding_command: command, organizer_bot_username: "Kinerary_bot" });
      if (url.pathname === "/api/companion/tasks") return json(TASKS);
    }
    return base(input);
  }));
  return { calls, board: () => calls.filter((call) => call.includes("/api/companion/conversation")) };
}

beforeEach(() => { useJsdomBasics(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); window.location.hash = ""; });

const pageHeading = (name: string) => screen.findByRole("heading", { level: 1, name: `Colmar · ${name}` });
const chatPanel = () => screen.findByRole("dialog", { name: "Trip chat" });
const noChat = () => screen.queryByRole("dialog", { name: "Trip chat" });
const openMenu = async () => { fireEvent.click(await screen.findByRole("button", { name: "More" })); return screen.getByRole("dialog", { name: "Trip menu" }); };

describe("AC-36: with the switch on, #companion opens the chat", () => {
  it("a page opened on #companion shows the chat over the default tab, and never asks the board for anything", async () => {
    const server = serve();
    renderTrip({ hash: "#companion" });
    await chatPanel();
    await pageHeading("Today");
    expect(screen.queryByRole("heading", { name: "Your trip conversation" })).toBeNull();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(server.board()).toEqual([]);
  });

  it("the address followed while the page is open (a hash change) opens the chat and leaves the page where it was", async () => {
    const server = serve();
    renderTrip({ hash: "#bookings" });
    await pageHeading("Bookings");
    expect(noChat()).toBeNull();
    act(() => { window.location.hash = "#companion"; });
    await chatPanel();
    await pageHeading("Bookings");
    expect(server.board()).toEqual([]);
  });

  it("the chat can be closed and the same address followed again", async () => {
    serve();
    renderTrip({ hash: "#companion" });
    const panel = await chatPanel();
    fireEvent.click(within(panel).getByRole("button", { name: "Close chat" }));
    await waitFor(() => expect(noChat()).toBeNull());
    expect(window.location.hash).toBe("");
    act(() => { window.location.hash = "#companion"; });
    await chatPanel();
  });

  it("the menu entry opens the chat, closes the menu, and neither moves the page nor writes #companion", async () => {
    const server = serve();
    renderTrip();
    await pageHeading("Today");
    const menu = await openMenu();
    fireEvent.click(within(menu).getByRole("button", { name: "Trip conversation" }));
    await chatPanel();
    expect(screen.queryByRole("dialog", { name: "Trip menu" })).toBeNull();
    await pageHeading("Today");
    expect(window.location.hash).not.toBe("#companion");
    expect(server.board()).toEqual([]);
  });

  it("a member gets the same: the entry and the address open the chat", async () => {
    serve({ organizer: false });
    renderTrip({ hash: "#companion" });
    await chatPanel();
    expect(screen.queryByRole("heading", { name: "Your trip conversation" })).toBeNull();
  });
});

describe("a room that cannot be read: no dead ends, the board page opens as with the switch off", () => {
  // The dock draws nothing until the room's first page is in (ChatDock.tsx), so a link to it would lead nowhere.
  function failRoom(status: number, error = "boom") {
    const server = serve();
    const inner = vi.mocked(fetch).getMockImplementation()!;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      new URL(String(input), "http://trip.test").pathname === "/api/chat/messages"
        ? new Response(JSON.stringify({ error }), { status, headers: { "content-type": "application/json" } })
        : inner(input, init)));
    return server;
  }

  it("feature_off from the room: #companion opens the board page, and there is no chat", async () => {
    const server = failRoom(409, "feature_off");
    renderTrip({ hash: "#companion" });
    expect(await screen.findByRole("heading", { name: "Your trip conversation" })).toBeInTheDocument();
    await pageHeading("Trip conversation");
    await waitFor(() => expect(server.board().length).toBeGreaterThan(0));
    expect(noChat()).toBeNull();
  });

  it("a room that fails to load (500, after the dock's own retries): held on Today, then the board page", async () => {
    const server = failRoom(500);
    renderTrip({ hash: "#companion" });
    await pageHeading("Today"); // held while the dock is still trying: nothing is asked of the board yet
    expect(server.board()).toEqual([]);
    expect(await screen.findByRole("heading", { name: "Your trip conversation" }, { timeout: 8000 })).toBeInTheDocument();
    expect(noChat()).toBeNull();
    await waitFor(() => expect(server.board().length).toBeGreaterThan(0));
  }, 15000);

  it("the menu entry opens the board page too", async () => {
    failRoom(409, "feature_off");
    renderTrip();
    await pageHeading("Today");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); }); // the room has answered
    const menu = await openMenu();
    fireEvent.click(within(menu).getByRole("button", { name: "Trip conversation" }));
    expect(await screen.findByRole("heading", { name: "Your trip conversation" })).toBeInTheDocument();
    expect(window.location.hash).toBe("#companion");
    expect(noChat()).toBeNull();
  });
});

describe("AC-36: scheduled tasks, the group link and the binding command are on the organizer's page", () => {
  async function organizerPage() {
    renderTrip();
    await pageHeading("Today");
    const menu = await openMenu();
    fireEvent.click(within(menu).getByRole("button", { name: "Organizer settings" }));
    await pageHeading("Organizer settings");
    // The fixture's status name is "Victor": the page names the bot the chat names (D12).
    return screen.findByRole("region", { name: "Victor and Telegram" });
  }

  it("shows tasks, the group link, the private chat link, the binding command and the latest group update", async () => {
    serve();
    const section = await organizerPage();
    await within(section).findByText("Meet at nine");
    expect(within(section).getByRole("link", { name: "Group link" })).toHaveAttribute("href", "https://t.me/+trip");
    expect(within(section).getByRole("link", { name: "Private chat with Victor" })).toHaveAttribute("href", "https://t.me/Kinerary_bot");
    await waitFor(() => expect(within(section).getByRole("button", { name: "Copy command" })).toBeEnabled());
    fireEvent.click(within(section).getByRole("button", { name: "Victor settings" }));
    await within(section).findByRole("switch", { name: "Morning update" });
  });

  it("copies the binding command, fetched fresh, and says so", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    serve();
    const section = await organizerPage();
    await waitFor(() => expect(within(section).getByRole("button", { name: "Copy command" })).toBeEnabled());
    fireEvent.click(within(section).getByRole("button", { name: "Copy command" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("/group KIN-ABCDEFGH"));
    expect(await within(section).findByText("Copied. Paste it into the trip’s Telegram group.")).toBeInTheDocument();
  });

  it("says plainly when no group is connected and no command is active, instead of showing dead buttons as if they worked", async () => {
    serve({ groupUrl: null, command: null, update: null });
    const section = await organizerPage();
    await within(section).findByText("No Telegram group is connected to this trip yet.");
    expect(within(section).queryByRole("link", { name: "Group link" })).toBeNull();
    expect(within(section).getByRole("button", { name: "Copy command" })).toBeDisabled();
    expect(within(section).getByText("/group")).toBeInTheDocument();
  });

  it("the board itself is not on that page: no message box, no question form", async () => {
    serve();
    const section = await organizerPage();
    await within(section).findByText("Meet at nine");
    expect(within(section).queryByRole("textbox")).toBeNull();
    expect(within(section).queryByRole("button", { name: "Send to companion" })).toBeNull();
  });

  it("reads in Hebrew when the page does", async () => {
    localStorage.setItem("tripLang", "he");
    serve();
    renderTrip();
    fireEvent.click(await screen.findByRole("button", { name: "עוד" }));
    fireEvent.click(await screen.findByRole("button", { name: "הגדרות מארגן" }));
    const section = await screen.findByRole("region", { name: "Victor וטלגרם" });
    expect(await within(section).findByRole("link", { name: "קישור לקבוצה" })).toHaveAttribute("href", "https://t.me/+trip");
  });
});

describe("with the switch off nothing changes", () => {
  it("the menu entry opens the board page, which asks the board for its messages; there is no chat", async () => {
    const server = serve({ web_chat: false });
    renderTrip();
    await pageHeading("Today");
    const menu = await openMenu();
    fireEvent.click(within(menu).getByRole("button", { name: "Trip conversation" }));
    await pageHeading("Trip conversation");
    expect(await screen.findByRole("heading", { name: "Your trip conversation" })).toBeInTheDocument();
    await waitFor(() => expect(server.board().length).toBeGreaterThan(0));
    expect(window.location.hash).toBe("#companion");
    expect(noChat()).toBeNull();
    expect(screen.queryByRole("button", { name: /^Trip chat/ })).toBeNull();
  });

  it("the organizer's page has no companion section and asks for no companion route", async () => {
    const server = serve({ web_chat: false });
    renderTrip();
    await pageHeading("Today");
    const menu = await openMenu();
    fireEvent.click(within(menu).getByRole("button", { name: "Organizer settings" }));
    await pageHeading("Organizer settings");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(screen.queryByRole("region", { name: "Companion and Telegram" })).toBeNull();
    expect(server.calls).toEqual([]);
  });
});
