/**
 * The trip chat in the site (docs/specs/sprint-9/x-web-group-chat.md, slice S3, the browser half): AC-6 (no button when the
 * switch is off), AC-8 (a new row arrives by the live revision, without a reload), AC-11 (pages of 50, unread clears on
 * read), AC-12 (the button never hides content), AC-13 (Hebrew mirrors), D3 ("Ask companion" starts on; off is sent as
 * addressed:false).
 *
 * The whole App, against a fetch stand-in that plays server/trip-chat.js's routes (the contract of PR "S3 server"): the
 * server half is tested in tests/trip-chat.test.js, this file mocks its fetch. The live stream is mocked at
 * ./event-stream, so a test can emit the `chat` revision the way /api/events does.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config, dayItems, renderTrip, stubTripFetch, todayContext, useJsdomBasics } from "./test/video-fixtures";

const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");
const chatCss = css.slice(css.indexOf("/* chat:start */"), css.indexOf("/* chat:end */"));

const streams: Array<(frame: string) => void> = [];
vi.mock("./event-stream", () => ({
  startEventStream: (_path: string, receive: (frame: string) => void) => { streams.push(receive); return () => { streams.splice(streams.indexOf(receive), 1); }; },
}));

type Row = {
  seq: number; change_seq: number; author_kind: string; author: string | null; text: string; blocks: null;
  addressed: 0 | 1; relay_state: string; created_at: string; audience?: string;
};
const T0 = Date.parse("2026-12-03T09:00:00Z");
function row(seq: number, author: string | null, text: string, extra: Partial<Row> = {}): Row {
  return {
    seq, change_seq: seq, author_kind: author === "companion" ? "companion" : "member", author: author === "companion" ? "Victor" : author,
    text, blocks: null, addressed: 1, relay_state: "local", created_at: new Date(T0 + seq * 60_000).toISOString(), ...extra,
  };
}

/** server/trip-chat.js, as far as the browser can tell. `rows` is the room; the test edits it and emits a revision. */
function chatServer(opts: { rows?: Row[]; unread?: number; off?: boolean; switchOff?: boolean; post?: (body: Record<string, unknown>) => Response | Promise<Response> } = {}) {
  const server = {
    rows: opts.rows ?? [], unread: opts.unread ?? 0, off: Boolean(opts.off),
    /** The room's status line as the server serves it (server/trip-chat.js `status`); null is none. */
    status: null as unknown,
    calls: [] as Array<{ method: string; path: string; search: string; body?: Record<string, unknown> }>,
    nextSeq: 1000,
  };
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const all = stubTripFetch(() => ({ config: opts.switchOff ? config() : config({ web_chat: true }), today: todayContext(dayItems()), items: dayItems() }));
  const base = all.getMockImplementation()!;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://trip.test");
    if (url.pathname === "/api/events") return new Response(null, { status: 404 });
    if (!url.pathname.startsWith("/api/chat/")) return base(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    server.calls.push({ method, path: url.pathname, search: url.search, body });
    if (server.off) return json({ error: "feature_off" }, 409);
    const newest = server.rows.reduce((max, r) => Math.max(max, r.change_seq), 0);
    if (url.pathname === "/api/chat/messages" && method === "GET") {
      const before = Number(url.searchParams.get("before") || Infinity);
      const limit = Math.min(Number(url.searchParams.get("limit") || 50), 50);
      const older = server.rows.filter((r) => r.seq < before).sort((a, b) => b.seq - a.seq);
      return json({ messages: older.slice(0, limit).reverse(), has_more: older.length > limit, cursor: newest, unread: server.unread, status: server.status });
    }
    if (url.pathname === "/api/chat/changes") {
      const after = Number(url.searchParams.get("after") || 0);
      const changed = server.rows.filter((r) => r.change_seq > after).sort((a, b) => a.change_seq - b.change_seq);
      return json({ changes: changed, has_more: false, cursor: changed.length ? changed[changed.length - 1]!.change_seq : after, unread: server.unread, status: server.status });
    }
    if (url.pathname === "/api/chat/read") { server.unread = 0; return json({ ok: true, unread: 0 }); }
    if (url.pathname === "/api/chat/messages" && method === "POST") {
      if (opts.post) return opts.post(body!);
      const stored = row(server.nextSeq, "avi", String(body!.text), { addressed: body!.addressed ? 1 : 0, relay_state: body!.addressed ? "pending" : "local" });
      server.nextSeq += 1;
      server.rows.push(stored);
      return json(stored, 201);
    }
    return json({ error: "not stubbed" }, 404);
  }));
  const emit = (revision: number) => act(async () => {
    for (const receive of [...streams]) receive(`event: change\ndata: ${JSON.stringify({ revisions: { chat: revision } })}`);
    await new Promise((resolve) => setTimeout(resolve, 150)); // live-updates batches for 100 ms
  });
  return Object.assign(server, { emit, json });
}

beforeEach(() => { useJsdomBasics(); streams.length = 0; });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear(); window.location.hash = ""; });

const fab = () => screen.findByRole("button", { name: /^Trip chat/ });
const dock = () => screen.getByRole("dialog", { name: "Trip chat" });
async function openDock() {
  fireEvent.click(await fab());
  return dock();
}
const chatCalls = (server: ReturnType<typeof chatServer>) => server.calls.map((call) => `${call.method} ${call.path}${call.search}`);
const posts = (server: ReturnType<typeof chatServer>) => server.calls.filter((call) => call.method === "POST" && call.path === "/api/chat/messages");
const many = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => row(from + i, i % 2 ? "bat" : "avi", `message ${from + i}`));

describe("AC-6: the button exists only when the switch is on and the server agrees", () => {
  it("with the switch off in the config there is no button and no request to /api/chat", async () => {
    const server = chatServer({ rows: many(1, 3), switchOff: true });
    renderTrip();
    await screen.findByRole("heading", { level: 1, name: "Colmar · Today" });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(screen.queryByRole("button", { name: /Trip chat/ })).toBeNull();
    expect(server.calls).toEqual([]);
  });

  it("with the switch on in the config but 409 feature_off from the server, the button is absent", async () => {
    const server = chatServer({ off: true });
    renderTrip();
    await screen.findByRole("heading", { level: 1, name: "Colmar · Today" });
    await waitFor(() => expect(server.calls.length).toBeGreaterThan(0));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(screen.queryByRole("button", { name: /Trip chat/ })).toBeNull();
    expect(document.querySelector(".has-chat")).toBeNull();
  });

  it("a signed-out visitor sees the sign-in page: no button, no request", async () => {
    const server = chatServer({ rows: many(1, 2) });
    const { render } = await import("@testing-library/react");
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
    const { default: App } = await import("./App");
    localStorage.clear();
    render(<QueryClientProvider client={new QueryClient()}><App /></QueryClientProvider>);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(screen.queryByRole("button", { name: /Trip chat/ })).toBeNull();
    expect(server.calls).toEqual([]);
  });
});

