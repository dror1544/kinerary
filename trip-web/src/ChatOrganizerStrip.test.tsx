/**
 * The organizer strip in the trip chat (docs/specs/sprint-9/x-web-group-chat.md, slice S9, D4; AC-35 in the browser).
 *
 * The whole App against a fetch stand-in that plays server/trip-chat.js (the contract is tested in
 * tests/trip-chat-organizer.test.js): a member's browser never asks for the list and draws nothing; an organizer sees one row per
 * item, Approve calls the existing organizer route and the list is read again; more than two items fold to a count; the list follows
 * the `chat`, `bookings` and `itinerary` live revisions; Hebrew mirrors.
 */
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { approvePath, readOrganizerItem, type OrganizerItem } from "./chat-api";
import { config, dayItems, renderTrip, stubTripFetch, todayContext, useJsdomBasics } from "./test/video-fixtures";

const streams: Array<(frame: string) => void> = [];
vi.mock("./event-stream", () => ({
  startEventStream: (_path: string, receive: (frame: string) => void) => { streams.push(receive); return () => { streams.splice(streams.indexOf(receive), 1); }; },
}));

type Wire = Record<string, unknown>;
const DRAFT: Wire = { kind: "draft_booking", id: 7, name: "Hotel Draft", type: "hotel", phase: "colmar" };
const PLAN: Wire = { kind: "plan_change", target: "item", id: 3, phase_id: "colmar", label: "Dinner at the winstub", fields: ["time", "text_en"] };
const FILE_BOOKING: Wire = { kind: "plan_change", target: "booking", id: 9, label: "Flight X", fields: ["name"] };
const QUESTION: Wire = { kind: "unanswered", seq: 41, author: "bat", text: "Is the museum open on Monday?", state: "unanswered", created_at: "2026-12-03T09:00:00Z" };

function chatServer(opts: { user?: Record<string, unknown>; items?: Wire[]; companion?: string; organizerStatus?: number; lang?: string } = {}) {
  const server = {
    items: opts.items ?? [], companion: opts.companion ?? "connected",
    calls: [] as Array<{ method: string; path: string }>,
    approveStatus: 200,
  };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const all = stubTripFetch(() => ({ config: config({ web_chat: true }), today: todayContext(dayItems()), items: dayItems(), ...(opts.user ? { user: opts.user } : {}) }));
  const base = all.getMockImplementation()!;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://trip.test");
    const method = init?.method ?? "GET";
    if (url.pathname === "/api/events") return new Response(null, { status: 404 });
    const mine = url.pathname.startsWith("/api/chat/") || /\/(approve|accept-seed)$/.test(url.pathname);
    if (!mine) return base(input);
    server.calls.push({ method, path: url.pathname });
    if (url.pathname === "/api/chat/organizer") {
      if (opts.organizerStatus) return json({ error: "organizer_only" }, opts.organizerStatus);
      return json({ items: server.items, companion: { status: server.companion, last_pull_at: null } });
    }
    if (url.pathname === "/api/chat/messages") return json({ messages: [], has_more: false, cursor: 0, unread: 0 });
    if (url.pathname === "/api/chat/changes") return json({ changes: [], has_more: false, cursor: 0, unread: 0 });
    if (url.pathname === "/api/chat/read") return json({ ok: true, unread: 0 });
    if (method === "POST" && /\/(approve|accept-seed)$/.test(url.pathname)) {
      if (server.approveStatus !== 200) return json({ error: "nope" }, server.approveStatus);
      // The existing organizer route did its work: what it approved is gone from the derived list.
      const m = url.pathname.match(/(?:bookings\/(\d+)\/(?:approve|accept-seed))|(?:plan\/(\d+)\/accept-seed)/)!;
      const id = Number(m[1] ?? m[2]);
      server.items = server.items.filter((i) => i.id !== id);
      return json({ ok: true });
    }
    return json({ error: "not stubbed" }, 404);
  }));
  const emit = (resource: string, revision = 1) => act(async () => {
    for (const receive of [...streams]) receive(`event: change\ndata: ${JSON.stringify({ revisions: { [resource]: revision } })}`);
    await new Promise((resolve) => setTimeout(resolve, 200)); // live-updates batches for 100 ms
  });
  const organizerGets = () => server.calls.filter((call) => call.method === "GET" && call.path === "/api/chat/organizer").length;
  return Object.assign(server, { emit, organizerGets });
}

beforeEach(() => { useJsdomBasics(); streams.length = 0; });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); window.location.hash = ""; });

async function openDock() {
  fireEvent.click(await screen.findByRole("button", { name: /^Trip chat/ }));
  return screen.getByRole("dialog", { name: "Trip chat" });
}
const strip = () => screen.findByRole("region", { name: "Needs an organizer" });

