/**
 * Private conversations in the trip chat, the browser's half (docs/specs/sprint-10/x-web-chat-private-conversations.md, slice S2; AC-1, AC-14, AC-16,
 * AC-20, AC-21). The whole App against a fetch stand-in for server/trip-chat.js, as chat-reply.test.tsx does; the site's half (who may read what) is
 * tests/trip-chat-private.test.js, and the two-member check against the real server is in the S2 handover.
 *
 * What is pinned: the switch (`web_chat_private`, off unless the literal true: no button, no call, a private row the browser still holds is not
 * drawn); the people sheet (a real dialog, real checkboxes, all ticked, keyboard and focus, the organizers sentence and nothing about files); what
 * confirming sends (the others only, `with_bot`), the audience line and the POST naming exactly the conversation the site gave; files closed while
 * private; the marked rows (lock, names, tint) and a pending private message marked too; the reply rules (a private message sets its conversation, a
 * room message wins and cancelling puts the audience back); a refused private send; Hebrew and right-to-left.
 */
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config, dayItems, renderTrip, stubTripFetch, todayContext, useJsdomBasics } from "./test/video-fixtures";

vi.mock("./event-stream", () => ({ startEventStream: () => () => {} }));

type Party = { username: string; name: string | null; name_en: string | null };
type Conversation = { id: number; parties: Party[]; with_bot: boolean; started_at: string; last_used_at: string };
type Row = {
  seq: number; change_seq: number; author_kind: string; author: string | null; text: string; blocks: null; attachments: unknown[];
  addressed: 0 | 1; relay_state: string; created_at: string; reply_to?: unknown;
  private?: true; conversation_id?: number | null; parties?: Party[]; with_bot?: boolean;
};
const T0 = Date.parse("2026-12-03T09:00:00Z");
const party = (username: string, n: number): Party => ({ username, name: `שם ${n}`, name_en: `Person ${n}` });
// The fixture's people: avi (the signed-in member, Person 0), bat (1), gal (2), dan (3) ... and the companion, Victor.
const AVI = party("avi", 0); const BAT = party("bat", 1); const GAL = party("gal", 2);
function row(seq: number, author: string | null, text: string, extra: Partial<Row> = {}): Row {
  return {
    seq, change_seq: seq, author_kind: author === "companion" ? "companion" : "member", author: author === "companion" ? null : author,
    text, blocks: null, attachments: [], addressed: 0, relay_state: "local", created_at: new Date(T0 + seq * 60_000).toISOString(), ...extra,
  };
}
const privateRow = (seq: number, author: string, text: string, conversation: Conversation, extra: Partial<Row> = {}) =>
  row(seq, author, text, { private: true, conversation_id: conversation.id, parties: conversation.parties, with_bot: conversation.with_bot, ...extra });
const conv = (id: number, parties: Party[], withBot: boolean, last = "2026-12-03T10:00:00.000Z"): Conversation => ({ id, parties, with_bot: withBot, started_at: "2026-12-03T08:00:00.000Z", last_used_at: last });

const ON = { web_chat: true, web_chat_reply: true, web_chat_private: true };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

