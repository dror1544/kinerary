/**
 * Reply to a message in the trip chat (docs/specs/sprint-10/x-web-chat-private-conversations.md, slice S0, decision D-7; AC-20 and AC-21
 * in the room as it is today). The whole App against a fetch stand-in for server/trip-chat.js, as ChatDock.test.tsx does; the site's half
 * (what is stored, what is quoted to whom, what is refused) is tests/trip-chat-reply.test.js.
 *
 * What is pinned: the switch (`web_chat_reply`, off: no button, no swipe, no bar), the reply button as a real button reachable by
 * keyboard with a name, the touch swipe in the READING direction (mirrored in Hebrew, touch only, sideways only, far enough), the quote bar
 * above the composer with its cancel (and Escape), the POST carrying `reply_to_seq`, the sent message's quote, the jump to the original
 * (paging back through older messages when it is not loaded, and saying so when it is not there), a quote that is "not available", and a
 * refused reply being a failure of its own with its own way out.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config, dayItems, renderTrip, stubTripFetch, todayContext, useJsdomBasics } from "./test/video-fixtures";

const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");
const chatCss = css.slice(css.indexOf("/* chat:start */"), css.indexOf("/* chat:end */"));

vi.mock("./event-stream", () => ({ startEventStream: () => () => {} }));

type Row = {
  seq: number; change_seq: number; author_kind: string; author: string | null; text: string; blocks: null; attachments?: unknown[];
  addressed: 0 | 1; relay_state: string; created_at: string; audience?: string; reply_to?: unknown;
};
const T0 = Date.parse("2026-12-03T09:00:00Z");
function row(seq: number, author: string | null, text: string, extra: Partial<Row> = {}): Row {
  return {
    seq, change_seq: seq, author_kind: author === "companion" ? "companion" : author === "system" ? "system" : "member",
    author: author === "companion" || author === "system" ? null : author,
    text, blocks: null, addressed: 0, relay_state: "local", created_at: new Date(T0 + seq * 60_000).toISOString(), ...extra,
  };
}

const ON = { web_chat: true, web_chat_reply: true };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** server/trip-chat.js as far as the browser can tell: pages, changes, read, and a POST that stores a reply with the quote the site would build. */
function chatServer(opts: { rows?: Row[]; features?: Record<string, boolean>; post?: (body: Record<string, unknown>) => Response | Promise<Response> } = {}) {
  const server = { rows: opts.rows ?? [], calls: [] as Array<{ method: string; path: string; body?: Record<string, unknown> }>, nextSeq: 1000 };
  const all = stubTripFetch(() => ({ config: config((opts.features ?? ON) as Record<string, boolean>), today: todayContext(dayItems()), items: dayItems() }));
  const base = all.getMockImplementation()!;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://trip.test");
    if (url.pathname === "/api/events") return new Response(null, { status: 404 });
    if (!url.pathname.startsWith("/api/chat/")) return base(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    server.calls.push({ method, path: url.pathname, body });
    const newest = server.rows.reduce((max, r) => Math.max(max, r.change_seq), 0);
    if (url.pathname === "/api/chat/messages" && method === "GET") {
      const before = Number(url.searchParams.get("before") || Infinity);
      const limit = Math.min(Number(url.searchParams.get("limit") || 50), 50);
      const older = server.rows.filter((r) => r.seq < before).sort((a, b) => b.seq - a.seq);
      return json({ messages: older.slice(0, limit).reverse(), has_more: older.length > limit, cursor: newest, unread: 0, status: null });
    }
    if (url.pathname === "/api/chat/changes") return json({ changes: [], has_more: false, cursor: newest, unread: 0, status: null });
    if (url.pathname === "/api/chat/read") return json({ ok: true, unread: 0 });
    if (url.pathname === "/api/chat/settings") return json({ bot_behavior: "default" });
    if (url.pathname === "/api/chat/organizer") return json({ items: [], companion: { status: "unknown" } });
    if (url.pathname === "/api/chat/messages" && method === "POST") {
      if (opts.post) return opts.post(body!);
      const original = server.rows.find((r) => r.seq === body!.reply_to_seq);
      const stored = row(server.nextSeq, "avi", String(body!.text), original ? { reply_to: {
        seq: original.seq, author_kind: original.author_kind, author: original.author, text: original.text.split("\n")[0], ...(original.attachments?.length ? { attached: true } : {}) } } : {});
      server.nextSeq += 1;
      server.rows.push(stored);
      return json(stored, 201);
    }
    return json({ error: "not stubbed" }, 404);
  }));
  return server;
}