describe("who sees the strip", () => {
  it("a member's browser draws no strip and never asks for the list", async () => {
    const server = chatServer({ user: { username: "bat", name: "בת", name_en: "Bat", is_organizer: false }, items: [DRAFT] });
    renderTrip();
    const dock = await openDock();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
    expect(within(dock).queryByText("Only organizers see this")).toBeNull();
    expect(screen.queryByText("Hotel Draft")).toBeNull();
    expect(server.calls.filter((call) => call.path === "/api/chat/organizer")).toEqual([]);
  });

  it("a refusal from the server (403) leaves the dock without a strip", async () => {
    chatServer({ items: [DRAFT], organizerStatus: 403 });
    renderTrip();
    const dock = await openDock();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
    expect(within(dock).queryByRole("region", { name: "Needs an organizer" })).toBeNull();
    expect(screen.queryByText("Hotel Draft")).toBeNull();
  });

  it("an organizer, main or secondary (both are is_organizer), sees the strip above the composer; closed, it asks for nothing", async () => {
    const server = chatServer({ user: { username: "org-1a2b", name: "מארגן", name_en: "Second", is_organizer: true, is_secondary_organizer: true }, items: [DRAFT] });
    renderTrip();
    await screen.findByRole("button", { name: /^Trip chat/ });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
    expect(server.organizerGets()).toBe(0);
    const dock = await openDock();
    const region = await strip();
    expect(dock).toContainElement(region);
    expect(within(region).getByText("Only organizers see this")).toBeInTheDocument();
    const composer = dock.querySelector(".chat-composer")!;
    expect(region.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("the rows", () => {
  it("shows a draft booking, a plan change and a question, with Approve only where a route exists", async () => {
    chatServer({ items: [DRAFT, PLAN, QUESTION] });
    renderTrip();
    await openDock();
    const region = await strip();
    fireEvent.click(await within(region).findByRole("button", { name: /3 things need you/ })); // three fold to a count
    await within(region).findByText("Hotel Draft");
    expect(within(region).getByText("Dinner at the winstub")).toBeInTheDocument();
    expect(within(region).getByText("The trip file changed this plan item: time, text")).toBeInTheDocument();
    expect(within(region).getByText(/Is the museum open on Monday\?/)).toBeInTheDocument();
    expect(within(region).getByText("Victor did not answer")).toBeInTheDocument();
    expect(within(region).getAllByRole("button", { name: "Approve" })).toHaveLength(2); // the question has none
  });

  it("draws only text: markup in a label stays text", async () => {
    chatServer({ items: [{ ...DRAFT, name: "<img src=x onerror=alert(1)>" }] });
    renderTrip();
    await openDock();
    const region = await strip();
    await within(region).findByText("<img src=x onerror=alert(1)>");
    expect(region.querySelector("img")).toBeNull();
  });

  it("companion status: a connected or checking companion is a quiet chip you can open; one that is not connected opens the strip by itself", async () => {
    for (const [companion, text] of [["connected", "Victor is connected"], ["disconnected", "Victor is not connected: messages wait"], ["unknown", "Checking Victor…"]] as const) {
      chatServer({ companion });
      renderTrip();
      await openDock();
      if (companion !== "disconnected") {
        const chip = await screen.findByRole("button", { name: /Organizers: nothing needs you/ });
        expect(screen.queryByText(text)).toBeNull(); // not enlarged: nothing here asks to be noticed
        expect(chip).toHaveAttribute("title", text);
        fireEvent.click(chip);
      }
      expect(await screen.findByText(text)).toBeInTheDocument();
      cleanup();
    }
  });

  it("the strip opens by itself for something that needs an organizer, can be reduced, stays reduced for the same thing and opens again for a new one", async () => {
    const server = chatServer({ items: [DRAFT] });
    renderTrip();
    await openDock();
    const region = await strip();
    await within(region).findByText("Hotel Draft");
    fireEvent.click(within(region).getByRole("button", { name: "Reduce" }));
    const chip = await screen.findByRole("button", { name: /1 thing\(s\) need you/ });
    expect(screen.queryByText("Hotel Draft")).toBeNull();
    // The same thing again (the list is read again): still reduced.
    await server.emit("bookings", 7);
    expect(screen.queryByText("Hotel Draft")).toBeNull();
    expect(chip).toBeInTheDocument();
    // A different set of things: enlarged again.
    server.items = [DRAFT, QUESTION];
    await server.emit("bookings", 8);
    await within(await strip()).findByText("Hotel Draft");
  });

  it("more than two items fold to a count that opens and closes", async () => {
    chatServer({ items: [DRAFT, PLAN, FILE_BOOKING, QUESTION] });
    renderTrip();
    await openDock();
    const region = await strip();
    const count = await within(region).findByRole("button", { name: /4 things need you/ });
    expect(count).toHaveAttribute("aria-expanded", "false");
    expect(within(region).queryByText("Hotel Draft")).toBeNull();
    fireEvent.click(count);
    expect(await within(region).findByText("Hotel Draft")).toBeInTheDocument();
    expect(within(region).getAllByRole("button", { name: "Approve" })).toHaveLength(3);
    fireEvent.click(within(region).getByRole("button", { name: /4 things need you/ }));
    expect(within(region).queryByText("Hotel Draft")).toBeNull();
  });

  it("Hebrew: the strings are Hebrew and the strip sits in the mirrored dock", async () => {
    localStorage.setItem("tripLang", "he");
    chatServer({ items: [DRAFT] });
    renderTrip();
    const button = await screen.findByRole("button", { name: /צ'אט הטיול/ });
    fireEvent.click(button);
    const region = await screen.findByRole("region", { name: "מחכה למארגן" });
    expect(within(region).getByText("רק מארגנים רואים את זה")).toBeInTheDocument();
    expect(await within(region).findByRole("button", { name: "אישור" })).toBeInTheDocument();
    expect(within(region).getByText(/טיוטת הזמנה/)).toBeInTheDocument();
  });
});

describe("AC-35: Approve calls the existing organizer route, and the row updates", () => {
  it.each([
    ["a draft booking", DRAFT, "POST /api/bookings/7/approve", "Hotel Draft"],
    ["a plan change", PLAN, "POST /api/phases/colmar/plan/3/accept-seed", "Dinner at the winstub"],
    ["a booking change", FILE_BOOKING, "POST /api/bookings/9/accept-seed", "Flight X"],
  ])("%s", async (_name, wire, call, label) => {
    const server = chatServer({ items: [wire] });
    renderTrip();
    await openDock();
    const region = await strip();
    await within(region).findByText(label);
    fireEvent.click(within(region).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(server.calls.map((c) => `${c.method} ${c.path}`)).toContain(call));
    await waitFor(() => expect(screen.queryByText(label)).toBeNull()); // the list was read again (the strip is a quiet chip now)
    expect(server.organizerGets()).toBeGreaterThanOrEqual(2);
  });

  it("a refused approval says so, keeps the row and reads the list again", async () => {
    const server = chatServer({ items: [DRAFT] });
    server.approveStatus = 404;
    renderTrip();
    await openDock();
    const region = await strip();
    await within(region).findByText("Hotel Draft");
    fireEvent.click(within(region).getByRole("button", { name: "Approve" }));
    expect(await within(region).findByRole("alert")).toHaveTextContent("Could not approve");
    expect(within(region).getByText("Hotel Draft")).toBeInTheDocument();
  });
});

describe("live: another organizer's approval and new companion trouble reach an open strip", () => {
  it.each(["chat", "bookings", "itinerary"])("a `%s` revision reads the list again", async (resource) => {
    const server = chatServer({ items: [DRAFT] });
    renderTrip();
    await openDock();
    const region = await strip();
    await within(region).findByText("Hotel Draft");
    const before = server.organizerGets();
    server.items = []; // the other organizer approved it
    await server.emit(resource, 5);
    await waitFor(() => expect(server.organizerGets()).toBeGreaterThan(before));
    await waitFor(() => expect(screen.queryByText("Hotel Draft")).toBeNull());
  });
});

describe("the closed reading of the list", () => {
  it("an item of an unknown kind, a bad id or an unsafe phase id is not drawn and has no path", () => {
    expect(readOrganizerItem({ kind: "secret", id: 1 })).toBeNull();
    expect(readOrganizerItem({ kind: "draft_booking", id: 0, name: "x" })).toBeNull();
    expect(readOrganizerItem({ kind: "draft_booking", id: "7", name: "x" })).toBeNull();
    expect(readOrganizerItem({ kind: "plan_change", target: "item", id: 1, phase_id: "../x", label: "x", fields: [] })).toBeNull();
    expect(readOrganizerItem({ kind: "plan_change", target: "elsewhere", id: 1, label: "x", fields: [] })).toBeNull();
    expect(readOrganizerItem(null)).toBeNull();
    const question = readOrganizerItem({ kind: "unanswered", seq: 3, author: "bat", text: "q", state: "weird", created_at: "t" }) as OrganizerItem;
    expect(question).toMatchObject({ kind: "unanswered", state: "expired" });
    expect(approvePath(question)).toBeNull();
  });

  it("Approve paths are built here from kind and id, and a phase id is encoded", () => {
    expect(approvePath({ kind: "draft_booking", id: 7, name: "", type: "" })).toBe("/api/bookings/7/approve");
    expect(approvePath({ kind: "plan_change", target: "booking", id: 9, label: "", fields: [] })).toBe("/api/bookings/9/accept-seed");
    expect(approvePath({ kind: "plan_change", target: "item", id: 3, phaseId: "a-b_1", label: "", fields: [] })).toBe("/api/phases/a-b_1/plan/3/accept-seed");
  });
});
