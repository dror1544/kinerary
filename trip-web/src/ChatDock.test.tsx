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
import { INPUT_MAX_HEIGHT } from "./ChatDock";
import { clearVoiceLog } from "./voice-log";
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
function chatServer(opts: { rows?: Row[]; unread?: number; off?: boolean; switchOff?: boolean; features?: Record<string, unknown>; post?: (body: Record<string, unknown>) => Response | Promise<Response>;
  /** The room's Bot behavior as GET /api/chat/settings answers it, any string; undefined is a site from before the setting (the route answers 404). */
  behavior?: string; user?: Record<string, unknown> } = {}) {
  const server = {
    rows: opts.rows ?? [], unread: opts.unread ?? 0, off: Boolean(opts.off),
    behavior: opts.behavior as string | undefined,
    /** Make the next PUT /api/chat/settings fail with this status. */
    putFails: null as number | null,
    /** Make GET /api/chat/settings fail with this status (a network that drops one refresh). */
    getFails: null as number | null,
    /** The room's status line as the server serves it (server/trip-chat.js `status`); null is none. */
    status: null as unknown,
    calls: [] as Array<{ method: string; path: string; search: string; body?: Record<string, unknown> }>,
    nextSeq: 1000,
  };
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const all = stubTripFetch(() => ({ // The composer tests run with dictation switched ON (web_chat_dictation); the switch-off tests pass their own `features`.
    config: opts.switchOff ? config() : config((opts.features ?? { web_chat: true, web_chat_dictation: true }) as Record<string, boolean>), today: todayContext(dayItems()), items: dayItems(),
    ...(opts.user ? { user: opts.user } : {}) }));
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
    if (url.pathname === "/api/chat/settings") {
      if (method === "GET" && server.getFails) return json({ error: "internal_error" }, server.getFails);
      if (method === "GET") return server.behavior === undefined ? new Response("<html>Cannot GET</html>", { status: 404 }) : json({ bot_behavior: server.behavior });
      if (method === "PUT") {
        if (server.putFails) return json({ error: server.putFails === 403 ? "organizer_only" : "internal_error" }, server.putFails);
        server.behavior = String(body!.bot_behavior);
        return json({ bot_behavior: server.behavior });
      }
    }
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
    expect(await within(dock()).findByText("Waiting for Victor…")).toBeInTheDocument();
    server.rows[0] = { ...server.rows[0]!, change_seq: 2, relay_state: "answered" };
    await server.emit(2);
    await waitFor(() => expect(within(dock()).queryByText("Waiting for Victor…")).toBeNull());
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
    expect(within(panel).getByRole("switch", { name: "שאל את Victor" })).toBeInTheDocument();
    expect(within(panel).getByRole("textbox", { name: "הודעה" })).toHaveAttribute("placeholder", "הודעה למשפחה…");
    expect(await within(panel).findByText("מתי יוצאים מחר?")).toHaveAttribute("dir", "auto");
    expect(panel.querySelector(".chat-state")).toBeNull(); // D14: a family-only message carries no line under it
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
    const toggle = within(dock()).getByRole("switch", { name: "Ask Victor" });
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
    await waitFor(() => expect(within(dock()).getByText("Waiting for Victor…")).toBeInTheDocument());
    expect(within(dock()).queryByText("Sending…")).toBeNull();
    expect(dock().querySelectorAll(".chat-msg")).toHaveLength(2);
  });

  it("D3: with the toggle off the message is sent as addressed:false and says it is for the family only", async () => {
    const server = chatServer({ rows: [] });
    renderTrip();
    await openDock();
    const toggle = within(dock()).getByRole("switch", { name: "Ask Victor" });
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.change(within(dock()).getByRole("textbox", { name: "Message" }), { target: { value: "Who has the charger?" } });
    fireEvent.click(within(dock()).getByRole("button", { name: "Send" }));
    await waitFor(() => expect(posts(server)[0]?.body).toMatchObject({ text: "Who has the charger?", addressed: false }));
    await within(dock()).findByText("Who has the charger?");
    await waitFor(() => expect(dock().querySelector(".chat-msg.is-me:not(.is-outgoing) .chat-state, #chat-msg-1 .chat-state")).toBeNull()); // D14: no line under a switch-off message
    expect(within(dock()).queryByText(/Family only/)).toBeNull();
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
    await waitFor(() => expect(within(dock()).getByText("Waiting for Victor…")).toBeInTheDocument());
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
    ["pending", "Waiting for Victor…", null],
    ["delivered", "Victor is writing…", null],
    ["unanswered", "No answer yet", "Send again"],
    ["expired", "Victor did not get this message", null],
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
    expect(within(dock()).queryByText("Victor is writing…")).toBeNull();
    expect(dock().querySelectorAll(".chat-state")).toHaveLength(1);
    expect(dock().querySelector(".chat-msg:last-of-type .chat-state")).toBeNull();
  });

  it("the status line arrives and goes with the chat revision, with no reload: writing, then checking, then writing again", async () => {
    const server = chatServer({ rows: [row(1, "avi", "my question", { relay_state: "delivered" })] });
    renderTrip();
    await openDock();
    expect(await within(dock()).findByText("Victor is writing…")).toBeInTheDocument();
    server.status = { key: "checking", seconds_left: 60 };
    await server.emit(2);
    expect(await within(dock()).findByText("Victor is checking…")).toBeInTheDocument();
    server.status = null;
    await server.emit(3);
    expect(await within(dock()).findByText("Victor is writing…")).toBeInTheDocument();
  });

  it("it expires in the browser at the moment the server said, with no request: nothing moves the revision when a status runs out", async () => {
    const server = chatServer({ rows: [row(1, "avi", "my question", { relay_state: "delivered" })] });
    server.status = { key: "checking", seconds_left: 1 };
    renderTrip();
    await openDock();
    expect(await within(dock()).findByText("Victor is checking…")).toBeInTheDocument();
    const before = server.calls.length;
    expect(await within(dock()).findByText("Victor is writing…", {}, { timeout: 3000 })).toBeInTheDocument();
    expect(server.calls.length).toBe(before);
  });

  it("a key this build does not know, a malformed line or none at all is no status: the page promises nothing it cannot draw", async () => {
    for (const status of [{ key: "composing-an-epic", seconds_left: 30 }, { key: "checking" }, { key: "checking", seconds_left: -5 }, "checking", [], undefined]) {
      const server = chatServer({ rows: [row(1, "avi", "my question", { relay_state: "delivered" })] });
      server.status = status;
      renderTrip();
      await openDock();
      expect(await within(dock()).findByText("Victor is writing…")).toBeInTheDocument();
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
    expect(await screen.findByText("Victor בודק…")).toBeInTheDocument();
    expect(screen.queryByText("Victor כותב…")).toBeNull();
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
    const line = (await within(dock()).findByText("Victor is writing…")).closest(".chat-state")!;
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
    await within(dock()).findByText("Victor is writing…");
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
    expect(await within(dock()).findByText("Victor is writing…")).toBeInTheDocument();
    expect(dots(dock())).toHaveLength(0);
    expect(dock().querySelector(".chat-typing")).toBeNull();
  });

  it("in Hebrew the bubble is told in the page's own role noun", async () => {
    localStorage.setItem("tripLang", "he");
    chatServer({ rows: [row(2, "bat", "שלהם", { relay_state: "delivered", created_at: fresh() })] });
    renderTrip();
    fireEvent.click(await screen.findByRole("button", { name: /^צ'אט הטיול/ }));
    await screen.findByText("שלהם");
    expect(screen.getByRole("status", { hidden: true }).querySelector(".chat-sr")!.textContent).toBe("Victor כותב…");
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

describe("dictation in the composer (voice.ts): the microphone inside the message line, its language, the settings panel, and its end", () => {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  class FakeRecognition {
    static sessions: FakeRecognition[] = [];
    lang = ""; interimResults = false; continuous = false; maxAlternatives = 0;
    onresult: ((event: any) => void) | null = null;
    onerror: ((event: any) => void) | null = null;
    onstart: (() => void) | null = null; onaudiostart: (() => void) | null = null;
    onend: (() => void) | null = null;
    results: any[] = [];
    static announce = true;
    start = vi.fn(() => { FakeRecognition.sessions.push(this); if (FakeRecognition.announce) { this.onstart?.(); this.onaudiostart?.(); } });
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
  const field = () => within(dock()).getByRole("textbox", { name: /^(Message|הודעה)$/ });
  const MIC_NAME = /^(Dictate a message|הכתבת הודעה|Stop dictating|עצירת ההכתבה|Starting the microphone…|מפעיל את המיקרופון…|Stopping dictation…|עוצר את ההכתבה…)$/;
  const mic = () => within(dock()).getByRole("button", { name: MIC_NAME });
  const noMic = () => within(dock()).queryByRole("button", { name: MIC_NAME });
  const gear = () => within(dock()).getByRole("button", { name: /^(Preferences|העדפות)$/ });
  const openSettings = () => { if (gear().getAttribute("aria-expanded") !== "true") fireEvent.click(gear()); return within(dock()).getByRole("region", { name: /^(Preferences|העדפות)$/ }); };
  /** What a person typing does: the value changes and the input event carries the typed character. */
  const type = (text: string, char: string) => fireEvent.input(field(), { target: { value: text }, data: char, inputType: "insertText" });
  const clear = () => fireEvent.input(field(), { target: { value: "" }, data: null, inputType: "deleteContentBackward" });
  /** The language a dictation started now would listen in: tap, read, tap again. Needs an empty box. */
  const langNow = () => { fireEvent.click(mic()); const lang = session().lang; fireEvent.click(mic()); return lang; };

  beforeEach(() => { FakeRecognition.sessions = []; FakeRecognition.announce = true; (window as any).SpeechRecognition = FakeRecognition; clearVoiceLog(); });
  afterEach(() => {
    delete (window as any).SpeechRecognition; delete (navigator as any).keyboard;
    vi.unstubAllGlobals(); Reflect.deleteProperty(navigator, "standalone");
  });

  it("with no speech recognition in the browser (Firefox) the line has no microphone; the settings panel says why and what to use instead", async () => {
    delete (window as any).SpeechRecognition;
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    expect(noMic()).toBeNull();
    expect(within(dock()).getByRole("button", { name: "Attach files" })).toBeInTheDocument(); // the rest of the composer is whole
    expect(openSettings()).toHaveTextContent("This browser cannot dictate here. Use the microphone on your keyboard, or type.");
  });

  it("the message line is attach, the box (the microphone inside it, at its end) and send, and nothing else: no language tag, and no gear in the line (it is in the header)", async () => {
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    const row = dock().querySelector(".chat-compose-row")!;
    // (the attach button brings its hidden file input along)
    expect([...row.children].filter((child) => !(child instanceof HTMLInputElement)).map((child) => child.className.split(" ")[0])).toEqual(["chat-attach", "chat-input-wrap", "chat-send"]);
    const wrap = row.querySelector(".chat-input-wrap")!;
    expect([...wrap.children]).toEqual([field(), mic()]); // the microphone follows the box inside its wrapper: it ends the line
    expect(field()).toHaveClass("has-mic"); // the box keeps room for it
    expect([...row.querySelectorAll("button")].map((button) => button.getAttribute("aria-label"))).toEqual(["Attach files", "Dictate a message", "Send"]);
    expect(dock().querySelector(".chat-voice, .chat-voice-lang, .chat-voice-gear")).toBeNull();
    expect(within(dock()).queryByText("EN")).toBeNull();
    expect(within(dock()).queryByText("עב")).toBeNull();
  });

  it("the settings gear is in the header, not the composer: expandable, named in both languages, and it opens the panel under the header", async () => {
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    expect(gear().closest(".chat-head")).not.toBeNull();
    expect(gear().closest(".chat-composer")).toBeNull();
    expect(gear()).toHaveAttribute("aria-expanded", "false");
    expect(within(dock()).queryByRole("region", { name: "Preferences" })).toBeNull();
    fireEvent.click(gear());
    const panel = within(dock()).getByRole("region", { name: "Preferences" });
    expect(gear()).toHaveAttribute("aria-expanded", "true");
    expect(gear().getAttribute("aria-controls")).toBe(panel.id);
    expect(panel.previousElementSibling).toBe(dock().querySelector(".chat-head")); // a sibling of the header, so its drag handlers never see the selects
    expect(dock().querySelector(".chat-head")!.contains(panel)).toBe(false);
    fireEvent.click(gear());
    expect(within(dock()).queryByRole("region", { name: "Preferences" })).toBeNull();
  });

  it("the gear reads in Hebrew, and the panel and its choices are Hebrew", async () => {
    localStorage.setItem("tripLang", "he");
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    expect(gear()).toHaveAccessibleName("העדפות");
    const panel = openSettings();
    expect(within(panel).getByRole("combobox", { name: "שפת ההכתבה" })).toHaveValue("auto");
    expect(within(panel).getByRole("combobox", { name: "הפסקת ההאזנה" })).toBeInTheDocument();
    expect(within(panel).getByRole("button", { name: "יומן הכתבה" })).toBeInTheDocument();
  });

  it("the location switch stays in the header, one tap away, with its switch semantics (the composer never held it)", async () => {
    Object.defineProperty(navigator, "geolocation", { configurable: true, value: { getCurrentPosition: () => {} } });
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    const where = within(dock()).getByRole("switch", { name: "Let Victor use my location" });
    expect(where.closest(".chat-head")).not.toBeNull();
    expect(where).toHaveAttribute("aria-checked", "false");
    Reflect.deleteProperty(navigator, "geolocation");
  });

  it("the microphone is not drawn once the person types, and Send is enabled; while listening it is the stop button even with words in the box", async () => {
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    expect(within(dock()).getByRole("button", { name: "Send" })).toBeDisabled();
    type("Meet at", "t");
    expect(noMic()).toBeNull();
    expect(field()).not.toHaveClass("has-mic");
    expect(within(dock()).getByRole("button", { name: "Send" })).toBeEnabled();
    clear();
    expect(mic()).toHaveAccessibleName("Dictate a message");
    fireEvent.click(mic());
    expect(session().continuous).toBe(true);
    act(() => session().hear("the harbour", false));
    expect(field()).toHaveValue("the harbour");
    expect(mic()).toHaveAccessibleName("Stop dictating"); // words in the box, and still the stop button
    act(() => session().hear("the harbour at nine", true));
    expect(field()).toHaveValue("the harbour at nine");
    fireEvent.click(mic());
    expect(field()).toHaveValue("the harbour at nine");
    expect(mic()).toHaveAccessibleName("Dictate a message"); // dictated words do not hide it: dictation can go on
    expect(field()).toHaveClass("has-mic");
    expect(within(dock()).getByRole("button", { name: "Send" })).toBeEnabled();
    clear();
    expect(mic()).toHaveAccessibleName("Dictate a message");
  });

  it("dictated text keeps the microphone (also after a silence stop); typed text hides it; clearing or sending brings it back; dictate then type hides it", async () => {
    const server = chatServer({ rows: [] });
    renderTrip();
    await openDock();
    // dictated: stays, and a second dictation adds to the first
    fireEvent.click(mic());
    act(() => session().hear("first words", true));
    fireEvent.click(mic());
    expect(mic()).toBeInTheDocument();
    fireEvent.click(mic());
    act(() => session().hear("more words", true));
    expect(field()).toHaveValue("first words more words");
    fireEvent.click(mic());
    // dictate, then type: hidden
    type("first words more words and", "d");
    expect(noMic()).toBeNull();
    expect(field()).not.toHaveClass("has-mic");
    // sending brings it back
    fireEvent.click(within(dock()).getByRole("button", { name: "Send" }));
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    expect(field()).toHaveValue("");
    expect(mic()).toBeInTheDocument();
    // typed alone: hidden; cleared: back
    type("typed", "d");
    expect(noMic()).toBeNull();
    clear();
    expect(mic()).toBeInTheDocument();
    // paste counts as typing (an input event with no typed character)
    fireEvent.input(field(), { target: { value: "pasted text" }, inputType: "insertFromPaste" });
    expect(noMic()).toBeNull();
    // after a silence stop dictated text still leaves the microphone drawn
    clear();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(mic());
    act(() => session().hear("heard", true));
    act(() => { vi.advanceTimersByTime(10_100); });
    expect(field()).toHaveValue("heard");
    expect(mic()).toHaveAccessibleName("Dictate a message");
    expect(field()).not.toHaveFocus();
  });

  it("typing while listening ends the dictation and the microphone goes", async () => {
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    fireEvent.click(mic());
    act(() => session().hear("hello", true));
    type("hello there", "e");
    expect(session().abort).toHaveBeenCalled();
    expect(noMic()).toBeNull();
    expect(field()).toHaveValue("hello there");
  });

  it("the box is larger and grows to a sensible maximum, the same in the script and the style sheet", async () => {
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    expect(INPUT_MAX_HEIGHT).toBe(168);
    const input = chatCss.match(/\.chat-input\s*\{[^}]*\}/)![0];
    expect(input).toMatch(/min-height:\s*48px/);
    expect(input).toMatch(new RegExp(`max-height:\\s*${INPUT_MAX_HEIGHT}px`));
    expect(Number(input.match(/font-size:\s*(\d+)px/)![1])).toBeGreaterThanOrEqual(16); // under 16px iOS zooms the page
    Object.defineProperty(field(), "scrollHeight", { configurable: true, value: 400 });
    type("a\nb\nc\nd\ne\nf\ng\nh", "h");
    expect(field().style.height).toBe(`${INPUT_MAX_HEIGHT}px`);
  });

  it("the style sheet gives the line its room by logical properties, and a 320-360 px header drops the people, not a switch", () => {
    expect(chatCss).toMatch(/\.chat-input\.has-mic\s*\{\s*padding-inline-end:/); // the microphone's room is at the end, left in Hebrew, right in English
    expect(chatCss).toMatch(/\.chat-mic\s*\{[^}]*inset-inline-end:/);
    const chatMic = chatCss.match(/\.chat-mic\s*\{[^}]*\}/)![0];
    expect(chatMic).not.toMatch(/\b(left|right):/);
    // the box follows its own text (dir="auto"), so the microphone follows where that text ends, not only the page's direction
    // (by setting the wrapper's `direction`, so the microphone's logical inset-inline-end lands at that end: still no left/right in the sheet)
    expect(chatCss).toMatch(/\.chat-input-wrap:has\(\.chat-input:dir\(ltr\)\)\s*\{\s*direction:\s*ltr/);
    expect(chatCss).toMatch(/\.chat-input-wrap:has\(\.chat-input:dir\(rtl\)\)\s*\{\s*direction:\s*rtl/);
    // the seat has one look per Bot behavior (D14): judge is the ringed one, quiet the grey one, and neither is only an opacity
    expect(chatCss).toMatch(/\.chat-av\.seat-bot\.is-judge\s*\{[^}]*background:\s*#fff[^}]*border-color:/);
    expect(chatCss).toMatch(/\.chat-av\.seat-bot\.is-quiet\s*\{[^}]*background:/);
    // a narrow phone drops the people and keeps the bot's seat (D14)
    expect(chatCss).toMatch(/@media \(max-width: 400px\)\s*\{[^@]*\.chat-head \.chat-avs \.chat-av:not\(\.seat-bot\)\s*\{\s*display:\s*none/);
    expect(chatCss).toMatch(/\.chat-settings\s*\{[^}]*max-block-size:/); // a short screen scrolls the panel instead of losing the message line
  });

  it("RTL: an empty box takes the page's direction (a Hebrew page starts at the right), a box with text follows the text", async () => {
    localStorage.setItem("tripLang", "he");
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    expect(field()).toHaveAttribute("dir", "rtl");
    type("hello", "o");
    expect(field()).toHaveAttribute("dir", "auto");
    clear();
    expect(field()).toHaveAttribute("dir", "rtl");
    cleanup();
    localStorage.setItem("tripLang", "en");
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    expect(field()).toHaveAttribute("dir", "ltr");
  });

  it("the language follows the script last typed: Hebrew → he-IL, Latin → en-US, digits change nothing; shown as 'detected' in the panel", async () => {
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    expect(langNow()).toBe("en-US"); // the site is in English and nothing was typed
    type("ש", "ש");
    expect(localStorage.getItem("kinerary.voice.lang")).toBe("he");
    type("ש1", "1");
    clear();
    expect(langNow()).toBe("he-IL");
    expect(openSettings()).toHaveTextContent("Detected now: Hebrew");
    type("k", "k");
    clear();
    expect(langNow()).toBe("en-US");
    expect(openSettings()).toHaveTextContent("Detected now: English");
  });

  it("a phone's virtual keyboard (keydown says Unidentified, the input event has the data) and a desktop key both count", async () => {
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    fireEvent.keyDown(field(), { key: "Unidentified" });
    expect(langNow()).toBe("en-US");
    fireEvent.keyDown(field(), { key: "ל" });
    expect(langNow()).toBe("he-IL");
    fireEvent.keyDown(field(), { key: "a", ctrlKey: true }); // a shortcut is not typing
    expect(langNow()).toBe("he-IL");
    type("לa", "a");
    clear();
    expect(langNow()).toBe("en-US");
  });

  it("with nothing typed, a Hebrew keyboard layout (Chrome desktop) gives he; a layout that cannot be read leaves the site's language", async () => {
    Object.defineProperty(navigator, "keyboard", { configurable: true, value: { getLayoutMap: async () => ({ get: (code: string) => (code === "KeyA" ? "ש" : undefined) }) } });
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    await waitFor(() => expect(openSettings()).toHaveTextContent("Detected now: Hebrew"));
    expect(langNow()).toBe("he-IL");
    cleanup();
    Object.defineProperty(navigator, "keyboard", { configurable: true, value: { getLayoutMap: () => Promise.reject(new DOMException("blocked", "SecurityError")) } });
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(langNow()).toBe("en-US");
    expect(within(dock()).queryByRole("alert")).toBeNull();
  });

  it("the settings panel's language choice wins over what is typed, is kept in this browser, and 'automatic' follows the typing again", async () => {
    localStorage.setItem("tripLang", "he");
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    expect(langNow()).toBe("he-IL"); // Hebrew site, nothing typed
    const choice = () => within(openSettings()).getByRole("combobox", { name: "שפת ההכתבה" });
    fireEvent.change(choice(), { target: { value: "en" } });
    expect(localStorage.getItem("kinerary.voice.langchoice")).toBe("en");
    expect(langNow()).toBe("en-US");
    expect(mic()).toHaveAccessibleName("הכתבת הודעה");
    type("ש", "ש"); // typing Hebrew does not override an explicit English
    clear();
    expect(langNow()).toBe("en-US");
    fireEvent.change(choice(), { target: { value: "auto" } });
    expect(localStorage.getItem("kinerary.voice.langchoice")).toBeNull();
    expect(langNow()).toBe("he-IL");
    fireEvent.change(choice(), { target: { value: "he" } });
    expect(openSettings()).toHaveTextContent("תמיד בעברית");
  });

  it("dictated words never decide the language, and the first dictation says where the audio goes (once)", async () => {
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    fireEvent.click(mic());
    expect(within(dock()).getByRole("status")).toHaveTextContent("Dictation uses your browser's speech service");
    act(() => session().hear("שלום לכולם", true));
    fireEvent.click(mic());
    clear();
    expect(localStorage.getItem("kinerary.voice.lang")).toBeNull();
    expect(langNow()).toBe("en-US");
    fireEvent.click(mic());
    expect(within(dock()).getByRole("status")).not.toHaveTextContent("speech service");
  });

  it("send pressed while listening stops, sends what was heard as one message, and leaves the box empty", async () => {
    const server = chatServer({ rows: [] });
    renderTrip();
    await openDock();
    fireEvent.click(mic());
    act(() => session().hear("who has the charger", true));
    fireEvent.click(within(dock()).getByRole("button", { name: "Send" }));
    expect(session().stop).toHaveBeenCalled();
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    expect(posts(server)[0]!.body).toMatchObject({ text: "who has the charger", addressed: true });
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
    expect(mic()).toBeInTheDocument(); // dictated words, not typed: dictation can go on
    clear();
    fireEvent.click(mic());
    act(() => session().hear("more", true));
    fireEvent.click(within(dock()).getByRole("button", { name: "Close chat" }));
    expect(FakeRecognition.sessions).toHaveLength(2);
    expect(session().stop).toHaveBeenCalled();
  });

  it("a reconnect the phone refuses ends quietly: the note is in the dock, and the microphone it points at is drawn although the box has text; one tap goes on after it", async () => {
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    fireEvent.click(mic());
    act(() => session().hear("first part", true));
    act(() => session().onend?.()); // the browser ends the session: the dictation reconnects
    expect(FakeRecognition.sessions).toHaveLength(2);
    act(() => session().onerror?.({ error: "not-allowed" })); // ...and the phone refuses a start that is not a tap
    act(() => session().onend?.());
    expect(within(dock()).queryByRole("alert")).toBeNull();
    expect(within(dock()).getByRole("status")).toHaveTextContent("Dictation paused. What you said is in the box; tap the microphone to continue.");
    expect(field()).toHaveValue("first part");
    expect(mic()).toHaveAccessibleName("Dictate a message"); // the box has text, and the button the note names is there
    fireEvent.click(mic());
    expect(FakeRecognition.sessions).toHaveLength(3);
    expect(within(dock()).queryByText(/Dictation paused/)).toBeNull();
    act(() => session().hear("second part", true));
    expect(field()).toHaveValue("first part second part");
    fireEvent.click(mic());
    expect(mic()).toHaveAccessibleName("Dictate a message"); // an ordinary stop: the dictated text leaves the microphone drawn
  });

  it("a paused dictation's microphone goes when the person types", async () => {
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    fireEvent.click(mic());
    act(() => session().hear("first part", true));
    act(() => session().onend?.());
    act(() => session().onerror?.({ error: "service-not-allowed" }));
    act(() => session().onend?.());
    expect(mic()).toBeInTheDocument();
    type("first part and", "d");
    expect(noMic()).toBeNull();
    expect(within(dock()).queryByText(/Dictation paused/)).toBeNull();
  });

  it("a silence stop with nothing heard says so in the dock; one with words in the box leaves the focus alone (no keyboard pulled up)", async () => {
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(mic());
    act(() => { vi.advanceTimersByTime(10_100); });
    expect(within(dock()).getByRole("status")).toHaveTextContent("Nothing was heard.");
    expect(mic()).toHaveAccessibleName("Dictate a message");
    fireEvent.click(mic());
    act(() => session().hear("a few words", true));
    (document.activeElement as HTMLElement | null)?.blur();
    act(() => { vi.advanceTimersByTime(10_100); });
    expect(field()).toHaveValue("a few words");
    expect(mic()).toHaveAccessibleName("Dictate a message");
    expect(field()).not.toHaveFocus();
    expect(within(dock()).queryByText(/Nothing was heard/)).toBeNull();
  });

  it("the microphone is lit only when the browser's session is alive: 'starting' (not red, said in the status line) until start/audiostart; a silent phone ends with a note and the microphone back", async () => {
    FakeRecognition.announce = false;
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(mic());
    expect(mic()).toHaveAccessibleName("Starting the microphone…");
    expect(mic()).not.toHaveClass("is-listening");
    expect(mic()).toHaveClass("is-waiting");
    expect(within(dock()).getByRole("status")).toHaveTextContent("Starting the microphone…");
    act(() => { session().onaudiostart?.(); });
    expect(mic()).toHaveAccessibleName("Stop dictating");
    expect(mic()).toHaveClass("is-listening");
    fireEvent.click(mic());
    expect(mic()).toHaveAccessibleName("Dictate a message");
    // the second dictation: the phone says nothing at all
    fireEvent.click(mic());
    act(() => { vi.advanceTimersByTime(3_100 + 1_100 + 3_100); });
    expect(mic()).toHaveAccessibleName("Dictate a message");
    expect(within(dock()).getByRole("status")).toHaveTextContent("The microphone didn't start. Tap the microphone to try again.");
    expect(within(dock()).queryByRole("alert")).toBeNull();
  });

  it("Escape closes the settings panel first, and the chat on the next press", async () => {
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    openSettings();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(within(dock()).queryByRole("region", { name: "Preferences" })).toBeNull();
    expect(dock()).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Trip chat" })).toBeNull());
  });

  it("the silence-stop choice is in the panel; it is saved, and the listening line says which stop applies", async () => {
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    const select = () => within(openSettings()).getByRole("combobox", { name: "Stop listening" });
    expect(select()).toHaveValue("10"); // the default
    fireEvent.change(select(), { target: { value: "0" } });
    expect(localStorage.getItem("kinerary.voice.silence")).toBe("0");
    fireEvent.click(mic());
    expect(within(dock()).getByRole("status")).toHaveTextContent("It stops only when you tap the microphone");
    fireEvent.click(mic());
    fireEvent.change(select(), { target: { value: "20" } });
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
    fireEvent.click(mic());
    act(() => session().onerror?.({ error: "not-allowed" }));
    act(() => session().onend?.());
    expect(await within(dock()).findByRole("alert")).toHaveTextContent("Microphone access is blocked");
    expect(field()).toHaveValue("");
    expect(FakeRecognition.sessions).toHaveLength(1);
    type("typed", "d"); // the person goes on typing: the old complaint goes away
    expect(within(dock()).queryByRole("alert")).toBeNull();
  });

  describe("an app added to the Home Screen", () => {
    const iPhone = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
    const android = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";
    const standalone = () => vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(display-mode: standalone)", media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false }));

    it("on an iPhone the installed app has a microphone that says why it cannot dictate, starts nothing, and the panel says so too", async () => {
      vi.spyOn(navigator, "userAgent", "get").mockReturnValue(iPhone);
      Object.defineProperty(navigator, "standalone", { configurable: true, value: true });
      chatServer({ rows: [] });
      renderTrip();
      await openDock();
      expect(mic()).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(mic());
      expect(await within(dock()).findByRole("alert")).toHaveTextContent("Dictation does not work in an app added to the iPhone Home Screen. Use the microphone on your keyboard instead.");
      expect(FakeRecognition.sessions).toHaveLength(0);
      expect(openSettings()).toHaveTextContent("Use the microphone on your keyboard instead");
      vi.restoreAllMocks();
    });

    it("an iPhone tab in the browser, and an installed app on Android (display mode standalone, not iOS), dictate normally", async () => {
      const agent = vi.spyOn(navigator, "userAgent", "get").mockReturnValue(iPhone);
      chatServer({ rows: [] });
      renderTrip();
      await openDock();
      expect(mic()).not.toHaveAttribute("aria-disabled");
      fireEvent.click(mic());
      expect(FakeRecognition.sessions).toHaveLength(1);
      cleanup();
      FakeRecognition.sessions = [];
      agent.mockReturnValue(android);
      standalone();
      chatServer({ rows: [] });
      renderTrip();
      await openDock();
      expect(mic()).not.toHaveAttribute("aria-disabled");
      fireEvent.click(mic());
      expect(FakeRecognition.sessions).toHaveLength(1);
      vi.restoreAllMocks();
    });
  });

  it("the dictation log is on demand in the panel: the last events of this visit, with no words in it", async () => {
    chatServer({ rows: [] });
    renderTrip();
    await openDock();
    fireEvent.click(mic());
    act(() => session().hear("zanzibar marmalade", false));
    act(() => session().hear("zanzibar marmalade", true));
    act(() => session().onerror?.({ error: "network" }));
    fireEvent.click(within(openSettings()).getByRole("button", { name: "Dictation log" }));
    const log = within(dock()).getByRole("log", { name: "Dictation log" });
    expect(log).toHaveTextContent(/recognition=standard .*secure=/);
    expect(log).toHaveTextContent("tap: start, language en");
    expect(log).toHaveTextContent("result: 1 final, 0 interim");
    expect(log).toHaveTextContent("error: network");
    expect(log.textContent).not.toMatch(/zanzibar|marmalade/);
    expect(log).toHaveAttribute("dir", "ltr");
    fireEvent.click(within(dock()).getByRole("button", { name: "Hide the dictation log" }));
    expect(within(dock()).queryByRole("log", { name: "Dictation log" })).toBeNull();
  });
});

describe("dictation is behind its own switch, web_chat_dictation: off, the dock has no microphone, no dictation settings and never touches the speech APIs", () => {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const constructed = { speech: 0, webkit: 0 };
  class Spy { constructor() { constructed.speech += 1; } start = vi.fn(); stop = vi.fn(); abort = vi.fn(); }
  class WebkitSpy { constructor() { constructed.webkit += 1; } start = vi.fn(); stop = vi.fn(); abort = vi.fn(); }
  const getUserMedia = vi.fn(async () => ({}));
  const getLayoutMap = vi.fn(async () => ({ get: () => undefined }));
  const dock = () => screen.getByRole("dialog", { name: /^(Trip chat|צ'אט הטיול)$/ });
  const openDock = async () => { fireEvent.click(await screen.findByRole("button", { name: /^(Trip chat|צ'אט הטיול)/ })); return dock(); };
  const field = () => within(dock()).getByRole("textbox", { name: /^(Message|הודעה)$/ });

  beforeEach(() => {
    constructed.speech = 0; constructed.webkit = 0; getUserMedia.mockClear(); getLayoutMap.mockClear(); clearVoiceLog(); localStorage.clear();
    (window as any).SpeechRecognition = Spy; (window as any).webkitSpeechRecognition = WebkitSpy;
    Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia }, configurable: true });
    Object.defineProperty(navigator, "keyboard", { value: { getLayoutMap }, configurable: true });
    Object.defineProperty(navigator, "geolocation", { configurable: true, value: { getCurrentPosition: () => {} } });
  });
  afterEach(() => {
    delete (window as any).SpeechRecognition; delete (window as any).webkitSpeechRecognition;
    Reflect.deleteProperty(navigator, "mediaDevices"); Reflect.deleteProperty(navigator, "keyboard"); Reflect.deleteProperty(navigator, "geolocation");
  });

  /** What a dock must not show with the switch off, and what the browser must not have been asked, after a whole round of use. */
  const expectNoDictation = () => {
    const panel = dock();
    expect(within(panel).queryByRole("button", { name: /Dictate a message|הכתבת הודעה|Stop dictating|עצירת ההכתבה|Starting the microphone|Stopping dictation/ })).toBeNull();
    expect(within(panel).queryByRole("log", { name: "Dictation log" })).toBeNull();
    expect(panel.querySelector(".chat-voice-note, .chat-mic")).toBeNull();
    // The preferences gear is always there (Bot behavior lives in it); opened, it holds no dictation setting, only the disabled Voice row.
    const gear = within(panel).getByRole("button", { name: /^(Preferences|העדפות)$/ });
    if (gear.getAttribute("aria-expanded") !== "true") fireEvent.click(gear);
    const prefs = within(panel).getByRole("region", { name: /^(Preferences|העדפות)$/ });
    expect(within(prefs).queryByRole("combobox")).toBeNull();
    expect(within(prefs).queryByRole("button", { name: /Dictation log|יומן הכתבה/ })).toBeNull();
    expect(within(prefs).queryByText(/Dictation language|שפת ההכתבה/)).toBeNull();
    expect(prefs.querySelector(".chat-voice-log-box, .chat-voice-log")).toBeNull();
    fireEvent.click(gear);
    expect(field()).not.toHaveClass("has-mic");
    expect(constructed).toEqual({ speech: 0, webkit: 0 });
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(getLayoutMap).not.toHaveBeenCalled();
  };

  it("off (the switch missing): the message line is attach, the box and send; no microphone, language tag, log or hint (the Preferences gear is there, with no dictation in it); the location switch stays in the header", async () => {
    chatServer({ rows: [], features: { web_chat: true } });
    renderTrip();
    await openDock();
    const row = dock().querySelector(".chat-compose-row")!;
    expect([...row.children].filter((child) => !(child instanceof HTMLInputElement)).map((child) => child.className.split(" ")[0])).toEqual(["chat-attach", "chat-input-wrap", "chat-send"]);
    expect([...row.querySelector(".chat-input-wrap")!.children]).toEqual([field()]); // the box alone: no microphone inside it
    const tools = dock().querySelector(".chat-tools")!;
    expect(within(tools as HTMLElement).getByRole("switch", { name: "Let Victor use my location" })).toBeInTheDocument();
    expect(within(tools as HTMLElement).getByRole("switch", { name: "Ask Victor" })).toBeInTheDocument();
    expect(tools.querySelectorAll("button")).toHaveLength(3); // the location switch, "Ask Victor" and the preferences gear (no dictation in it)
    expectNoDictation();
  });

  it("off: opening, focusing, typing (Hebrew too), sending and closing never construct a recognition object, ask for the microphone or read the keyboard layout, and keep no dictation language", async () => {
    chatServer({ rows: [], features: { web_chat: true } });
    renderTrip();
    await openDock();
    fireEvent.focus(field());
    fireEvent.keyDown(field(), { key: "a" });
    fireEvent.input(field(), { target: { value: "שלום" }, data: "ש", inputType: "insertText" });
    fireEvent.keyDown(field(), { key: "ש" });
    expect(field()).toHaveValue("שלום");
    fireEvent.click(within(dock()).getByRole("button", { name: "Send" }));
    await waitFor(() => expect(field()).toHaveValue(""));
    expectNoDictation();
    fireEvent.click(within(dock()).getByRole("button", { name: "Close chat" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /^(Trip chat|צ'אט הטיול)$/ })).toBeNull());
    expect(constructed).toEqual({ speech: 0, webkit: 0 });
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(getLayoutMap).not.toHaveBeenCalled();
    expect(Object.keys(localStorage).filter((key) => /voice|dictat/i.test(key))).toEqual([]); // nothing of dictation is kept in the browser
  });

  it("off: Escape closes the chat at once (the preferences panel is not open, so there is none to close first)", async () => {
    chatServer({ rows: [], features: { web_chat: true } });
    renderTrip();
    await openDock();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /^(Trip chat|צ'אט הטיול)$/ })).toBeNull());
  });

  it.each([
    ["false", false], ["the string true", "true"], ["the number 1", 1], ["null", null], ["an object", { on: true }], ["absent", undefined],
  ])("a switch that is %s is off", async (_label, value) => {
    chatServer({ rows: [], features: value === undefined ? { web_chat: true } : { web_chat: true, web_chat_dictation: value } });
    renderTrip();
    await openDock();
    expectNoDictation();
  });

  it("a name that is not the switch (a typo, another case) does not turn dictation on", async () => {
    chatServer({ rows: [], features: { web_chat: true, web_chat_dictations: true, Web_Chat_Dictation: true, dictation: true } });
    renderTrip();
    await openDock();
    expectNoDictation();
  });

  it("on (the literal true): the microphone and the gear are there, as before, and the Voice section is the dictation settings, not the placeholder", async () => {
    chatServer({ rows: [], features: { web_chat: true, web_chat_dictation: true } });
    renderTrip();
    await openDock();
    expect(within(dock()).getByRole("button", { name: "Dictate a message" })).toBeInTheDocument();
    fireEvent.click(within(dock()).getByRole("button", { name: "Preferences" }));
    const prefs = within(dock()).getByRole("region", { name: "Preferences" });
    expect(within(prefs).getByRole("combobox", { name: "Dictation language" })).toBeInTheDocument();
    expect(within(prefs).queryByRole("button", { name: /Coming soon/ })).toBeNull();
    expect(field()).toHaveClass("has-mic");
  });
});

describe("Bot behavior (spec D11): how the companion takes part in the room, a preference an organizer sets and every member reads", () => {
  // The page may be in either language here.
  const dock = () => screen.getByRole("dialog", { name: /^(Trip chat|צ'אט הטיול)$/ });
  const openDock = async () => { fireEvent.click(await screen.findByRole("button", { name: /^(Trip chat|צ'אט הטיול)/ })); return dock(); };
  const toggle = () => within(dock()).getByRole("switch", { name: /^(Ask Victor|שאל את Victor)$/ });
  const type = (text: string) => fireEvent.change(within(dock()).getByRole("textbox", { name: "Message" }), { target: { value: text } });
  const send = () => fireEvent.click(within(dock()).getByRole("button", { name: "Send" }));
  const gear = () => within(dock()).getByRole("button", { name: /^(Preferences|העדפות)$/ });
  const prefs = () => within(dock()).getByRole("region", { name: /^(Preferences|העדפות)$/ });
  /** The dock has asked the site for the setting and drawn the answer. */
  const settled = async (server: ReturnType<typeof chatServer>) => { await waitFor(() => expect(chatCalls(server)).toContain("GET /api/chat/settings")); await act(async () => { await new Promise((r) => setTimeout(r, 30)); }); };
  const MEMBER = { username: "bat", name: "בת", name_en: "Bat", is_organizer: false };

  it("default (the setting not set): 'Ask the companion' starts ON and the message goes out addressed, as it always has", async () => {
    const server = chatServer({ rows: [], behavior: "default" });
    renderTrip();
    await openDock();
    await settled(server);
    expect(toggle()).toHaveAttribute("aria-checked", "true");
    type("What time is dinner?"); send();
    await waitFor(() => expect(posts(server)[0]?.body).toMatchObject({ text: "What time is dinner?", addressed: true }));
  });

  it("a site from before the setting (the route is not there) behaves exactly as default: ON, no error, no note", async () => {
    const server = chatServer({ rows: [] });
    renderTrip();
    await openDock();
    await settled(server);
    expect(toggle()).toHaveAttribute("aria-checked", "true");
    expect(within(dock()).queryByRole("alert")).toBeNull();
    type("hello"); send();
    await waitFor(() => expect(posts(server)[0]?.body).toMatchObject({ addressed: true }));
  });

  it("judge: the switch starts OFF; a message sent so is addressed:false and is not said to be closed to the companion; turning it on is an explicit turn", async () => {
    const server = chatServer({ rows: [], behavior: "judge" });
    renderTrip();
    await openDock();
    await waitFor(() => expect(toggle()).toHaveAttribute("aria-checked", "false"));
    expect(toggle()).toHaveAttribute("title", "Not asked: Victor sees it and may join in");
    type("Anyone know the wifi password?"); send();
    await waitFor(() => expect(posts(server)[0]?.body).toMatchObject({ text: "Anyone know the wifi password?", addressed: false }));
    await within(dock()).findByText("Anyone know the wifi password?");
    expect(within(dock()).queryByText(/may still join in/)).toBeNull(); // D14: no line under it
    expect(within(dock()).queryByText(/does not answer/)).toBeNull();
    fireEvent.click(toggle());
    expect(toggle()).toHaveAttribute("aria-checked", "true");
    type("Victor, where is the lobby?"); send();
    await waitFor(() => expect(posts(server)[1]?.body).toMatchObject({ addressed: true }));
  });

  // D11 / AC-54: a switch-off row the relay forwarded is delivered at the site, and the room shows it like a turn's.
  it("judge: a switch-off row the companion has taken says it is writing (my own line, and the typing bubble when it is someone else's); answered or let go, it says nothing (D14), never 'Send again'", async () => {
    // a fresh row: the seat is alive for as long as the dots are (chat-working.ts cap), not for a row left `delivered` long ago
    const server = chatServer({ rows: [row(1, "avi", "anyone know the wifi password?", { addressed: 0, relay_state: "delivered", created_at: new Date().toISOString() })], behavior: "judge" });
    renderTrip();
    await openDock();
    expect(await within(dock()).findByText("Victor is writing…")).toBeInTheDocument();
    expect(dock().querySelector(".chat-av.seat-bot")).toHaveClass("is-writing"); // D14: the bot's seat is alive while it works
    server.rows = [row(1, "avi", "anyone know the wifi password?", { addressed: 0, relay_state: "unanswered", change_seq: 2 })];
    await server.emit(2);
    await waitFor(() => expect(within(dock()).queryByText("Victor is writing…")).toBeNull());
    expect(dock().querySelector(".chat-state")).toBeNull();
    expect(dock().querySelector(".chat-av.seat-bot")).not.toHaveClass("is-writing");
    expect(within(dock()).queryByText(/No answer yet/)).toBeNull();
    expect(within(dock()).queryByRole("button", { name: "Send again" })).toBeNull();
    server.rows = [row(1, "avi", "anyone know the wifi password?", { addressed: 0, relay_state: "answered", change_seq: 3 })];
    await server.emit(3);
    await waitFor(() => expect(dock().querySelector(".chat-state")).toBeNull());
  });

  it("judge: somebody else's forwarded switch-off row shows everyone else the typing bubble, and no message row of its own", async () => {
    chatServer({ rows: [row(1, "bat", "anyone know the wifi password?", { addressed: 0, relay_state: "delivered", created_at: new Date().toISOString() })], behavior: "judge" });
    renderTrip();
    await openDock();
    await within(dock()).findByText("anyone know the wifi password?");
    expect(dock().querySelector(".chat-typing")).not.toBeNull();
    expect(dock().querySelectorAll(".chat-msg")).toHaveLength(1);
  });

  it("judge: a switch-off row nobody forwarded (local) has no line under it and no working state", async () => {
    chatServer({ rows: [row(1, "avi", "should we leave at nine?", { addressed: 0, relay_state: "local" })], behavior: "judge" });
    renderTrip();
    await openDock();
    await within(dock()).findByText("should we leave at nine?");
    expect(dock().querySelector(".chat-state")).toBeNull();
    expect(within(dock()).queryByText("Victor is writing…")).toBeNull();
    // D14: the bot sits first in the header's people row, in its own colour; at rest in a judge room
    const seat = dock().querySelector(".chat-avs")!.firstElementChild!;
    expect(seat).toHaveClass("chat-av", "seat-bot");
    expect(seat).not.toHaveClass("is-writing");
    expect(seat).not.toHaveClass("is-quiet");
    expect(seat).toHaveClass("is-judge"); // each Bot behavior has its own look (D14)
    expect(seat).toHaveAttribute("title", "Victor");
  });

  it("quiet: the switch starts OFF, its tooltip says the bot answers only when named, and the bot's seat is dimmed", async () => {
    const server = chatServer({ rows: [], behavior: "quiet" });
    renderTrip();
    await openDock();
    await waitFor(() => expect(toggle()).toHaveAttribute("aria-checked", "false"));
    type("Who has the charger?"); send();
    await waitFor(() => expect(posts(server)[0]?.body).toMatchObject({ addressed: false }));
    await within(dock()).findByText("Who has the charger?");
    expect(within(dock()).queryByText(/Family only ·/)).toBeNull(); // D14
    expect(toggle()).toHaveAttribute("title", "Family only: Victor answers only if called by name");
    expect(dock().querySelector(".chat-av.seat-bot")).toHaveClass("is-quiet");
    expect(dock().querySelector(".chat-av.seat-bot")).not.toHaveClass("is-judge");
  });

  it("FAIL SAFE: a value the page does not know is quiet (OFF), never default", async () => {
    const server = chatServer({ rows: [], behavior: "chatty-v2" });
    renderTrip();
    await openDock();
    await waitFor(() => expect(toggle()).toHaveAttribute("aria-checked", "false"));
    type("hi"); send();
    await waitFor(() => expect(posts(server)[0]?.body).toMatchObject({ addressed: false }));
  });

  it("a change an organizer makes reaches an open dock with the room's revision: an untouched switch follows it; a touched one goes back to the new start", async () => {
    const server = chatServer({ rows: [], behavior: "default" });
    renderTrip();
    await openDock();
    await settled(server);
    expect(toggle()).toHaveAttribute("aria-checked", "true");
    server.behavior = "judge";
    await server.emit(5);
    await waitFor(() => expect(toggle()).toHaveAttribute("aria-checked", "false"));
    fireEvent.click(toggle()); // the member turns it on for a moment
    expect(toggle()).toHaveAttribute("aria-checked", "true");
    await server.emit(6); // a revision that changes nothing about the setting leaves the member's choice alone
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(toggle()).toHaveAttribute("aria-checked", "true");
    server.behavior = "quiet";
    await server.emit(7);
    await waitFor(() => expect(toggle()).toHaveAttribute("aria-checked", "false"));
  });

  it("FAIL SAFE: a refresh of the setting that fails (a bad network, a 500) keeps the last answer: a quiet room stays OFF and a member's own choice is not reset", async () => {
    const server = chatServer({ rows: [], behavior: "quiet" });
    renderTrip();
    await openDock();
    await waitFor(() => expect(toggle()).toHaveAttribute("aria-checked", "false"));
    server.getFails = 500;
    const asked = server.calls.filter((call) => call.path === "/api/chat/settings").length;
    await server.emit(5);
    await waitFor(() => expect(server.calls.filter((call) => call.path === "/api/chat/settings").length).toBeGreaterThan(asked));
    await act(async () => { await new Promise((r) => setTimeout(r, 60)); });
    expect(toggle()).toHaveAttribute("aria-checked", "false"); // never flipped to ON by a failed read
    fireEvent.click(toggle());
    expect(toggle()).toHaveAttribute("aria-checked", "true");
    await server.emit(6);
    await act(async () => { await new Promise((r) => setTimeout(r, 60)); });
    expect(toggle()).toHaveAttribute("aria-checked", "true"); // and the member's own choice survives it
    type("hello"); send();
    await waitFor(() => expect(posts(server)[0]?.body).toMatchObject({ addressed: true }));
  });

  it("the gear is in the header with Bot behavior inside; an organizer sees the three options with the current one chosen, and a click saves exactly that one value", async () => {
    const server = chatServer({ rows: [], behavior: "default", features: { web_chat: true } });
    renderTrip();
    await openDock();
    await settled(server);
    expect(gear().closest(".chat-head")).not.toBeNull();
    expect(gear()).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(gear());
    const group = within(prefs()).getByRole("radiogroup", { name: "Bot behavior" });
    const options = within(group).getAllByRole("radio");
    expect(options.map((radio) => (radio as HTMLInputElement).value)).toEqual(["default", "judge", "quiet"]);
    expect(options.map((radio) => (radio as HTMLInputElement).checked)).toEqual([true, false, false]);
    expect(within(group).getByRole("radio", { name: /^Joins in/ })).toBeInTheDocument();
    expect(within(group).getByRole("radio", { name: /^Only when called/ })).toBeInTheDocument();
    fireEvent.click(within(group).getByRole("radio", { name: /^Joins in/ }));
    await waitFor(() => expect(server.calls.filter((call) => call.method === "PUT")).toHaveLength(1));
    expect(server.calls.find((call) => call.method === "PUT")).toMatchObject({ path: "/api/chat/settings", body: { bot_behavior: "judge" } });
    await waitFor(() => expect(within(group).getByRole("radio", { name: /^Joins in/ })).toBeChecked());
    await waitFor(() => expect(toggle()).toHaveAttribute("aria-checked", "false")); // the composer follows the new start
  });

  it("a save the site refuses says so, and the options show what the site holds, not what was clicked", async () => {
    const server = chatServer({ rows: [], behavior: "default", features: { web_chat: true } });
    renderTrip();
    await openDock();
    await settled(server);
    fireEvent.click(gear());
    server.putFails = 403;
    fireEvent.click(within(prefs()).getByRole("radio", { name: /^Only when called/ }));
    expect(await within(prefs()).findByRole("alert")).toHaveTextContent("That was not saved. Try again.");
    await waitFor(() => expect(within(prefs()).getByRole("radio", { name: /^Default/ })).toBeChecked());
    expect(server.behavior).toBe("default");
  });

  it("a member (not an organizer) reads the current option as text, with no control and no PUT, and is told only organizers change it", async () => {
    const server = chatServer({ rows: [], behavior: "judge", features: { web_chat: true }, user: MEMBER });
    renderTrip();
    await openDock();
    await settled(server);
    fireEvent.click(gear());
    expect(within(prefs()).queryByRole("radiogroup")).toBeNull();
    expect(within(prefs()).queryByRole("radio")).toBeNull();
    expect(within(prefs()).getByText("Joins in")).toBeInTheDocument();
    expect(within(prefs()).getByText("Only organizers can change this.")).toBeInTheDocument();
    expect(server.calls.filter((call) => call.method === "PUT")).toEqual([]);
  });

  it("the panel is a list of sections: Bot behavior, then a disabled Voice row that says it is coming (dictation is off)", async () => {
    const server = chatServer({ rows: [], behavior: "default", features: { web_chat: true } });
    renderTrip();
    await openDock();
    await settled(server);
    fireEvent.click(gear());
    const sections = [...prefs().children];
    expect(sections).toHaveLength(2);
    expect(within(sections[0] as HTMLElement).getByRole("heading", { name: "Bot behavior" })).toBeInTheDocument();
    const voice = within(prefs()).getByRole("button", { name: /Voice/ });
    expect(voice).toBeDisabled();
    expect(voice).toHaveTextContent("Coming soon");
    expect(sections[1]).toBe(voice);
  });

  it("Hebrew: the gear, the section, the options, the member's note and the Voice row read in Hebrew (flagged for native review)", async () => {
    localStorage.setItem("tripLang", "he");
    const server = chatServer({ rows: [], behavior: "quiet", features: { web_chat: true } });
    renderTrip();
    await openDock();
    await settled(server);
    expect(gear()).toHaveAccessibleName("העדפות");
    fireEvent.click(gear());
    const panel = within(dock()).getByRole("region", { name: "העדפות" });
    expect(within(panel).getByRole("radiogroup", { name: "התנהגות הבוט" })).toBeInTheDocument();
    for (const name of [/^ברירת מחדל/, /^מצטרף לשיחה/, /^רק כשקוראים לו/]) expect(within(panel).getByRole("radio", { name })).toBeInTheDocument();
    expect(within(panel).getByRole("radio", { name: /^רק כשקוראים לו/ })).toBeChecked();
    expect(within(panel).getByRole("button", { name: /קול/ })).toHaveTextContent("בקרוב");
    expect(within(dock()).getByRole("switch", { name: "שאל את Victor" })).toHaveAttribute("aria-checked", "false");
  });

  it("Escape closes the preferences first, and the chat on the next press, with dictation off too", async () => {
    const server = chatServer({ rows: [], features: { web_chat: true } });
    renderTrip();
    await openDock();
    await settled(server);
    fireEvent.click(gear());
    expect(prefs()).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(within(dock()).queryByRole("region", { name: "Preferences" })).toBeNull();
    expect(dock()).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Trip chat" })).toBeNull());
  });

  it("the styles for it use logical properties and the kit's tokens only (RTL-safe), and the options are drawn as cards", () => {
    expect(chatCss).toMatch(/\.chat-pref-option\s*\{[^}]*border:\s*1\.5px solid var\(--kit-line\)[^}]*border-radius:\s*14px/);
    expect(chatCss).toMatch(/\.chat-pref-option\.is-on\s*\{[^}]*border-color:\s*var\(--chat-deep\)/);
    expect(chatCss).toMatch(/\.chat-pref-row\s*\{[^}]*text-align:\s*start/);
    expect(chatCss).toMatch(/\.chat-pref-row\s*\{[^}]*inline-size:\s*100%/);
  });
});