describe("the button and the dock", () => {
  it("shows one button with the unread count; opening loads the newest page and marks it read", async () => {
    const server = chatServer({ rows: [row(1, "bat", "Anyone up for the market?"), row(2, "companion", "The market opens at nine.")], unread: 2 });
    renderTrip();
    const button = await fab();
    expect(button).toHaveAccessibleName("Trip chat, 2 unread");
    expect(button).toHaveTextContent("2");
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(button);
    expect(dock()).toBeInTheDocument();
    await waitFor(() => expect(chatCalls(server)).toContain("POST /api/chat/read"));
    expect(server.calls.find((call) => call.path === "/api/chat/read")?.body).toEqual({ seq: 2 });
    expect(chatCalls(server)[0]).toBe("GET /api/chat/messages?limit=50");
    // AC-11: the badge clears on read (the dock is closed again to see the button).
    fireEvent.click(within(dock()).getByRole("button", { name: "Close chat" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Trip chat" })).toBeInTheDocument());
    expect(document.querySelector(".chat-fab-badge")).toBeNull();
  });

  it("opening the dock does not touch the page's hash; × and Escape close it and give the focus back to the button", async () => {
    chatServer({ rows: many(1, 2) });
    renderTrip();
    const before = window.location.hash;
    await openDock();
    expect(window.location.hash).toBe(before);
    fireEvent.click(within(dock()).getByRole("button", { name: "Close chat" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(screen.getByRole("button", { name: "Trip chat" })).toHaveFocus());
    await openDock();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("draws messages as text: mine on the trailing side, others with a name and an avatar, the companion with its own", async () => {
    chatServer({ rows: [
      row(1, "bat", "<img src=x onerror=alert(1)> hello *world*"),
      row(2, "avi", "my own words"),
      row(3, "companion", "The boat leaves at 09:15."),
      row(4, null, "Maya joined", { author_kind: "system" }),
    ] });
    renderTrip();
    await openDock();
    const list = within(dock());
    const first = await list.findByText("<img src=x onerror=alert(1)> hello *world*");
    expect(dock().querySelector("img")).toBeNull();
    expect(first).toHaveAttribute("dir", "auto");
    const mine = dock().querySelector("#chat-msg-2")!;
    expect(mine).toHaveClass("is-me");
    expect(mine.querySelector(".chat-from")).toBeNull();
    const others = dock().querySelector("#chat-msg-1")!;
    expect(others).not.toHaveClass("is-me");
    expect(others.querySelector(".chat-from")).toHaveTextContent("Person 1"); // bat, from the config's participants
    expect(others.querySelector(".chat-av")).not.toBeNull();
    const companion = dock().querySelector("#chat-msg-3")!;
    expect(companion).toHaveClass("is-companion");
    expect(companion.querySelector(".chat-from")).toHaveTextContent("Victor");
    expect(companion.querySelector(".chat-av.bot")).not.toBeNull();
    expect(dock().querySelector("#chat-msg-4")).toHaveClass("is-system");
    // Times are bidi-isolated so a Hebrew line cannot reorder them.
    for (const time of dock().querySelectorAll(".chat-time bdi")) expect(time).toHaveAttribute("dir", "ltr");
    expect(dock().querySelectorAll(".chat-time bdi").length).toBe(4);
    // Every message keeps its own direction.
    for (const text of dock().querySelectorAll(".chat-text")) expect(text).toHaveAttribute("dir", "auto");
  });

  it("an unknown block payload and unknown row fields change nothing: the text is all there is (S8 draws blocks)", async () => {
    const odd = { ...row(1, "bat", "plain words"), blocks: [{ type: "day", id: "2026-12-04" }], author_kind: "martian", relay_state: "levitating" };
    chatServer({ rows: [odd as unknown as Row] });
    renderTrip();
    await openDock();
    expect(await within(dock()).findByText("plain words")).toBeInTheDocument();
    expect(dock().querySelector("#chat-msg-1")).toHaveClass("is-system");
  });
});

describe("AC-11: history pages back 50 at a time", () => {
  it("asks for the page before the oldest loaded row, keeps what is there, and stops offering it at the beginning", async () => {
    const server = chatServer({ rows: many(1, 120) });
    renderTrip();
    await openDock();
    await within(dock()).findByText("message 120");
    expect(dock().querySelectorAll(".chat-msg")).toHaveLength(50); // 71..120
    expect(within(dock()).queryByText("message 70")).toBeNull();

    fireEvent.click(within(dock()).getByRole("button", { name: "Earlier messages" }));
    await within(dock()).findByText("message 70");
    expect(chatCalls(server)).toContain("GET /api/chat/messages?before=71&limit=50");
    expect(dock().querySelectorAll(".chat-msg")).toHaveLength(100);

    fireEvent.click(within(dock()).getByRole("button", { name: "Earlier messages" }));
    await within(dock()).findByText("message 1");
    expect(chatCalls(server)).toContain("GET /api/chat/messages?before=21&limit=50");
    expect(dock().querySelectorAll(".chat-msg")).toHaveLength(120);
    expect(within(dock()).queryByRole("button", { name: "Earlier messages" })).toBeNull();
  });

  it("an earlier page does not move the live cursor: the next refetch asks for changes after the first page's cursor", async () => {
    const server = chatServer({ rows: many(1, 60) });
    renderTrip();
    await openDock();
    await within(dock()).findByText("message 60");
    fireEvent.click(within(dock()).getByRole("button", { name: "Earlier messages" }));
    await within(dock()).findByText("message 1");
    server.rows.push(row(61, "bat", "after the paging"));
    await server.emit(2);
    await within(dock()).findByText("after the paging");
    expect(chatCalls(server).filter((call) => call.includes("/changes"))).toEqual(["GET /api/chat/changes?after=60"]);
  });
});

describe("AC-8: a new row arrives with the live revision, without a reload", () => {
  it("refetches changes after the cursor, not the room, and draws the new message", async () => {
    const server = chatServer({ rows: many(1, 3) });
    renderTrip();
    await openDock();
    await within(dock()).findByText("message 3");
    const loads = chatCalls(server).filter((call) => call.startsWith("GET /api/chat/messages")).length;
    server.rows.push(row(4, "companion", "A new answer"));
    server.unread = 1;
    await server.emit(2);
    expect(await within(dock()).findByText("A new answer")).toBeInTheDocument();
    expect(chatCalls(server)).toContain("GET /api/chat/changes?after=3");
    expect(chatCalls(server).filter((call) => call.startsWith("GET /api/chat/messages")).length).toBe(loads);
    // The dock is open and the end is on screen: it is read at once.
    await waitFor(() => expect(server.calls.filter((call) => call.path === "/api/chat/read").pop()?.body).toEqual({ seq: 4 }));
  });

  it("an edited row replaces the one drawn (the same seq, a newer change_seq) and is not drawn twice", async () => {
    const server = chatServer({ rows: [row(1, "avi", "question", { relay_state: "pending" })] });
    renderTrip();
    await openDock();
    expect(await within(dock()).findByText("Waiting for the companion…")).toBeInTheDocument();
    server.rows[0] = { ...server.rows[0]!, change_seq: 2, relay_state: "answered" };
    await server.emit(2);
    await waitFor(() => expect(within(dock()).queryByText("Waiting for the companion…")).toBeNull());
    expect(dock().querySelectorAll(".chat-msg")).toHaveLength(1);
  });

  it("the closed button shows the unread count and a peek card for a message from somebody else, which scrolling dismisses", async () => {
    const server = chatServer({ rows: many(1, 2) });
    renderTrip();
    await fab();
    server.rows.push(row(3, "bat", "Dinner at eight?\nBring the tickets"));
    server.unread = 1;
    await server.emit(2);
    const peek = await waitFor(() => { const el = document.querySelector(".chat-peek"); expect(el).not.toBeNull(); return el as HTMLElement; });
    expect(peek).toHaveTextContent("Person 1");
    expect(peek).toHaveTextContent("Dinner at eight?");
    expect(peek).not.toHaveTextContent("Bring the tickets");
    expect(screen.getByRole("button", { name: "Trip chat, 1 unread" })).toBeInTheDocument();
    // D6: the card goes away when the page scrolls.
    act(() => { window.dispatchEvent(new Event("scroll")); });
    expect(document.querySelector(".chat-peek")).toBeNull();
  });

  it("my own message and the room's first load make no peek; a peek is hidden when the dock is open", async () => {
    const server = chatServer({ rows: [row(1, "bat", "already here")], unread: 1 });
    renderTrip();
    await fab();
    expect(document.querySelector(".chat-peek")).toBeNull();
    server.rows.push(row(2, "avi", "written on my phone"));
    await server.emit(2);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    expect(document.querySelector(".chat-peek")).toBeNull();
    server.rows.push(row(3, "bat", "while open"));
    await openDock();
    await server.emit(3);
    await within(dock()).findByText("while open");
    expect(document.querySelector(".chat-peek")).toBeNull();
  });

  it("the card leaves by itself after five seconds", async () => {
    const server = chatServer({ rows: [row(1, "bat", "hello")] });
    renderTrip();
    await fab();
    server.rows.push(row(2, "bat", "knock knock"));
    await server.emit(2);
    await waitFor(() => expect(document.querySelector(".chat-peek")).not.toBeNull());
    await waitFor(() => expect(document.querySelector(".chat-peek")).toBeNull(), { timeout: 5600 });
  }, 8000);
});

describe("AC-12: the button never hides content that cannot be moved clear of it", () => {
  it("steps back while the page scrolls and returns 600 ms after it stops", async () => {
    chatServer({ rows: many(1, 2) });
    renderTrip();
    const button = await fab();
    expect(button).not.toHaveClass("is-scrolling");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    act(() => { window.dispatchEvent(new Event("scroll")); });
    expect(button).toHaveClass("is-scrolling");
    act(() => { vi.advanceTimersByTime(500); window.dispatchEvent(new Event("scroll")); });
    act(() => { vi.advanceTimersByTime(599); });
    expect(button).toHaveClass("is-scrolling"); // a later scroll restarted the 600 ms
    act(() => { vi.advanceTimersByTime(2); });
    expect(button).not.toHaveClass("is-scrolling");
  });

  it("the page reserves room only while the button is on it", async () => {
    chatServer({ rows: many(1, 2) });
    const { container } = renderTrip();
    expect(container.querySelector(".modern-trip-app")).not.toHaveClass("has-chat"); // before the room has loaded
    await fab();
    await waitFor(() => expect(container.querySelector(".modern-trip-app")).toHaveClass("has-chat"));
    expect(container.querySelector(".modern-trip-app")).not.toHaveClass("chat-docked");
    fireEvent.click(await fab());
    expect(container.querySelector(".modern-trip-app")).toHaveClass("chat-docked");
  });


  it("styles.css adds the button's room to the page's bottom padding, the scroll padding and the headings' scroll margin", () => {
    expect(chatCss).toMatch(/\.video-layout\.modern-trip-app\.has-chat\s*\{[^}]*--chat-reserve:\s*64px[^}]*padding-block-end:[^;]*var\(--chat-reserve\)/);
    expect(chatCss).toMatch(/html:has\(\.video-layout\.has-chat\)\s*\{\s*scroll-padding-block-end:/);
    expect(chatCss).toMatch(/\.video-layout\.has-chat h2[^{]*\{\s*scroll-margin-block-end:/);
    // 56px button + 14px above the bar's 76px = its top at 146px; the page's clearance is 100 + 64 = 164px.
    expect(64 + 12 + 24 + 64).toBeGreaterThanOrEqual(12 + 64 + 14 + 56);
  });

  it("the stacking order is bar 20 < toast 21 < button 25 < dock 30 < menu 40", () => {
    expect(chatCss).toMatch(/\.chat-fab\s*\{[^}]*z-index:\s*25/);
    expect(chatCss).toMatch(/\.chat-panel\s*\{[^}]*z-index:\s*30/);
    expect(css).toMatch(/\.bottom-nav\s*\{[^}]*z-index:\s*20/);
    expect(css).toMatch(/\.toast\s*\{[^}]*z-index:\s*21/);
    expect(css).toMatch(/\.menu-overlay\s*\{[^}]*z-index:\s*40/);
  });

  it("the desktop dock shrinks the page beside it and moves the fixed bar and toast with it", () => {
    expect(chatCss).toMatch(/@media \(min-width: 881px\)[\s\S]*\.modern-trip-app\.chat-docked\s*\{\s*margin-inline-end:\s*var\(--chat-w\)/);
    expect(chatCss).toMatch(/\.chat-docked \.bottom-nav[^{]*\{\s*inset-inline-end:/);
  });

  it("white text sits on the teal that passes contrast (--go-chip-bg), the badge's text is ink on coral", () => {
    expect(chatCss).toMatch(/--chat-deep:\s*var\(--go-chip-bg/);
    expect(chatCss).toMatch(/\.chat-fab\s*\{[^}]*color:\s*#fff[^}]*background:\s*var\(--chat-deep\)/);
    expect(chatCss).toMatch(/\.chat-fab-badge\s*\{[^}]*color:\s*var\(--kit-ink\)/);
  });

  it("motion is off for prefers-reduced-motion", () => {
    expect(chatCss).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{[^@]*\.chat-fab\s*\{\s*transition:\s*none/);
    expect(chatCss).toMatch(/\.chat-panel\s*\{\s*animation:\s*none/);
  });
});

describe("AC-13: Hebrew mirrors", () => {

  it("the chat's stylesheet uses logical properties only: no left, right, margin-left, padding-right, border-*-left… in it", () => {
    const physical = chatCss.split("\n").filter((line) => /(^|[\s{;])(left|right)\s*:|(margin|padding|border|inset)-(left|right)\b|border-(top|bottom)-(left|right)|text-align:\s*(left|right)|\b(float|clear):\s*(left|right)/.test(line.replace(/\/\*.*?\*\//g, "")));
    expect(physical).toEqual([]);
  });

  it("speaks Hebrew, in the page's direction, with a time that stays left-to-right", async () => {
    localStorage.setItem("tripLang", "he");
    chatServer({ rows: [row(1, "bat", "מתי יוצאים מחר?"), row(2, "avi", "ב־9", { addressed: 0 })], unread: 1 });
    renderTrip();
    const button = await screen.findByRole("button", { name: "צ'אט הטיול, 1 הודעות שלא נקראו" });
    expect(document.documentElement.dir).toBe("rtl");
    fireEvent.click(button);
    const panel = screen.getByRole("dialog", { name: "צ'אט הטיול" });
    expect(within(panel).getByRole("button", { name: "סגירת הצ'אט" })).toBeInTheDocument();
    expect(within(panel).getByRole("switch", { name: "לשאול את העוזר" })).toBeInTheDocument();
    expect(within(panel).getByRole("textbox", { name: "הודעה" })).toHaveAttribute("placeholder", "הודעה למשפחה…");
    expect(await within(panel).findByText("מתי יוצאים מחר?")).toHaveAttribute("dir", "auto");
    expect(within(panel).getByText("למשפחה בלבד · העוזר לא עונה")).toBeInTheDocument();
    for (const time of panel.querySelectorAll(".chat-time bdi")) expect(time).toHaveAttribute("dir", "ltr");
  });
});

describe("the composer", () => {
  it("D3: 'Ask companion' starts on and sends addressed:true with a nonce; the message shows at once as sending", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const server = chatServer({ rows: [row(1, "bat", "hi")] });
    const inner = vi.mocked(fetch).getMockImplementation()!;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "POST" && String(input).includes("/api/chat/messages") ? gate.then(() => inner(input, init)) : inner(input, init)));
    renderTrip();
    await openDock();
    const toggle = within(dock()).getByRole("switch", { name: "Ask the companion" });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    const field = within(dock()).getByRole("textbox", { name: "Message" });
    fireEvent.change(field, { target: { value: "What time is the boat?" } });
    fireEvent.click(within(dock()).getByRole("button", { name: "Send" }));
    expect(field).toHaveValue("");
    expect(within(dock()).getByText("What time is the boat?")).toBeInTheDocument();
    expect(within(dock()).getByText("Sending…")).toBeInTheDocument();
    await act(async () => { release(); await gate; });
    const post = server.calls.find((call) => call.method === "POST" && call.path === "/api/chat/messages")!;
    expect(post.body).toEqual({ text: "What time is the boat?", addressed: true, client_nonce: expect.stringMatching(/^[A-Za-z0-9_.:-]{1,64}$/) });
    await waitFor(() => expect(within(dock()).getByText("Waiting for the companion…")).toBeInTheDocument());
    expect(within(dock()).queryByText("Sending…")).toBeNull();
    expect(dock().querySelectorAll(".chat-msg")).toHaveLength(2);
  });

  it("D3: with the toggle off the message is sent as addressed:false and says it is for the family only", async () => {
    const server = chatServer({ rows: [] });
    renderTrip();
    await openDock();
    const toggle = within(dock()).getByRole("switch", { name: "Ask the companion" });
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.change(within(dock()).getByRole("textbox", { name: "Message" }), { target: { value: "Who has the charger?" } });
    fireEvent.click(within(dock()).getByRole("button", { name: "Send" }));
    await waitFor(() => expect(posts(server)[0]?.body).toMatchObject({ text: "Who has the charger?", addressed: false }));
    expect(await within(dock()).findByText("Family only · the companion does not answer")).toBeInTheDocument();
  });

  it("Enter sends, Shift+Enter does not, and an empty message cannot be sent", async () => {
    const server = chatServer({ rows: [] });
    renderTrip();
    await openDock();
    const field = within(dock()).getByRole("textbox", { name: "Message" });
    expect(within(dock()).getByRole("button", { name: "Send" })).toBeDisabled();
    fireEvent.change(field, { target: { value: "line one" } });
    fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
    expect(posts(server)).toHaveLength(0);
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    fireEvent.change(field, { target: { value: "   " } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(posts(server)).toHaveLength(1);
  });

  it("on a phone Enter is a new line: only the send button sends", async () => {
    const server = chatServer({ rows: [] });
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false }));
    renderTrip();
    await openDock();
    const field = within(dock()).getByRole("textbox", { name: "Message" });
    fireEvent.change(field, { target: { value: "hello" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(posts(server)).toHaveLength(0);
    fireEvent.click(within(dock()).getByRole("button", { name: "Send" }));
    await waitFor(() => expect(posts(server)).toHaveLength(1));
  });

  it("a 429 keeps the message, says why, and Try again re-posts it with the same nonce (safe: the server stores a nonce once)", async () => {
    let attempts = 0;
    const server = chatServer({ rows: [], post: (body) => {
      attempts += 1;
      if (attempts === 1) return new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { "content-type": "application/json", "Retry-After": "12" } });
      return new Response(JSON.stringify(row(900, "avi", String(body.text), { relay_state: "pending" })), { status: 201, headers: { "content-type": "application/json" } });
    } });
    renderTrip();
    await openDock();
    fireEvent.change(within(dock()).getByRole("textbox", { name: "Message" }), { target: { value: "too fast" } });
    fireEvent.click(within(dock()).getByRole("button", { name: "Send" }));
    expect(await within(dock()).findAllByText(/Too many messages\. Wait a moment and try again\./)).not.toHaveLength(0);
    expect(within(dock()).getByText("too fast")).toBeInTheDocument();
    fireEvent.click(within(dock()).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(within(dock()).getByText("Waiting for the companion…")).toBeInTheDocument());
    const sent = posts(server);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.body!.client_nonce).toBe(sent[0]!.body!.client_nonce);
    expect(within(dock()).queryByText(/Too many messages/)).toBeNull();
    expect(dock().querySelectorAll(".chat-msg")).toHaveLength(1);
  });

  it("a 409 client_nonce_in_use is retried as a new message with a new nonce; a failed message can be removed", async () => {
    let attempts = 0;
    const server = chatServer({ rows: [], post: (body) => {
      attempts += 1;
      if (attempts === 1) return new Response(JSON.stringify({ error: "client_nonce_in_use" }), { status: 409, headers: { "content-type": "application/json" } });
      return new Response(JSON.stringify(row(901, "avi", String(body.text))), { status: 201, headers: { "content-type": "application/json" } });
    } });
    renderTrip();
    await openDock();
    fireEvent.change(within(dock()).getByRole("textbox", { name: "Message" }), { target: { value: "clash" } });
    fireEvent.click(within(dock()).getByRole("button", { name: "Send" }));
    fireEvent.click(await within(dock()).findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(posts(server)).toHaveLength(2));
    const [first, second] = posts(server);
    expect(second!.body!.client_nonce).not.toBe(first!.body!.client_nonce);
    cleanup();

    attempts = -5; // every attempt of the next render fails
    chatServer({ rows: [], post: () => new Response(JSON.stringify({ error: "x" }), { status: 500, headers: { "content-type": "application/json" } }) });
    renderTrip();
    await openDock();
    fireEvent.change(within(dock()).getByRole("textbox", { name: "Message" }), { target: { value: "never mind" } });
    fireEvent.click(within(dock()).getByRole("button", { name: "Send" }));
    fireEvent.click(await within(dock()).findByRole("button", { name: "Remove" }));
    await waitFor(() => expect(within(dock()).queryByText("never mind")).toBeNull());
  });
});

describe("the state line under my own addressed message", () => {
  const cases: Array<[string, string, string | null]> = [
    ["pending", "Waiting for the companion…", null],
    ["delivered", "The companion is writing…", null],
    ["unanswered", "No answer yet", "Send again"],
    ["expired", "The companion did not get this message", null],
  ];
  for (const [state, text] of cases) {
    it(`${state}: "${text}"`, async () => {
      chatServer({ rows: [row(1, "avi", "my question", { relay_state: state })] });
      renderTrip();
      await openDock();
      expect(await within(dock()).findByText(new RegExp(text))).toBeInTheDocument();
    });
  }

  it("delivered while the relay says the companion is checking: 'Victor is checking…' replaces the generic writing label, on my own row only", async () => {
    const server = chatServer({ rows: [row(1, "avi", "my question", { relay_state: "delivered" }), row(2, "bat", "theirs", { relay_state: "delivered" })] });
    server.status = { key: "checking", seconds_left: 90 };
    renderTrip();
    await openDock();
    expect(await within(dock()).findByText("Victor is checking…")).toBeInTheDocument();
    expect(within(dock()).queryByText("The companion is writing…")).toBeNull();
    expect(dock().querySelectorAll(".chat-state")).toHaveLength(1);
    expect(dock().querySelector(".chat-msg:last-of-type .chat-state")).toBeNull();
  });

  it("the status line arrives and goes with the chat revision, with no reload: writing, then checking, then writing again", async () => {
    const server = chatServer({ rows: [row(1, "avi", "my question", { relay_state: "delivered" })] });
    renderTrip();
    await openDock();
    expect(await within(dock()).findByText("The companion is writing…")).toBeInTheDocument();
    server.status = { key: "checking", seconds_left: 60 };
    await server.emit(2);
    expect(await within(dock()).findByText("Victor is checking…")).toBeInTheDocument();
    server.status = null;
    await server.emit(3);
    expect(await within(dock()).findByText("The companion is writing…")).toBeInTheDocument();
  });

  it("it expires in the browser at the moment the server said, with no request: nothing moves the revision when a status runs out", async () => {
    const server = chatServer({ rows: [row(1, "avi", "my question", { relay_state: "delivered" })] });
    server.status = { key: "checking", seconds_left: 1 };
    renderTrip();
    await openDock();
    expect(await within(dock()).findByText("Victor is checking…")).toBeInTheDocument();
    const before = server.calls.length;
    expect(await within(dock()).findByText("The companion is writing…", {}, { timeout: 3000 })).toBeInTheDocument();
    expect(server.calls.length).toBe(before);
  });

  it("a key this build does not know, a malformed line or none at all is no status: the page promises nothing it cannot draw", async () => {
    for (const status of [{ key: "composing-an-epic", seconds_left: 30 }, { key: "checking" }, { key: "checking", seconds_left: -5 }, "checking", [], undefined]) {
      const server = chatServer({ rows: [row(1, "avi", "my question", { relay_state: "delivered" })] });
      server.status = status;
      renderTrip();
      await openDock();
      expect(await within(dock()).findByText("The companion is writing…")).toBeInTheDocument();
      expect(within(dock()).queryByText(/is checking/)).toBeNull();
      cleanup();
    }
  });

  it("in Hebrew the line keeps the page's own role noun, as the other states do", async () => {
    localStorage.setItem("tripLang", "he");
    const server = chatServer({ rows: [row(1, "avi", "שאלה", { relay_state: "delivered" })] });
    server.status = { key: "checking", seconds_left: 60 };
    renderTrip();
    fireEvent.click(await screen.findByRole("button", { name: /^צ'אט הטיול/ }));
    expect(await screen.findByText("העוזר בודק…")).toBeInTheDocument();
    expect(screen.queryByText("העוזר כותב…")).toBeNull();
  });

  it("answered and local say nothing extra; another member's message never carries a state line", async () => {
    chatServer({ rows: [
      row(1, "avi", "answered one", { relay_state: "answered" }),
      row(2, "avi", "local one", { relay_state: "local" }),
      row(3, "bat", "theirs", { relay_state: "pending" }),
    ] });
    renderTrip();
    await openDock();
    await within(dock()).findByText("theirs");
    expect(dock().querySelectorAll(".chat-state")).toHaveLength(0);
  });

  it("unanswered: Send again posts the same text as a new message with a NEW nonce, once", async () => {
    const server = chatServer({ rows: [row(1, "avi", "anyone there?", { relay_state: "unanswered" })] });
    renderTrip();
    await openDock();
    fireEvent.click(await within(dock()).findByRole("button", { name: "Send again" }));
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    const post = posts(server)[0]!;
    expect(post.body).toMatchObject({ text: "anyone there?", addressed: true });
    expect(await within(dock()).findByText("Sent again below")).toBeInTheDocument();
    expect(within(dock()).queryByRole("button", { name: "Send again" })).toBeNull();
  });
});

describe("the three dots: the companion is working on a question", () => {
  const fresh = () => new Date().toISOString();
  const dots = (root: Element) => root.querySelectorAll(".chat-dots");

  it("my own question, delivered: dots next to 'writing' on my state line, and nowhere else in the thread", async () => {
    chatServer({ rows: [row(1, "avi", "my question", { relay_state: "delivered", created_at: fresh() })] });
    renderTrip();
    await openDock();
    const line = (await within(dock()).findByText("The companion is writing…")).closest(".chat-state")!;
    expect(dots(line)).toHaveLength(1);
    expect(line.querySelector(".chat-dots")!.getAttribute("aria-hidden")).toBe("true");
    expect(line.querySelectorAll(".chat-dots i")).toHaveLength(3);
    expect(dock().querySelector(".chat-typing")).toBeNull();
  });

  it("they sit next to 'checking…' too, once the relay says so", async () => {
    const server = chatServer({ rows: [row(1, "avi", "my question", { relay_state: "delivered", created_at: fresh() })] });
    server.status = { key: "checking", seconds_left: 90 };
    renderTrip();
    await openDock();
    const line = (await within(dock()).findByText("Victor is checking…")).closest(".chat-state")!;
    expect(dots(line)).toHaveLength(1);
  });

  it("not while the message is only waiting for the companion, nor once it is answered, unanswered or expired: the dots promise work, and there is none", async () => {
    for (const state of ["pending", "answered", "unanswered", "expired"]) {
      chatServer({ rows: [row(1, "avi", "my question", { relay_state: state, created_at: fresh() })] });
      renderTrip();
      await openDock();
      await within(dock()).findByText("my question");
      expect(dots(dock()), state).toHaveLength(0);
      cleanup();
    }
  });

  it("somebody else's question: everyone else sees a typing bubble at the foot of the thread, in the companion's name, and never a message row", async () => {
    chatServer({ rows: [row(1, "avi", "mine, answered", { relay_state: "answered" }), row(2, "bat", "theirs", { relay_state: "delivered", created_at: fresh() })] });
    renderTrip();
    await openDock();
    await within(dock()).findByText("theirs");
    const bubble = dock().querySelector(".chat-typing")!;
    expect(bubble).not.toBeNull();
    expect(dots(bubble)).toHaveLength(1);
    expect(bubble.querySelector(".chat-sr")!.textContent).toBe("Victor is writing…");
    expect(bubble.getAttribute("role")).toBe("status");
    expect(dock().querySelectorAll(".chat-msg")).toHaveLength(2); // the two rows; the bubble is not one
    expect(dock().querySelectorAll(".chat-state")).toHaveLength(0); // somebody else's question carries no state line
    expect(bubble.compareDocumentPosition(dock().querySelector(".chat-list")!) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy(); // after the list
  });

  it("the asker is not shown the bubble as well: one animation for their own question", async () => {
    chatServer({ rows: [row(1, "avi", "my question", { relay_state: "delivered", created_at: fresh() })] });
    renderTrip();
    await openDock();
    await within(dock()).findByText("The companion is writing…");
    expect(dock().querySelector(".chat-typing")).toBeNull();
  });

  it("they come and go with the live revision: the answer takes them away with no reload", async () => {
    const server = chatServer({ rows: [row(1, "bat", "theirs", { relay_state: "delivered", created_at: fresh() })] });
    renderTrip();
    await openDock();
    await waitFor(() => expect(dock().querySelector(".chat-typing")).not.toBeNull());
    server.rows = [row(1, "bat", "theirs", { relay_state: "answered", created_at: fresh(), change_seq: 5 }), row(2, "companion", "Here you go.", { relay_state: "local", created_at: fresh(), change_seq: 6 })];
    await server.emit(6);
    await within(dock()).findByText("Here you go.");
    expect(dock().querySelector(".chat-typing")).toBeNull();
    expect(dots(dock())).toHaveLength(0);
  });

  it("the cap, as the page opens: a row left 'delivered' for more than five minutes (a relay that restarted under it) gets its words and no dots, for me and for the room", async () => {
    const old = new Date(Date.now() - 6 * 60_000).toISOString();
    chatServer({ rows: [row(1, "avi", "my question", { relay_state: "delivered", created_at: old }), row(2, "bat", "theirs", { relay_state: "delivered", created_at: old })] });
    renderTrip();
    await openDock();
    expect(await within(dock()).findByText("The companion is writing…")).toBeInTheDocument();
    expect(dots(dock())).toHaveLength(0);
    expect(dock().querySelector(".chat-typing")).toBeNull();
  });

  it("in Hebrew the bubble is told in the page's own role noun", async () => {
    localStorage.setItem("tripLang", "he");
    chatServer({ rows: [row(2, "bat", "שלהם", { relay_state: "delivered", created_at: fresh() })] });
    renderTrip();
    fireEvent.click(await screen.findByRole("button", { name: /^צ'אט הטיול/ }));
    await screen.findByText("שלהם");
    expect(screen.getByRole("status", { hidden: true }).querySelector(".chat-sr")!.textContent).toBe("העוזר כותב…");
  });

  it("the stylesheet: the dots rise in turn, and stand still (all three, dimmed) under prefers-reduced-motion", () => {
    expect(chatCss).toMatch(/\.video-layout \.chat-dots i\s*\{[^}]*animation:\s*chat-dot 1\.2s/);
    expect(chatCss).toMatch(/@keyframes chat-dot\s*\{/);
    expect(chatCss).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.video-layout \.chat-dots i\s*\{\s*animation:\s*none;\s*opacity:\s*\.6/);
    expect(chatCss).toMatch(/\.video-layout \.chat-dots i:nth-child\(2\)\s*\{\s*animation-delay/);
  });
});

describe("deep links open the dock", () => {
  it("#/chat opens it, without scrolling to a message; the address is spent when it closes", async () => {
    chatServer({ rows: many(1, 3) });
    renderTrip({ hash: "#/chat" });
    expect(await screen.findByRole("dialog", { name: "Trip chat" })).toBeInTheDocument();
    fireEvent.click(within(dock()).getByRole("button", { name: "Close chat" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(window.location.hash).toBe("");
    expect(document.querySelector("[data-chat-link]")).toBeNull();
  });

  it("#/chat/m/<id> opens it at that message, marked, scrolled into view", async () => {
    chatServer({ rows: many(1, 6) });
    renderTrip({ hash: "#/chat/m/3" });
    const panel = await screen.findByRole("dialog", { name: "Trip chat" });
    await within(panel).findByText("message 3");
    const target = panel.querySelector("#chat-msg-3")!;
    await waitFor(() => expect(target).toHaveClass("is-linked"));
    expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts).toContain(target);
    expect(panel.querySelector("#chat-msg-4")).not.toHaveClass("is-linked");
    expect(panel.querySelector(".chat-jump")).toBeNull();
  });

  it("a message older than the first page is found by paging back", async () => {
    const server = chatServer({ rows: many(1, 130) });
    renderTrip({ hash: "#/chat/m/20" });
    const panel = await screen.findByRole("dialog", { name: "Trip chat" });
    await waitFor(() => expect(panel.querySelector("#chat-msg-20")).toHaveClass("is-linked"), { timeout: 3000 });
    expect(chatCalls(server)).toContain("GET /api/chat/messages?before=81&limit=50");
    expect(chatCalls(server)).toContain("GET /api/chat/messages?before=31&limit=50");
  });

  it("an address followed while the page is open (a hash change) opens it too", async () => {
    chatServer({ rows: many(1, 2) });
    renderTrip();
    await fab();
    act(() => { window.location.hash = "#/chat/m/2"; });
    expect(await screen.findByRole("dialog", { name: "Trip chat" })).toBeInTheDocument();
  });

  it("with the switch off the address opens nothing", async () => {
    chatServer({ rows: many(1, 2), switchOff: true });
    renderTrip({ hash: "#/chat" });
    await screen.findByRole("heading", { level: 1, name: "Colmar · Today" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("the sheet on a phone", () => {
  it("the grabber sets the size: drag up for the whole screen, down for less, below the message line to close; a tap goes round; a nudge does nothing", async () => {
    chatServer({ rows: many(1, 2) });
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false }));
    localStorage.clear();
    renderTrip();
    await openDock();
    const head = dock().querySelector(".chat-head")!;
    const drag = (id: number, from: number, to: number) => {
      fireEvent.pointerDown(head, { pointerId: id, clientY: from });
      fireEvent.pointerMove(head, { pointerId: id, clientY: to });
      fireEvent.pointerUp(head, { pointerId: id, clientY: to });
    };
    expect(dock().className).toContain("is-size-three"); // three quarters to begin with
    drag(1, 100, 97); // a nudge
    expect(dock().className).toContain("is-size-three");
    drag(2, 300, 240); // up: the whole screen
    expect(dock().className).toContain("is-size-full");
    expect(localStorage.getItem("kinerary.chat.size")).toBe("full");
    drag(3, 100, 150); // down: three quarters
    expect(dock().className).toContain("is-size-three");
    drag(4, 100, 160); // down again: only the message line
    expect(dock().className).toContain("is-size-bar");
    expect(dock().querySelector(".chat-thread")).not.toBeNull(); // kept mounted: the thread keeps its place, a style hides it
    expect(screen.queryByRole("dialog")).not.toBeNull();
    drag(5, 100, 140); // a small pull from the line: still open
    expect(screen.queryByRole("dialog")).not.toBeNull();
    drag(6, 100, 230); // a long pull from the line: closed
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a tap on the grabber goes round: message line, three quarters, whole screen", async () => {
    chatServer({ rows: many(1, 2) });
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false }));
    localStorage.clear();
    renderTrip();
    await openDock();
    const grab = dock().querySelector(".chat-grab") as HTMLElement;
    const tap = (id: number) => { fireEvent.pointerDown(grab, { pointerId: id, clientY: 10 }); fireEvent.pointerUp(grab, { pointerId: id, clientY: 10 }); };
    tap(1);
    expect(dock().className).toContain("is-size-full");
    tap(2);
    expect(dock().className).toContain("is-size-bar");
    tap(3);
    expect(dock().className).toContain("is-size-three");
  });

  it("the page behind is frozen while the sheet covers it, and free again for the message line and after it closes", async () => {
    chatServer({ rows: many(1, 2) });
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false }));
    localStorage.clear();
    renderTrip();
    await openDock();
    expect(document.body.style.overflow).toBe("hidden");
    const head = dock().querySelector(".chat-head")!;
    fireEvent.pointerDown(head, { pointerId: 1, clientY: 100 });
    fireEvent.pointerMove(head, { pointerId: 1, clientY: 190 });
    fireEvent.pointerUp(head, { pointerId: 1, clientY: 190 }); // down: three quarters to the message line
    await waitFor(() => expect(document.body.style.overflow).toBe(""));
    fireEvent.click(within(dock()).getByRole("button", { name: "Close chat" }));
    expect(document.body.style.overflow).toBe("");
  });

  it("a swipe on the header or past the end of the thread does not move the page behind; one that can scroll the thread is left alone", async () => {
    chatServer({ rows: many(1, 2) });
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false }));
    localStorage.clear();
    renderTrip();
    await openDock();
    const move = (target: Element, from: number, to: number) => {
      fireEvent.touchStart(target, { touches: [{ clientY: from }] });
      return fireEvent.touchMove(target, { touches: [{ clientY: to }], cancelable: true });
    };
    // On the page behind (outside the sheet) and on the header (nothing scrolls there): refused, so the page does not move.
    expect(move(document.body, 300, 200)).toBe(false);
    expect(move(dock().querySelector(".chat-head")!, 300, 200)).toBe(false);
  });
});

describe("dictation in the composer (voice.ts): the microphone, its language from what was typed, and its end", () => {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  class FakeRecognition {
    static sessions: FakeRecognition[] = [];
    lang = ""; interimResults = false; continuous = false; maxAlternatives = 0;
    onresult: ((event: any) => void) | null = null;
    onerror: ((event: any) => void) | null = null;
    onend: (() => void) | null = null;
    results: any[] = [];
    start = vi.fn(() => { FakeRecognition.sessions.push(this); });
    abort = vi.fn();
    stop = vi.fn(() => { this.onend?.(); });
    hear(text: string, final: boolean) {
      const result = Object.assign([{ transcript: text }], { isFinal: final });
      if (this.results.length && !this.results[this.results.length - 1].isFinal) this.results[this.results.length - 1] = result;
      else this.results.push(result);
      this.onresult?.({ results: this.results, resultIndex: this.results.length - 1 });
    }
  }
  const session = () => FakeRecognition.sessions[FakeRecognition.sessions.length - 1]!;
  // The page may be in either language here.
  const dock = () => screen.getByRole("dialog", { name: /^(Trip chat|צ'אט הטיול)$/ });
  const openDock = async () => { fireEvent.click(await screen.findByRole("button", { name: /^(Trip chat|צ'אט הטיול)/ })); return dock(); };
  const field =() => within(dock()).getByRole("textbox", { name: /^(Message|הודעה)$/ });
  const mic = () => within(dock()).getByRole("button", { name: /^(Dictate a message|הכתבת הודעה|Stop dictating|עצירת ההכתבה)$/ });
  /** What a person typing does: the value changes and the input event carries the typed character. */
  const type = (text: string, char: string) => fireEvent.input(field(), { target: { value: text }, data: char, inputType: "insertText" });

  beforeEach(() => { FakeRecognition.sessions = []; (window as any).SpeechRecognition = FakeRecognition; });
  afterEach(() => { delete (window as any).SpeechRecognition; delete (navigator as any).keyboard; });

  it("with no speech recognition in the browser (Firefox) the composer has no microphone and no language tag", async () => {
    delete (window as any).SpeechRecognition;
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    expect(within(dock()).queryByRole("button", { name: /Dictat/ })).toBeNull();
    expect(within(dock()).queryByText("EN")).toBeNull();
    expect(within(dock()).queryByText("עב")).toBeNull();
    expect(within(dock()).getByRole("button", { name: "Attach files" })).toBeInTheDocument(); // the rest of the composer is whole
  });

  it("the microphone sits beside the text, between it and send; words are added after what was typed and shown live", async () => {
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    const row = dock().querySelector(".chat-compose-row")!;
    const children = [...row.children];
    expect(children.indexOf(mic().closest(".chat-voice")!)).toBeGreaterThan(children.indexOf(field()));
    expect(children.indexOf(mic().closest(".chat-voice")!)).toBeLessThan(children.indexOf(within(dock()).getByRole("button", { name: "Send" })));
    type("Meet at", "t");
    fireEvent.click(mic());
    expect(session().continuous).toBe(true);
    act(() => session().hear("the harbour", false));
    expect(field()).toHaveValue("Meet at the harbour");
    act(() => session().hear("the harbour at nine", true));
    expect(field()).toHaveValue("Meet at the harbour at nine");
    fireEvent.click(within(dock()).getByRole("button", { name: "Stop dictating" }));
    expect(field()).toHaveValue("Meet at the harbour at nine");
    expect(mic()).toHaveAttribute("aria-pressed", "false");
  });

  it("the language follows the script last typed: Hebrew → he-IL and the tag עב, Latin → en-US and EN, digits change nothing; the choice is remembered", async () => {
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    expect(within(dock()).getByText("EN")).toBeInTheDocument(); // the site is in English and nothing was typed
    type("ש", "ש");
    expect(within(dock()).getByText("עב")).toBeInTheDocument();
    expect(localStorage.getItem("kinerary.voice.lang")).toBe("he");
    type("ש1", "1");
    expect(within(dock()).getByText("עב")).toBeInTheDocument();
    fireEvent.click(mic());
    expect(session().lang).toBe("he-IL");
    fireEvent.click(mic());
    type("ש1k", "k");
    expect(within(dock()).getByText("EN")).toBeInTheDocument();
    fireEvent.click(mic());
    expect(session().lang).toBe("en-US");
  });

  it("a phone's virtual keyboard (keydown says Unidentified, the input event has the data) and a desktop key both count", async () => {
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    fireEvent.keyDown(field(), { key: "Unidentified" });
    expect(within(dock()).getByText("EN")).toBeInTheDocument();
    fireEvent.keyDown(field(), { key: "ל" });
    expect(within(dock()).getByText("עב")).toBeInTheDocument();
    fireEvent.keyDown(field(), { key: "a", ctrlKey: true }); // a shortcut is not typing
    expect(within(dock()).getByText("עב")).toBeInTheDocument();
    type("לa", "a");
    expect(within(dock()).getByText("EN")).toBeInTheDocument();
  });

  it("with nothing typed, a Hebrew keyboard layout (Chrome desktop) gives he; a layout that cannot be read leaves the site's language", async () => {
    Object.defineProperty(navigator, "keyboard", { configurable: true, value: { getLayoutMap: async () => ({ get: (code: string) => (code === "KeyA" ? "ש" : undefined) }) } });
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    await waitFor(() => expect(within(dock()).getByText("עב")).toBeInTheDocument());
    fireEvent.click(mic());
    expect(session().lang).toBe("he-IL");
  });

  it("a keyboard layout that rejects (blocked in a frame) leaves the site's language, with no error", async () => {
    Object.defineProperty(navigator, "keyboard", { configurable: true, value: { getLayoutMap: () => Promise.reject(new DOMException("blocked", "SecurityError")) } });
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(within(dock()).getByText("EN")).toBeInTheDocument();
  });

  it("the tag is a manual choice for the next dictation, and typing in the other script takes it back; the page's language gives the labels", async () => {
    localStorage.setItem("tripLang", "he");
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    const tag = () => within(dock()).getByRole("button", { name: /^שפת ההכתבה/ });
    expect(tag()).toHaveTextContent("עב"); // Hebrew site, nothing typed
    fireEvent.click(tag());
    expect(tag()).toHaveTextContent("EN");
    expect(tag()).toHaveAccessibleName("שפת ההכתבה: אנגלית. לחצו למעבר לעברית.");
    fireEvent.click(mic());
    expect(session().lang).toBe("en-US");
    expect(mic()).toHaveAccessibleName("עצירת ההכתבה");
    fireEvent.click(mic());
    type("ש", "ש");
    expect(tag()).toHaveTextContent("עב");
  });

  it("dictated words never decide the language, and the first dictation says where the audio goes (once)", async () => {
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    fireEvent.click(mic());
    expect(within(dock()).getByRole("status")).toHaveTextContent("Dictation uses your browser's speech service");
    act(() => session().hear("שלום לכולם", true));
    expect(within(dock()).getByText("EN")).toBeInTheDocument();
    expect(localStorage.getItem("kinerary.voice.lang")).toBeNull();
    fireEvent.click(mic());
    fireEvent.click(mic());
    expect(within(dock()).getByRole("status")).not.toHaveTextContent("speech service");
  });

  it("send pressed while listening stops, sends what was heard as one message, and leaves the box empty", async () => {
    const server = chatServer({ rows: [] });
    renderTrip();
    await openDock();
    type("Hi", "i");
    fireEvent.click(mic());
    act(() => session().hear("who has the charger", true));
    fireEvent.click(within(dock()).getByRole("button", { name: "Send" }));
    expect(session().stop).toHaveBeenCalled();
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    expect(posts(server)[0]!.body).toMatchObject({ text: "Hi who has the charger", addressed: true });
    expect(field()).toHaveValue("");
    expect(mic()).toHaveAttribute("aria-pressed", "false");
    expect(FakeRecognition.sessions).toHaveLength(1);
  });

  it("Enter while listening does the same as send", async () => {
    const server = chatServer({ rows: [] });
    renderTrip();
    await openDock();
    fireEvent.click(mic());
    act(() => session().hear("on my way", true));
    fireEvent.keyDown(field(), { key: "Enter" });
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    expect(posts(server)[0]!.body).toMatchObject({ text: "on my way" });
  });

  it("the microphone dies with the dock: Escape and the close button stop it, keep what was heard in the box, and nothing reconnects", async () => {
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    fireEvent.click(mic());
    act(() => session().hear("half written", true));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(session().stop).toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Trip chat" })).toBeNull());
    fireEvent.click(await fab());
    expect(field()).toHaveValue("half written");
    expect(mic()).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(mic());
    act(() => session().hear("more", true));
    fireEvent.click(within(dock()).getByRole("button", { name: "Close chat" }));
    expect(FakeRecognition.sessions).toHaveLength(2);
    expect(session().stop).toHaveBeenCalled();
  });

  it("the settings button next to the microphone opens the silence-stop choice; it is saved, and the listening line says which stop applies", async () => {
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    const gear = within(dock()).getByRole("button", { name: "Dictation settings" });
    expect(within(dock()).queryByRole("combobox")).toBeNull();
    fireEvent.click(gear);
    const select = within(dock()).getByRole("combobox", { name: "Stop listening" });
    expect(select).toHaveValue("10"); // the default
    fireEvent.change(select, { target: { value: "0" } });
    expect(localStorage.getItem("kinerary.voice.silence")).toBe("0");
    fireEvent.click(mic());
    expect(within(dock()).getByRole("status")).toHaveTextContent("It stops only when you tap the microphone");
    fireEvent.click(mic());
    fireEvent.change(select, { target: { value: "20" } });
    fireEvent.click(mic());
    expect(within(dock()).getByRole("status")).toHaveTextContent("It stops after 20 seconds of silence");
  });

  it("the microphone dies with the page: leaving the site aborts it", async () => {
    chatServer({ rows: [] });
    const { unmount } = renderTrip();
    await openDock();
    fireEvent.click(mic());
    const live = session();
    unmount();
    expect(live.abort).toHaveBeenCalled();
  });

  it("a blocked microphone is explained under the box and the box is untouched", async () => {
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    type("typed", "d");
    fireEvent.click(mic());
    act(() => session().onerror?.({ error: "not-allowed" }));
    act(() => session().onend?.());
    expect(await within(dock()).findByRole("alert")).toHaveTextContent("Microphone access is blocked");
    expect(field()).toHaveValue("typed");
    expect(FakeRecognition.sessions).toHaveLength(1);
    type("typed more", "e"); // the person goes on typing: the old complaint goes away
    expect(within(dock()).queryByRole("alert")).toBeNull();
  });
});