beforeEach(() => { useJsdomBasics(); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear(); window.location.hash = ""; });

const dock = () => screen.getByRole("dialog", { name: /^(Trip chat|צ'אט הטיול)$/ });
async function openDock() {
  fireEvent.click(await screen.findByRole("button", { name: /^(Trip chat|צ'אט הטיול)/ }));
  return dock();
}
const posts = (server: ReturnType<typeof chatServer>) => server.calls.filter((call) => call.method === "POST" && call.path === "/api/chat/messages");
const messageEl = (seq: number) => document.getElementById(`chat-msg-${seq}`)!;
const touch = { pointerType: "touch", isPrimary: true } as const;
/** One finger: down, a move to `to` in steps, up. */
function swipe(el: Element, from: { x: number; y?: number }, to: { x: number; y?: number }, id = 1) {
  fireEvent.pointerDown(el, { pointerId: id, clientX: from.x, clientY: from.y ?? 100, ...touch });
  fireEvent.pointerMove(el, { pointerId: id, clientX: (from.x + to.x) / 2, clientY: ((from.y ?? 100) + (to.y ?? 100)) / 2, ...touch });
  fireEvent.pointerMove(el, { pointerId: id, clientX: to.x, clientY: to.y ?? 100, ...touch });
  fireEvent.pointerUp(el, { pointerId: id, clientX: to.x, clientY: to.y ?? 100, ...touch });
}
const swipeSurface = (seq: number) => messageEl(seq).querySelector(".chat-swipe")!;

const SAMPLE = [row(1, "bat", "Dinner at 8 near the harbour\nbook for six please"), row(2, "companion", "The museum opens at ten."), row(3, "system", "Trip dates changed")];

describe("the switch: web_chat_reply off is the chat as it was", () => {
  it("no reply button, no quote bar, and a swipe does nothing", async () => {
    chatServer({ rows: SAMPLE, features: { web_chat: true } });
    renderTrip();
    await openDock();
    await screen.findByText("Dinner at 8 near the harbour\nbook for six please", { normalizer: (text) => text });
    expect(screen.queryByRole("button", { name: /^Reply to/ })).toBeNull();
    expect(document.querySelector(".chat-swipe")).toBeNull(); // the row is exactly what it was: no wrapper, no touch rule
    swipe(messageEl(1).querySelector(".chat-row")!, { x: 40 }, { x: 150 });
    expect(document.querySelector(".chat-replybar")).toBeNull();
  });

  it("an unknown or odd value of the switch is off", async () => {
    chatServer({ rows: SAMPLE, features: { web_chat: true, web_chat_reply: "true" as unknown as boolean } });
    renderTrip();
    await openDock();
    await screen.findByText("The museum opens at ten.");
    expect(screen.queryByRole("button", { name: /^Reply to/ })).toBeNull();
  });
});

describe("AC-20: the reply button", () => {
  it("is a real button with a name on a member, a companion and a system message, in the page for the keyboard, and not on an organizers-only row", async () => {
    chatServer({ rows: [...SAMPLE, row(4, "avi", "only for organizers", { audience: "organizers" })] });
    renderTrip();
    await openDock();
    await screen.findByText("The museum opens at ten.");
    const names = screen.getAllByRole("button", { name: /^Reply to/ }).map((b) => b.getAttribute("aria-label"));
    expect(names).toEqual(["Reply to Person 1", "Reply to Victor", "Reply to this message"]);
    for (const button of screen.getAllByRole("button", { name: /^Reply to/ })) {
      expect(button.tagName).toBe("BUTTON");
      expect(button).toHaveAttribute("type", "button"); // the composer is a form: a reply button never submits it
      expect(button).not.toHaveAttribute("tabindex", "-1");
      expect(button.closest("[aria-hidden='true']")).toBeNull();
    }
    expect(within(messageEl(4)).queryByRole("button", { name: /^Reply to/ })).toBeNull();
    // drawn on hover and on focus, never taken out of the page (display:none would take it from the keyboard and the screen reader)
    expect(chatCss).toMatch(/\.chat-reply-btn\s*\{[^}]*opacity:\s*0/);
    expect(chatCss).not.toMatch(/\.chat-reply-btn\s*\{[^}]*display:\s*none/);
    expect(chatCss).toMatch(/\.chat-msg:hover \.chat-reply-btn,\s*\.video-layout \.chat-reply-btn:focus-visible\s*\{\s*opacity:\s*1/);
  });

  it("starts the reply: the bar above the composer names who and quotes the line, the box is focused, and the cancel takes it away", async () => {
    chatServer({ rows: SAMPLE });
    renderTrip();
    await openDock();
    fireEvent.click(await screen.findByRole("button", { name: "Reply to Person 1" }));
    const bar = document.querySelector(".chat-replybar") as HTMLElement;
    expect(bar).not.toBeNull();
    expect(within(bar).getByText("Reply to Person 1")).toBeInTheDocument();
    expect(within(bar).getByText("Dinner at 8 near the harbour")).toBeInTheDocument(); // the first line only
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Message" }));
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveAccessibleDescription(/Reply to Person 1.*Dinner at 8 near the harbour/); // announced
    fireEvent.click(within(bar).getByRole("button", { name: "Cancel reply" }));
    expect(document.querySelector(".chat-replybar")).toBeNull();
  });

  it("Escape cancels the reply first and only the next Escape closes the chat", async () => {
    chatServer({ rows: SAMPLE });
    renderTrip();
    await openDock();
    fireEvent.click(await screen.findByRole("button", { name: "Reply to Person 1" }));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.querySelector(".chat-replybar")).toBeNull();
    expect(screen.queryByRole("dialog")).not.toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("sends reply_to_seq with the words, clears the bar, and the sent message shows the quote of the original", async () => {
    const server = chatServer({ rows: SAMPLE });
    renderTrip();
    await openDock();
    fireEvent.click(await screen.findByRole("button", { name: "Reply to Person 1" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "Count me in" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    expect(posts(server)[0]!.body).toMatchObject({ text: "Count me in", reply_to_seq: 1 });
    expect(document.querySelector(".chat-replybar")).toBeNull();
    const sent = await waitFor(() => { const el = messageEl(1000); expect(el).not.toBeNull(); return el; });
    const quote = sent.querySelector(".chat-quote") as HTMLElement;
    expect(quote).not.toBeNull();
    expect(within(quote).getByText("Person 1")).toBeInTheDocument();
    expect(within(quote).getByText("Dinner at 8 near the harbour")).toBeInTheDocument();
    expect(quote.compareDocumentPosition(sent.querySelector(".chat-text")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy(); // above its own text
    // the next message is not a reply
    fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "and another" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(posts(server)).toHaveLength(2));
    expect(posts(server)[1]!.body).not.toHaveProperty("reply_to_seq");
  });

  it("a reply is shown with its quote while it is still on its way", async () => {
    let release: (response: Response) => void = () => {};
    chatServer({ rows: SAMPLE, post: () => new Promise<Response>((resolve) => { release = resolve; }) });
    renderTrip();
    await openDock();
    fireEvent.click(await screen.findByRole("button", { name: "Reply to Victor" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "thanks" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    const pending = await waitFor(() => { const el = document.querySelector(".is-outgoing") as HTMLElement; expect(el).not.toBeNull(); return el; });
    expect(within(pending).getByText("The museum opens at ten.")).toBeInTheDocument();
    await act(async () => { release(json(row(1001, "avi", "thanks"), 201)); });
  });
});

describe("AC-20: the swipe", () => {
  it("a touch swipe in the reading direction starts the reply (to the right in English); the other way, a short pull, a vertical move and a mouse do not", async () => {
    chatServer({ rows: SAMPLE });
    renderTrip();
    await openDock();
    await screen.findByText("The museum opens at ten.");
    const surface = swipeSurface(1);
    swipe(surface, { x: 150 }, { x: 40 });                       // against the reading direction
    expect(document.querySelector(".chat-replybar")).toBeNull();
    swipe(surface, { x: 40 }, { x: 70 });                        // too short
    expect(document.querySelector(".chat-replybar")).toBeNull();
    swipe(surface, { x: 40, y: 100 }, { x: 120, y: 190 });       // mostly down: the thread is scrolling
    expect(document.querySelector(".chat-replybar")).toBeNull();
    fireEvent.pointerDown(surface, { pointerId: 9, clientX: 40, clientY: 100, pointerType: "mouse", isPrimary: true });
    fireEvent.pointerMove(surface, { pointerId: 9, clientX: 150, clientY: 100, pointerType: "mouse", isPrimary: true });
    fireEvent.pointerUp(surface, { pointerId: 9, clientX: 150, clientY: 100, pointerType: "mouse", isPrimary: true });
    expect(document.querySelector(".chat-replybar")).toBeNull();  // a mouse has the button
    swipe(surface, { x: 40 }, { x: 150 });
    const bar = document.querySelector(".chat-replybar") as HTMLElement;
    expect(within(bar).getByText("Reply to Person 1")).toBeInTheDocument();
    expect((surface.firstElementChild as HTMLElement).style.transform).toBe(""); // the message is back where it was
  });

  it("in Hebrew the swipe mirrors: to the left starts the reply, to the right does not", async () => {
    localStorage.setItem("tripLang", "he");
    chatServer({ rows: SAMPLE });
    renderTrip();
    await openDock();
    const surface = await waitFor(() => { const el = swipeSurface(1); expect(el).not.toBeNull(); return el; });
    swipe(surface, { x: 40 }, { x: 150 });
    expect(document.querySelector(".chat-replybar")).toBeNull();
    swipe(surface, { x: 150 }, { x: 40 });
    expect(document.querySelector(".chat-replybar")).not.toBeNull();
  });

  it("the message follows the finger while it is pulled, and the hint arrow shows", async () => {
    chatServer({ rows: [row(1, "bat", "see https://example.com/page now")] });
    renderTrip();
    await openDock();
    const surface = swipeSurface(1);
    fireEvent.pointerDown(surface, { pointerId: 1, clientX: 40, clientY: 100, ...touch });
    fireEvent.pointerMove(surface, { pointerId: 1, clientX: 60, clientY: 100, ...touch });
    fireEvent.pointerMove(surface, { pointerId: 1, clientX: 90, clientY: 100, ...touch });
    expect((surface.firstElementChild as HTMLElement).style.transform).toBe("translateX(50px)");
    expect(surface).toHaveClass("is-swiping");
    expect(surface.querySelector(".chat-swipe-hint")).not.toBeNull();
    fireEvent.pointerCancel(surface, { pointerId: 1, ...touch });
    expect((surface.firstElementChild as HTMLElement).style.transform).toBe("");
  });

  it("a swipe that starts on a link or on a photo (a button: most of a photo message is one) still replies, and the click that ends it presses nothing; a text field and the map keep their own gestures", async () => {
    const id = "ab".repeat(16);
    chatServer({ rows: [
      row(1, "bat", "see https://example.com/page now"),
      row(2, "bat", "", { attachments: [{ id, filename: "p.png", mime: "image/png", size: 10, read: false, width: 100, height: 100 }] }),
    ] });
    renderTrip();
    await openDock();
    const link = swipeSurface(1).querySelector("a")!;
    expect(link).not.toBeNull();
    const clicked = vi.fn();
    link.addEventListener("click", clicked);
    swipe(link, { x: 40 }, { x: 150 });
    expect(document.querySelector(".chat-replybar")).not.toBeNull();
    fireEvent.click(link); // the click that follows the lift
    expect(clicked).not.toHaveBeenCalled();
    cleanup();
    chatServer({ rows: [row(2, "bat", "", { attachments: [{ id, filename: "p.png", mime: "image/png", size: 10, read: false, width: 100, height: 100 }] })] });
    renderTrip();
    await openDock();
    const cell = await waitFor(() => { const el = document.querySelector(".chat-media-cell"); expect(el).not.toBeNull(); return el!; });
    swipe(cell, { x: 40 }, { x: 150 });
    expect(document.querySelector(".chat-replybar")).not.toBeNull(); // a photo row can be swiped
    // what keeps its own gesture: the message box, and anything marked data-no-swipe (the map card)
    cleanup();
    chatServer({ rows: [row(3, "bat", "map here")] });
    renderTrip();
    await openDock();
    const bubble = await waitFor(() => { const el = swipeSurface(3).querySelector(".chat-bubble"); expect(el).not.toBeNull(); return el!; });
    bubble.setAttribute("data-no-swipe", "");
    swipe(bubble, { x: 40 }, { x: 150 });
    expect(document.querySelector(".chat-replybar")).toBeNull();
  });

  it("the stylesheet: sideways touch is the row's own, vertical is the thread's; reduced motion stops the easing back", () => {
    expect(chatCss).toMatch(/\.chat-swipe\.is-replyable\s*\{[^}]*touch-action:\s*pan-y/);
    expect(chatCss).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{[^@]*\.chat-swipe > \.chat-row\s*\{\s*transition:\s*none/);
    expect(chatCss).toMatch(/\.chat-swipe\.is-swiping\s*\{\s*overflow-x:\s*clip/); // a pulled bubble never makes the thread scroll sideways
  });
});

describe("AC-20: the quote, and the jump to the original", () => {
  it("activating the quote scrolls to the original and highlights it", async () => {
    const rows = [row(1, "bat", "Where do we meet?"), row(2, "avi", "Ok"), row(3, "bat", "At the station", { reply_to: { seq: 1, author_kind: "member", author: "bat", text: "Where do we meet?" } })];
    chatServer({ rows });
    renderTrip();
    await openDock();
    const quote = await screen.findByRole("button", { name: "Go to the message from Person 1: Where do we meet?" });
    expect(messageEl(1)).not.toHaveClass("is-linked");
    fireEvent.click(quote);
    await waitFor(() => expect(messageEl(1)).toHaveClass("is-linked"));
    expect(messageEl(1).scrollIntoView).toHaveBeenCalled();
  });

  it("a tapped quote is for that visit: closing the chat and opening it again starts at the end, with nothing highlighted", async () => {
    const rows = [row(1, "bat", "Where do we meet?"), row(2, "avi", "Ok"), row(3, "bat", "At the station", { reply_to: { seq: 1, author_kind: "member", author: "bat", text: "Where do we meet?" } })];
    chatServer({ rows });
    renderTrip();
    await openDock();
    fireEvent.click(await screen.findByRole("button", { name: "Go to the message from Person 1: Where do we meet?" }));
    await waitFor(() => expect(messageEl(1)).toHaveClass("is-linked"));
    fireEvent.click(within(dock()).getByRole("button", { name: "Close chat" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await openDock();
    await screen.findByText("At the station");
    expect(messageEl(1)).not.toHaveClass("is-linked");
    expect(document.querySelector(".chat-notice")).toBeNull();
  });

  it("loads older pages until the original is found when it is not loaded yet", async () => {
    const rows = Array.from({ length: 120 }, (_, i) => row(i + 1, i % 2 ? "bat" : "avi", `message ${i + 1}`));
    rows[119] = row(120, "bat", "the answer", { reply_to: { seq: 3, author_kind: "member", author: "avi", text: "message 3" } });
    const server = chatServer({ rows });
    renderTrip();
    await openDock();
    expect(document.getElementById("chat-msg-3")).toBeNull(); // only the newest 50 are loaded
    fireEvent.click(await screen.findByRole("button", { name: "Go to the message from Person 0: message 3" }));
    await waitFor(() => expect(messageEl(3)).toHaveClass("is-linked"), { timeout: 4000 });
    expect(server.calls.filter((call) => call.path === "/api/chat/messages" && call.method === "GET").length).toBeGreaterThanOrEqual(3);
  });

  it("says so when the original cannot be found, instead of doing nothing", async () => {
    chatServer({ rows: [row(5, "bat", "a reply to a message that is not in the room", { reply_to: { seq: 4, author_kind: "member", author: "avi", text: "ghost" } })] });
    renderTrip();
    await openDock();
    fireEvent.click(await screen.findByRole("button", { name: /Go to the message from Person 0: ghost/ }));
    expect(await screen.findByText("The original message could not be found.")).toBeInTheDocument();
  });

  it("a quote the site marks unavailable is a plain note, not a button, and carries no text of the original", async () => {
    chatServer({ rows: [row(2, "bat", "a reply to something gone", { reply_to: { unavailable: true } })] });
    renderTrip();
    await openDock();
    const note = await screen.findByText("Message not available");
    expect(note.closest("button")).toBeNull();
  });

  it("a photo-only original is quoted as a photo or file; a value the page does not understand draws no quote", async () => {
    chatServer({ rows: [
      row(1, "bat", "", { attachments: [] }),
      row(2, "avi", "with a photo", { reply_to: { seq: 1, author_kind: "member", author: "bat", text: "", attached: true } }),
      row(3, "avi", "odd quote", { reply_to: { seq: "x", text: 4 } }),
    ] });
    renderTrip();
    await openDock();
    await screen.findByText("odd quote");
    expect(within(messageEl(2)).getByText("Photo or file")).toBeInTheDocument();
    expect(messageEl(3).querySelector(".chat-quote")).toBeNull();
  });
});

describe("AC-20: Hebrew", () => {
  it("the button, the bar and the quote speak Hebrew in the singular and gender-neutral, with the reply arrow mirrored by the stylesheet", async () => {
    localStorage.setItem("tripLang", "he");
    const rows = [row(1, "bat", "מתי יוצאים"), row(2, "avi", "ב־9", { reply_to: { seq: 1, author_kind: "member", author: "bat", text: "מתי יוצאים" } })];
    chatServer({ rows });
    renderTrip();
    await openDock();
    const button = await screen.findAllByRole("button", { name: /^תגובה להודעה של/ });
    expect(button.length).toBeGreaterThan(0);
    fireEvent.click(button[0]!);
    const bar = document.querySelector(".chat-replybar") as HTMLElement;
    expect(within(bar).getByRole("button", { name: "ביטול התגובה" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^מעבר להודעה של .*: מתי יוצאים$/ })).toBeInTheDocument();
    expect(chatCss).toMatch(/\[dir="rtl"\] \.video-layout \.chat-reply-btn svg/);
  });
});

describe("a refused reply", () => {
  it("is its own failure: it says the message it replies to is not available and offers to send without the quote (the same nonce, no reply_to_seq)", async () => {
    let first = true;
    const server = chatServer({ rows: SAMPLE, post: (body) => {
      if (first) { first = false; return json({ error: "invalid_reply_to" }, 400); }
      return json(row(1000, "avi", String(body.text)), 201);
    } });
    renderTrip();
    await openDock();
    fireEvent.click(await screen.findByRole("button", { name: "Reply to Person 1" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    const failed = await waitFor(() => { const el = document.querySelector(".is-failed") as HTMLElement; expect(el).not.toBeNull(); return el; });
    expect(failed.textContent).toContain("Not sent: the message it replies to is not available");
    expect(within(failed).queryByRole("button", { name: "Try again" })).toBeNull(); // asking again says the same
    fireEvent.click(within(failed).getByRole("button", { name: "Send without the quote" }));
    await waitFor(() => expect(posts(server)).toHaveLength(2));
    expect(posts(server)[1]!.body).not.toHaveProperty("reply_to_seq");
    expect(posts(server)[1]!.body!.client_nonce).toBe(posts(server)[0]!.body!.client_nonce);
  });
});