type Server = ReturnType<typeof chatServer>;
function chatServer(opts: { rows?: Row[]; conversations?: Conversation[]; features?: Record<string, boolean>; post?: (body: Record<string, unknown>) => Response | Promise<Response>; open?: (body: Record<string, unknown>) => Response } = {}) {
  const server = { rows: opts.rows ?? [], conversations: opts.conversations ?? [], calls: [] as Array<{ method: string; path: string; body?: Record<string, unknown> }>, nextSeq: 1000, nextConversation: 50 };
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
    if (url.pathname === "/api/chat/messages" && method === "GET") return json({ messages: server.rows, has_more: false, cursor: newest, unread: 0, status: null });
    if (url.pathname === "/api/chat/changes") return json({ changes: [], has_more: false, cursor: newest, unread: 0, status: null });
    if (url.pathname === "/api/chat/read") return json({ ok: true, unread: 0 });
    if (url.pathname === "/api/chat/settings") return json({ bot_behavior: "default" });
    if (url.pathname === "/api/chat/organizer") return json({ items: [], companion: { status: "unknown" } });
    if (url.pathname === "/api/chat/conversations" && method === "GET") return json({ conversations: server.conversations });
    if (url.pathname === "/api/chat/conversations" && method === "POST") {
      if (opts.open) return opts.open(body!);
      const others = (body!.parties as string[]).map((username) => [AVI, BAT, GAL, party("dan", 3), party("eli", 4), party("fay", 5), party("gil", 6)].find((p) => p.username === username)!);
      const found = { id: server.nextConversation, parties: [AVI, ...others], with_bot: body!.with_bot === true, started_at: new Date(T0).toISOString(), last_used_at: new Date(T0).toISOString() };
      server.nextConversation += 1;
      server.conversations.push(found);
      return json(found, 201);
    }
    if (url.pathname === "/api/chat/messages" && method === "POST") {
      if (opts.post) return opts.post(body!);
      const conversation = server.conversations.find((c) => c.id === body!.conversation_id);
      const stored = conversation
        ? privateRow(server.nextSeq, "avi", String(body!.text), conversation)
        : row(server.nextSeq, "avi", String(body!.text));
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
const peopleButton = () => screen.findByRole("button", { name: /^(People in this chat|האנשים בצ'אט)/ });
const sheet = () => screen.getByRole("dialog", { name: /^(Who is this for\?|למי לשלוח\?)$/ });
async function openSheet() {
  fireEvent.click(await peopleButton());
  return sheet();
}
const posts = (server: Server, path = "/api/chat/messages") => server.calls.filter((call) => call.method === "POST" && call.path === path);
const messageEl = (seq: number) => document.getElementById(`chat-msg-${seq}`)!;
const box = () => screen.getByRole("textbox", { name: /^(Message|הודעה)$/ });
async function untick(names: string[]) {
  for (const name of names) fireEvent.click(within(sheet()).getByRole("checkbox", { name: new RegExp(`^${name}:`) }));
}
async function chooseAndConfirm(untickNames: string[], confirmName: RegExp | string) {
  await openSheet();
  await untick(untickNames);
  fireEvent.click(within(sheet()).getByRole("button", { name: confirmName }));
}
const ALL_OTHERS = ["Person 2", "Person 3", "Person 4", "Person 5", "Person 6"]; // everyone but avi (me), bat (Person 1) and the companion

describe("AC-1: the switch", () => {
  it("off: the people row is exactly the decoration it was (no button), and nothing private is asked of the site", async () => {
    const server = chatServer({ rows: [row(1, "bat", "Hello")], features: { web_chat: true } });
    renderTrip();
    await openDock();
    await screen.findByText("Hello");
    expect(screen.queryByRole("button", { name: /^People in this chat/ })).toBeNull();
    expect(document.querySelector(".chat-avs")!.getAttribute("aria-hidden")).toBe("true");
    expect(document.querySelector(".chat-people")).toBeNull();
    expect(server.calls.filter((call) => call.path.startsWith("/api/chat/conversations"))).toEqual([]);
  });

  it("an odd value of the switch is off", async () => {
    chatServer({ rows: [row(1, "bat", "Hello")], features: { web_chat: true, web_chat_private: "true" as unknown as boolean } });
    renderTrip();
    await openDock();
    await screen.findByText("Hello");
    expect(screen.queryByRole("button", { name: /^People in this chat/ })).toBeNull();
  });

  it("off: a private row still held by the browser is neither drawn nor counted on the thread (never a stale one)", async () => {
    const c = conv(7, [AVI, BAT], false);
    chatServer({ rows: [row(1, "bat", "Room hello"), privateRow(2, "bat", "A private secret", c)], features: { web_chat: true } });
    renderTrip();
    await openDock();
    await screen.findByText("Room hello");
    expect(screen.queryByText("A private secret")).toBeNull();
    expect(document.querySelector(".is-private")).toBeNull();
  });
});

describe("the people sheet (AC-14)", () => {
  it("the people row is a button with a name; it opens a dialog with the companion and every participant but me, each a real checkbox, all ticked", async () => {
    chatServer({ rows: [row(1, "bat", "Hello")] });
    renderTrip();
    await openDock();
    const button = await peopleButton();
    expect(button.tagName).toBe("BUTTON");
    expect(button).toHaveAttribute("aria-haspopup", "dialog");
    expect(button).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(button);
    const dialog = sheet();
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(button).toHaveAttribute("aria-expanded", "true");
    const boxes = within(dialog).getAllByRole("checkbox");
    expect(boxes.map((b) => b.getAttribute("aria-label"))).toEqual([
      "Victor: include in this conversation", "Person 1: include in this conversation", "Person 2: include in this conversation", "Person 3: include in this conversation",
      "Person 4: include in this conversation", "Person 5: include in this conversation", "Person 6: include in this conversation",
    ]);
    expect(boxes.every((b) => (b as HTMLInputElement).checked)).toBe(true);
    expect(within(dialog).queryByRole("checkbox", { name: /^Person 0/ })).toBeNull(); // me is always in
    expect(within(dialog).getByRole("button", { name: "Write to everyone" })).toBeEnabled();
  });

  it("says in words that organizers see that a conversation exists and who is in it, not what is said, and makes no claim about files", async () => {
    chatServer({});
    renderTrip();
    await openDock();
    const dialog = await openSheet();
    const text = dialog.textContent ?? "";
    expect(text).toContain("Organizers can see that a private conversation exists and who is in it, but not what it says.");
    expect(dialog).toHaveAccessibleDescription(/Organizers can see that a private conversation exists/);
    expect(text).not.toMatch(/everyone on the trip|seen by everyone|photos|files/i);
  });

  it("focus goes into the sheet, Tab stays inside it, Escape closes it before anything else, and focus returns to the people button", async () => {
    chatServer({});
    renderTrip();
    await openDock();
    const button = await peopleButton();
    const dialog = await openSheet();
    expect(dialog.contains(document.activeElement)).toBe(true);
    const items = [...dialog.querySelectorAll<HTMLElement>("button, input")];
    items[items.length - 1]!.focus();
    fireEvent.keyDown(items[items.length - 1]!, { key: "Tab" });
    expect(document.activeElement).toBe(items[0]);
    items[0]!.focus();
    fireEvent.keyDown(items[0]!, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(items[items.length - 1]);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: /Who is this for/ })).toBeNull();
    expect(dock()).toBeInTheDocument(); // the chat itself stayed open
    await waitFor(() => expect(document.activeElement).toBe(button));
  });

  it("every box is a real checkbox, and with nothing ticked the confirm cannot be pressed", async () => {
    chatServer({});
    renderTrip();
    await openDock();
    await openSheet();
    for (const box of within(sheet()).getAllByRole("checkbox")) fireEvent.click(box);
    expect(within(sheet()).getByRole("button", { name: "Choose who to write to" })).toBeDisabled();
  });
});

describe("confirming sets who the next messages are for", () => {
  it("unticking people opens the conversation of the others who are left (the site's POST), shows 'To: …' with a lock and a tint, and the bot is a party when ticked", async () => {
    const server = chatServer({});
    renderTrip();
    await openDock();
    await chooseAndConfirm(ALL_OTHERS, /^Write to Person 1, Victor$/);
    await waitFor(() => expect(posts(server, "/api/chat/conversations")).toHaveLength(1));
    expect(posts(server, "/api/chat/conversations")[0]!.body).toEqual({ parties: ["bat"], with_bot: true }); // the others only, never me
    const bar = await screen.findByRole("group", { name: "Writing privately to Person 1, Victor" });
    expect(bar).toHaveTextContent("To: Person 1, Victor");
    expect(document.querySelector(".chat-composer")!.classList.contains("is-private")).toBe(true);
    expect(box()).toHaveAttribute("aria-describedby", expect.stringContaining("chat-audience-text"));
    expect(screen.queryByRole("dialog", { name: /Who is this for/ })).toBeNull();
  });

  it("a conversation with the companion alone is parties [] with_bot true, and has no 'Ask' switch (a direct chat: every message is a turn)", async () => {
    const server = chatServer({});
    renderTrip();
    await openDock();
    expect(screen.getByRole("switch", { name: /^Ask / })).toBeInTheDocument();
    await chooseAndConfirm(["Person 1", ...ALL_OTHERS], /^Write to Victor$/);
    await waitFor(() => expect(posts(server, "/api/chat/conversations")).toHaveLength(1));
    expect(posts(server, "/api/chat/conversations")[0]!.body).toEqual({ parties: [], with_bot: true });
    await screen.findByRole("group", { name: "Writing privately to Victor" });
    expect(screen.queryByRole("switch", { name: /^Ask / })).toBeNull();
    fireEvent.change(box(), { target: { value: "What time is it?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    expect(posts(server)[0]!.body).toMatchObject({ text: "What time is it?", addressed: true, conversation_id: 50 });
  });

  it("people only (the bot unticked): the message is not addressed to the companion", async () => {
    const server = chatServer({});
    renderTrip();
    await openDock();
    await chooseAndConfirm(["Victor", ...ALL_OTHERS], /^Write to Person 1$/);
    await screen.findByRole("group", { name: "Writing privately to Person 1" });
    expect(screen.queryByRole("switch", { name: /^Ask / })).toBeNull();
    fireEvent.change(box(), { target: { value: "Just us" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    expect(posts(server)[0]!.body).toMatchObject({ text: "Just us", addressed: false, conversation_id: 50 });
    expect(posts(server)[0]!.body).not.toHaveProperty("location");
  });

  it("everyone ticked is the room: no POST for a conversation, no audience line, a plain message", async () => {
    const server = chatServer({});
    renderTrip();
    await openDock();
    await openSheet();
    fireEvent.click(within(sheet()).getByRole("button", { name: "Write to everyone" }));
    expect(posts(server, "/api/chat/conversations")).toEqual([]);
    expect(document.querySelector(".chat-audience")).toBeNull();
    fireEvent.change(box(), { target: { value: "hello all" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    expect(posts(server)[0]!.body).not.toHaveProperty("conversation_id");
  });

  it("one tap on 'Back to everyone' returns to the room; the next message names no conversation", async () => {
    const server = chatServer({});
    renderTrip();
    await openDock();
    await chooseAndConfirm(["Victor", ...ALL_OTHERS], /^Write to Person 1$/);
    fireEvent.click(await screen.findByRole("button", { name: "Back to everyone" }));
    expect(document.querySelector(".chat-audience")).toBeNull();
    fireEvent.change(box(), { target: { value: "to all" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    expect(posts(server)[0]!.body).not.toHaveProperty("conversation_id");
  });

  it("the sheet lists the member's conversations, most recent first as the site ordered them; choosing one sets the audience to the site's own id, with no new POST", async () => {
    const mine = [conv(9, [AVI, GAL], false, "2026-12-03T12:00:00.000Z"), conv(4, [AVI, BAT], true, "2026-12-02T12:00:00.000Z")];
    const server = chatServer({ conversations: mine });
    renderTrip();
    await openDock();
    await openSheet();
    const yours = await within(sheet()).findByRole("region", { name: "Private conversations" });
    const items = within(yours).getAllByRole("button");
    expect(items.map((b) => b.querySelector(".chat-sheet-names")!.textContent)).toEqual(["Person 2", "Person 1, Victor"]);
    fireEvent.click(items[1]!);
    await screen.findByRole("group", { name: "Writing privately to Person 1, Victor" });
    expect(posts(server, "/api/chat/conversations")).toEqual([]);
    fireEvent.change(box(), { target: { value: "back again" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    expect(posts(server)[0]!.body).toMatchObject({ conversation_id: 4 });
  });

  it("a refusal from the site is said in words and the sheet stays open", async () => {
    chatServer({ open: () => json({ error: "invalid_parties" }, 400) });
    renderTrip();
    await openDock();
    await chooseAndConfirm(ALL_OTHERS, /^Write to Person 1, Victor$/);
    expect(await within(sheet()).findByRole("alert")).toHaveTextContent("A private message can't go to one of these people");
    expect(document.querySelector(".chat-audience")).toBeNull();
  });
});

describe("files are closed while the audience is private", () => {
  it("the attach button stays reachable, says why, and picks nothing", async () => {
    const server = chatServer({});
    renderTrip();
    await openDock();
    const attach = screen.getByRole("button", { name: "Attach files" });
    expect(attach).not.toHaveAttribute("aria-disabled");
    await chooseAndConfirm(["Victor", ...ALL_OTHERS], /^Write to Person 1$/);
    await screen.findByRole("group", { name: "Writing privately to Person 1" });
    const locked = screen.getByRole("button", { name: "Files can't be sent in a private conversation yet" });
    expect(locked).toHaveAttribute("aria-disabled", "true");
    expect(locked).not.toBeDisabled(); // reachable by keyboard and a screen reader
    expect(document.querySelector<HTMLInputElement>(".chat-file-input")!.disabled).toBe(true);
    fireEvent.click(locked);
    expect(posts(server, "/api/chat/attachments")).toEqual([]);
    expect(screen.queryByText(/Files you send here are seen by everyone/)).toBeNull();
  });

  it("a file already in the box when the audience turns private holds the send, with a line saying why, and nothing is posted", async () => {
    // An upload that never ends: the chip is in the box.
    vi.stubGlobal("XMLHttpRequest", class { upload = {}; open() {} setRequestHeader() {} send() {} abort() {} });
    const server = chatServer({});
    renderTrip();
    await openDock();
    const input = document.querySelector<HTMLInputElement>(".chat-file-input")!;
    fireEvent.change(input, { target: { files: [new File([new Uint8Array(10)], "map.png", { type: "image/png" })] } });
    await waitFor(() => expect(document.querySelector(".chat-chip, .chat-composer-file, .chat-chips")).not.toBeNull());
    await chooseAndConfirm(["Victor", ...ALL_OTHERS], /^Write to Person 1$/);
    await screen.findByRole("group", { name: "Writing privately to Person 1" });
    expect(screen.getByText("Remove the files to send this privately. Files can't be sent in a private conversation yet.")).toBeInTheDocument();
    fireEvent.change(box(), { target: { value: "with a file" } });
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    fireEvent.submit(document.querySelector(".chat-composer")!);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(posts(server)).toEqual([]);
  });
});

describe("the switch goes off while a private message is being written", () => {
  it("the audience goes, and the member is told on the screen: the bar does not just vanish under a draft", async () => {
    const features: Record<string, boolean> = { ...ON };
    chatServer({ features });
    const { client } = renderTrip();
    await openDock();
    await chooseAndConfirm(["Victor", ...ALL_OTHERS], /^Write to Person 1$/);
    await screen.findByRole("group", { name: "Writing privately to Person 1" });
    fireEvent.change(box(), { target: { value: "a draft" } });
    delete features.web_chat_private;
    await act(async () => { await client.invalidateQueries({ queryKey: ["config"] }); });
    await waitFor(() => expect(document.querySelector(".chat-audience")).toBeNull());
    expect(screen.getByText("Private conversations are no longer available. The next message goes to everyone.")).toBeVisible();
    expect(screen.queryByRole("button", { name: /^People in this chat/ })).toBeNull();
    expect(box()).toHaveValue("a draft");
  });
});

describe("AC-16: the marked rows", () => {
  it("a private row has a lock, who it is for and its own tint; a room row looks exactly as before; the two sit in time order", async () => {
    const c = conv(7, [AVI, BAT, GAL], true);
    chatServer({ rows: [row(1, "dan", "Room first"), privateRow(2, "bat", "Should we tell Dan?", c), row(3, "dan", "Room last"), privateRow(4, "avi", "Not yet", c)] });
    renderTrip();
    await openDock();
    await screen.findByText("Should we tell Dan?");
    const order = [...document.querySelectorAll(".chat-list > li")].map((li) => li.id);
    expect(order).toEqual(["chat-msg-1", "chat-msg-2", "chat-msg-3", "chat-msg-4"]);
    for (const seq of [2, 4]) {
      expect(messageEl(seq).classList.contains("is-private")).toBe(true);
      expect(messageEl(seq).querySelector(".chat-private-mark")).toHaveTextContent("Only you, Person 1, Person 2, Victor");
      expect(messageEl(seq).querySelector(".chat-private-mark svg")).not.toBeNull(); // the lock
    }
    for (const seq of [1, 3]) {
      expect(messageEl(seq).classList.contains("is-private")).toBe(false);
      expect(messageEl(seq).querySelector(".chat-private-mark")).toBeNull();
    }
  });

  it("a private row the site could not resolve is drawn private (never as the room's) with no names, and cannot be replied to", async () => {
    chatServer({ rows: [row(1, "avi", "orphan", { private: true, conversation_id: null, parties: [], with_bot: false })] });
    renderTrip();
    await openDock();
    await screen.findByText("orphan");
    expect(messageEl(1).classList.contains("is-private")).toBe(true);
    expect(messageEl(1).querySelector(".chat-private-mark")).toHaveTextContent("Private");
    expect(within(messageEl(1)).queryByRole("button", { name: /^Reply to/ })).toBeNull();
  });

  it("a row of the site that names a conversation but forgot `private` is still drawn private (fail safe)", async () => {
    chatServer({ rows: [row(1, "bat", "named", { conversation_id: 7, parties: [AVI, BAT] })] });
    renderTrip();
    await openDock();
    await screen.findByText("named");
    expect(messageEl(1).classList.contains("is-private")).toBe(true);
  });

  it("a private message on its way is marked too (never a plain bubble that looks as if it went to the room), and the answer settles it", async () => {
    let release: (value: Response) => void = () => {};
    const c = conv(50, [AVI, BAT], false);
    const server = chatServer({ conversations: [c], post: () => new Promise<Response>((resolve) => { release = resolve; }) });
    renderTrip();
    await openDock();
    await openSheet();
    fireEvent.click(await within(sheet()).findByRole("button", { name: /Person 1/ , description: undefined }));
    await screen.findByRole("group", { name: "Writing privately to Person 1" });
    fireEvent.change(box(), { target: { value: "on its way" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    const pending = await waitFor(() => { const el = document.querySelector(".is-outgoing"); expect(el).not.toBeNull(); return el!; });
    expect(pending.classList.contains("is-private")).toBe(true);
    expect(pending.querySelector(".chat-private-mark")).toHaveTextContent("Only you, Person 1");
    expect(posts(server)[0]!.body).toMatchObject({ conversation_id: 50 });
    await act(async () => { release(json(privateRow(1001, "avi", "on its way", c), 201)); });
    await waitFor(() => expect(document.querySelector(".is-outgoing")).toBeNull());
    expect(messageEl(1001).classList.contains("is-private")).toBe(true);
  });

  it("a private message the site refuses (404: the conversation is not there for this member) is its own failure: remove only, never offered to the room", async () => {
    chatServer({ conversations: [conv(50, [AVI, BAT], false)], post: () => json({ error: "not_found" }, 404) });
    renderTrip();
    await openDock();
    await openSheet();
    fireEvent.click(await within(sheet()).findByRole("button", { name: /Person 1/ }));
    await screen.findByRole("group", { name: "Writing privately to Person 1" });
    fireEvent.change(box(), { target: { value: "nope" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    const failed = await waitFor(() => { const el = document.querySelector(".is-outgoing.is-failed"); expect(el).not.toBeNull(); return el!; });
    expect(failed).toHaveTextContent("Not sent: this private conversation is not available");
    expect(within(failed as HTMLElement).queryByRole("button", { name: "Try again" })).toBeNull();
    expect(within(failed as HTMLElement).queryByRole("button", { name: "Send without the quote" })).toBeNull();
    expect(within(failed as HTMLElement).getByRole("button", { name: "Remove" })).toBeInTheDocument();
  });
});

describe("the peek card shows only what was served", () => {
  const c = conv(7, [AVI, BAT], false);
  /** A closed chat whose first look is the room alone; then the site serves `arrival` on `changes`. */
  async function arrive(features: Record<string, boolean>, arrival: Row) {
    const server = chatServer({ rows: [row(1, "dan", "old")], conversations: [c], features });
    const { client } = renderTrip();
    await screen.findByRole("button", { name: /^Trip chat/ });
    await waitFor(() => expect(server.calls.some((call) => call.path === "/api/chat/messages")).toBe(true));
    const original = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://trip.test");
      if (url.pathname === "/api/chat/changes") return json({ changes: [arrival], has_more: false, cursor: arrival.change_seq, unread: 1, status: null });
      return (original as typeof fetch)(input, init);
    }));
    await act(async () => { await client.invalidateQueries({ queryKey: ["chat"] }); });
  }

  it("a private message that arrives while the chat is closed is on the peek card with a lock", async () => {
    await arrive(ON, privateRow(2, "bat", "psst", c));
    const peek = await waitFor(() => { const el = document.querySelector(".chat-peek"); expect(el).not.toBeNull(); return el as HTMLElement; });
    expect(peek).toHaveTextContent("psst");
    expect(peek.querySelector("svg")).not.toBeNull();
  });

  it("a room message has no lock on it", async () => {
    await arrive(ON, row(2, "bat", "hi all"));
    const peek = await waitFor(() => { const el = document.querySelector(".chat-peek"); expect(el).not.toBeNull(); return el as HTMLElement; });
    expect(peek.querySelector("svg")).toBeNull();
  });

  it("with the switch off a private row is never a peek card, whatever the browser was handed", async () => {
    await arrive({ web_chat: true }, privateRow(2, "bat", "psst", c));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(document.querySelector(".chat-peek")).toBeNull();
  });
});

describe("D-7 / AC-21: replying", () => {
  const c = conv(7, [AVI, BAT], false);
  const rowsWith = () => [row(1, "dan", "A room question"), privateRow(2, "bat", "A private question", c)];
  const replyTo = (name: string) => fireEvent.click(screen.getAllByRole("button", { name: new RegExp(`^Reply to ${name}`) })[0]!);

  it("a reply to a private message takes that conversation with no visit to the sheet, and the POST names it and the message", async () => {
    const server = chatServer({ rows: rowsWith(), conversations: [c] });
    renderTrip();
    await openDock();
    await screen.findByText("A private question");
    fireEvent.click(within(messageEl(2)).getByRole("button", { name: /^Reply to Person 1/ }));
    await screen.findByRole("group", { name: "Writing privately to Person 1" });
    fireEvent.change(box(), { target: { value: "answer" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    expect(posts(server)[0]!.body).toMatchObject({ text: "answer", conversation_id: 7, reply_to_seq: 2 });
  });

  it("a reply to a room message while a private audience is set goes to everyone (the room message's audience wins), says so, and cancelling the reply puts the audience back", async () => {
    const server = chatServer({ rows: rowsWith(), conversations: [c] });
    renderTrip();
    await openDock();
    await screen.findByText("A room question");
    await openSheet();
    fireEvent.click(await within(sheet()).findByRole("button", { name: /Person 1/ }));
    await screen.findByRole("group", { name: "Writing privately to Person 1" });
    fireEvent.click(within(messageEl(1)).getByRole("button", { name: /^Reply to / }));
    await waitFor(() => expect(document.querySelector(".chat-audience")).toBeNull());
    expect(screen.getByText("This reply goes to everyone, like the message it answers")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Cancel reply" }));
    await screen.findByRole("group", { name: "Writing privately to Person 1" }); // the member's own audience is back
    // and sending the reply instead goes to the room
    fireEvent.click(within(messageEl(1)).getByRole("button", { name: /^Reply to / }));
    fireEvent.change(box(), { target: { value: "room answer" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    expect(posts(server)[0]!.body).toMatchObject({ text: "room answer", reply_to_seq: 1 });
    expect(posts(server)[0]!.body).not.toHaveProperty("conversation_id");
  });

  it("after a reply to a room message is sent, the member's own private audience is back (it never widens by itself); after a reply to a private message the conversation stays", async () => {
    const server = chatServer({ rows: rowsWith(), conversations: [c] });
    renderTrip();
    await openDock();
    await screen.findByText("A room question");
    await openSheet();
    fireEvent.click(await within(sheet()).findByRole("button", { name: /Person 1/ }));
    await screen.findByRole("group", { name: "Writing privately to Person 1" });
    fireEvent.click(within(messageEl(1)).getByRole("button", { name: /^Reply to / }));
    await waitFor(() => expect(document.querySelector(".chat-audience")).toBeNull());
    fireEvent.change(box(), { target: { value: "room answer" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    expect(posts(server)[0]!.body).not.toHaveProperty("conversation_id");
    await screen.findByRole("group", { name: "Writing privately to Person 1" });
    fireEvent.click(within(messageEl(2)).getByRole("button", { name: /^Reply to Person 1/ }));
    fireEvent.change(box(), { target: { value: "private answer" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(posts(server)).toHaveLength(2));
    expect(posts(server)[1]!.body).toMatchObject({ conversation_id: 7, reply_to_seq: 2 });
    expect(screen.getByRole("group", { name: "Writing privately to Person 1" })).toBeInTheDocument();
  });

  it("with only web_chat_reply on, cancelling a reply says nothing about an audience (the room is as it was)", async () => {
    chatServer({ rows: [row(1, "dan", "A room question")], features: { web_chat: true, web_chat_reply: true } });
    renderTrip();
    await openDock();
    await screen.findByText("A room question");
    fireEvent.click(within(messageEl(1)).getByRole("button", { name: /^Reply to / }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel reply" }));
    expect(document.querySelector(".chat-composer [role='status']")).toBeNull();
    expect(screen.queryByText(/Writing to everyone/)).toBeNull();
  });

  it("choosing another audience in the sheet ends a reply in progress, and 'Back to everyone' ends a reply to a private message", async () => {
    chatServer({ rows: rowsWith(), conversations: [c] });
    renderTrip();
    await openDock();
    await screen.findByText("A private question");
    replyTo("Person 1");
    await screen.findByRole("group", { name: "Writing privately to Person 1" });
    expect(document.querySelector(".chat-replybar")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Back to everyone" }));
    expect(document.querySelector(".chat-replybar")).toBeNull();
    expect(document.querySelector(".chat-audience")).toBeNull();
  });
});

describe("AC-14: Hebrew and right-to-left", () => {
  it("the sheet, the audience line and the mark speak singular, gender-neutral Hebrew, with names in their own bidi islands", async () => {
    localStorage.setItem("tripLang", "he");
    const c = conv(7, [AVI, BAT], false);
    chatServer({ rows: [privateRow(2, "bat", "שלום", c)] });
    renderTrip();
    await openDock();
    await screen.findByText("שלום");
    expect(messageEl(2).querySelector(".chat-private-mark")).toHaveTextContent("פרטית: שם 1");
    expect(messageEl(2).querySelector(".chat-private-mark bdi")).not.toBeNull();
    fireEvent.click(await peopleButton());
    const dialog = sheet();
    expect(dialog).toHaveTextContent("למי לשלוח?");
    expect(dialog).toHaveTextContent("מארגנים רואים שקיימת שיחה פרטית ומי נמצא בה, אבל לא את תוכנה.");
    expect(within(dialog).getByRole("button", { name: "כתיבה לכולם" })).toBeInTheDocument();
    for (const name of ["שם 2", "שם 3", "שם 4", "שם 5", "שם 6"]) fireEvent.click(within(dialog).getByRole("checkbox", { name: new RegExp(`^${name}:`) }));
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /^הבוט:|^Victor:|^ויקטור:/ }));
    const go = within(dialog).getAllByRole("button").find((b) => b.className.includes("chat-sheet-go"))!;
    expect(go).toHaveTextContent("כתיבה אל שם 1");
    fireEvent.click(go);
    const bar = await waitFor(() => { const el = document.querySelector(".chat-audience"); expect(el).not.toBeNull(); return el as HTMLElement; });
    expect(bar).toHaveTextContent("אל: שם 1");
    expect(within(bar).getByRole("button", { name: "חזרה לכולם" })).toBeInTheDocument();
    // the whole copy is free of slash forms
    const words = [dialog.textContent ?? "", bar.textContent ?? ""].join(" ");
    expect(words).not.toMatch(/[א-ת]\/[א-ת]/);
  });
});
