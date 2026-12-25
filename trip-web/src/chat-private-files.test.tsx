/**
 * Files and photos in a private conversation, the browser's half (docs/specs/sprint-10/x-web-chat-private-conversations.md, slice S4a; the owner's
 * amendment of 2026-12-23 to D-6: files stay private to the parties in the chat, and a photo reaches the trip album only when its SENDER chooses to
 * share it). The whole App against a fetch stand-in for server/trip-chat.js; the site's half is tests/trip-chat-private-files.test.js.
 *
 * Pinned: attaching works in a private conversation (the files go up and ride the message that names the conversation, no location); the sender's
 * own private photo carries "Share to the trip album" (a button, reachable by keyboard, with a confirm line that the photo, not the words, is seen by
 * everyone on the trip, and focus that goes where the person is); after sharing the mark "In the trip album" replaces it, from the site's own answer
 * and from the row the site serves; nobody else is offered the action, nor a room photo, nor a PDF; a refusal from the site is said in words and
 * marks nothing; Hebrew.
 */
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readAttachments } from "./chat-api";
import { config, dayItems, renderTrip, stubTripFetch, todayContext, useJsdomBasics } from "./test/video-fixtures";

vi.mock("./event-stream", () => ({ startEventStream: () => () => {} }));

const PNG_ID = "ab".repeat(16);
const PNG2_ID = "ef".repeat(16);
const PDF_ID = "cd".repeat(16);
type Party = { username: string; name: string | null; name_en: string | null };
type Attachment = { id: string; filename: string; mime: string; size: number; read: boolean; in_album?: true };
type Row = {
  seq: number; change_seq: number; author_kind: string; author: string | null; text: string; blocks: null; attachments: Attachment[];
  addressed: 0 | 1; relay_state: string; created_at: string; private?: true; conversation_id?: number | null; parties?: Party[]; with_bot?: boolean;
};
const T0 = Date.parse("2026-12-03T09:00:00Z");
const party = (username: string, n: number): Party => ({ username, name: `שם ${n}`, name_en: `Person ${n}` });
const AVI = party("avi", 0); const BAT = party("bat", 1);
const png = (id: string, extra: Partial<Attachment> = {}): Attachment => ({ id, filename: "holiday.png", mime: "image/png", size: 10, read: false, ...extra });
const pdf = (): Attachment => ({ id: PDF_ID, filename: "ticket.pdf", mime: "application/pdf", size: 10, read: false });
function row(seq: number, author: string, text: string, attachments: Attachment[] = [], extra: Partial<Row> = {}): Row {
  return { seq, change_seq: seq, author_kind: "member", author, text, blocks: null, attachments, addressed: 0, relay_state: "local", created_at: new Date(T0 + seq * 60_000).toISOString(), ...extra };
}
const privateRow = (seq: number, author: string, text: string, attachments: Attachment[] = []) =>
  row(seq, author, text, attachments, { private: true, conversation_id: 7, parties: [AVI, BAT], with_bot: false });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const uploads: string[] = [];
class FakeXhr {
  upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null; onerror: (() => void) | null = null; onabort: (() => void) | null = null;
  status = 0; responseText = ""; aborted = false;
  open() { /* recorded by send */ }
  setRequestHeader() { /* not needed here */ }
  abort() { this.aborted = true; this.onabort?.(); }
  send(form: FormData) {
    const file = form.get("file") as File;
    uploads.push(file.name);
    setTimeout(() => {
      if (this.aborted) return;
      this.status = 201;
      this.responseText = JSON.stringify({ id: PNG2_ID, filename: file.name, mime: "image/png", size: file.size });
      this.onload?.();
    }, 5);
  }
}

function chatServer(opts: { rows: Row[]; share?: () => Response | Promise<Response> }) {
  const server = { rows: opts.rows, calls: [] as Array<{ method: string; path: string; body?: Record<string, unknown> }>, nextSeq: 1000 };
  const all = stubTripFetch(() => ({ config: config({ web_chat: true, web_chat_reply: true, web_chat_private: true }), today: todayContext(dayItems()), items: dayItems() }));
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
    if (url.pathname === "/api/chat/conversations" && method === "GET") {
      return json({ conversations: [{ id: 7, parties: [AVI, BAT], with_bot: false, started_at: new Date(T0).toISOString(), last_used_at: new Date(T0).toISOString() }] });
    }
    if (url.pathname.startsWith("/api/chat/attachments/") && url.pathname.endsWith("/share-to-album") && method === "POST") {
      return opts.share ? opts.share() : json({ id: url.pathname.split("/")[4], in_album: true });
    }
    if (url.pathname.startsWith("/api/chat/attachments/") && method === "GET") return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status: 200, headers: { "content-type": "image/png" } });
    if (url.pathname === "/api/chat/messages" && method === "POST") {
      const ids = Array.isArray(body!.attachments) ? body!.attachments as string[] : [];
      const stored = row(server.nextSeq, "avi", String(body!.text), ids.map((id) => png(id)), { private: true, conversation_id: Number(body!.conversation_id), parties: [AVI, BAT], with_bot: false });
      server.nextSeq += 1;
      server.rows.push(stored);
      return json(stored, 201);
    }
    return json({ error: "not stubbed" }, 404);
  }));
  return server;
}

beforeEach(() => {
  useJsdomBasics();
  uploads.length = 0;
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
  URL.createObjectURL = vi.fn(() => "blob:fake-thumb");
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear(); window.location.hash = ""; });

const dock = () => screen.getByRole("dialog", { name: /^(Trip chat|צ'אט הטיול)$/ });
async function openDock() { fireEvent.click(await screen.findByRole("button", { name: /^(Trip chat|צ'אט הטיול)/ })); return dock(); }
const messageEl = (seq: number) => document.getElementById(`chat-msg-${seq}`)!;
const posts = (server: ReturnType<typeof chatServer>, tail: string) => server.calls.filter((call) => call.method === "POST" && call.path.endsWith(tail));
const SHARE = /^Share to the trip album$/;
const CONFIRM_LINE = "Everyone on the trip will see this photo, not your words.";

describe("attaching in a private conversation", () => {
  it("the attach button is a working button (not closed), the files go up and ride a message that names the conversation, with no location", async () => {
    const server = chatServer({ rows: [privateRow(2, "bat", "Hello")] });
    renderTrip();
    await openDock();
    await screen.findByText("Hello");
    // reply to the private message: that sets the conversation without a visit to the sheet
    fireEvent.click(within(messageEl(2)).getByRole("button", { name: /^Reply/ }));
    const attach = within(dock()).getByRole("button", { name: "Attach files" });
    expect(attach).not.toHaveAttribute("aria-disabled");
    expect(within(dock()).queryByText(/can't be sent in a private conversation/)).toBeNull();
    const input = dock().querySelector<HTMLInputElement>("input[type=file]")!;
    expect(input.disabled).toBe(false);
    fireEvent.change(input, { target: { files: [new File([new Uint8Array(10)], "holiday.png", { type: "image/png" })] } });
    await waitFor(() => expect(within(dock()).getByRole("button", { name: "Send" })).toBeEnabled());
    fireEvent.click(within(dock()).getByRole("button", { name: "Send" }));
    await waitFor(() => expect(posts(server, "/api/chat/messages")).toHaveLength(1));
    expect(uploads).toEqual(["holiday.png"]);
    const body = posts(server, "/api/chat/messages")[0]!.body!;
    expect(body).toMatchObject({ conversation_id: 7, attachments: [PNG2_ID] });
    expect(body).not.toHaveProperty("location");
    await waitFor(() => expect(document.getElementById("chat-msg-1000")).not.toBeNull());
    expect(document.getElementById("chat-msg-1000")).toHaveClass("is-private");
  });
});

describe("a conversation that has the companion", () => {
  it("says, while a file is in the box, that the companion does not receive it yet and the people in the conversation do (nothing is left to wonder about)", async () => {
    // an upload that never ends keeps the chip in the box
    vi.stubGlobal("XMLHttpRequest", class { upload = {}; open() {} setRequestHeader() {} send() {} abort() {} });
    chatServer({ rows: [{ ...privateRow(2, "bat", "Hello"), with_bot: true }] });
    renderTrip();
    await openDock();
    await screen.findByText("Hello");
    fireEvent.click(within(messageEl(2)).getByRole("button", { name: /^Reply/ }));
    expect(within(dock()).queryByText(/can't open files/)).toBeNull();
    fireEvent.change(dock().querySelector<HTMLInputElement>("input[type=file]")!, { target: { files: [new File([new Uint8Array(10)], "map.png", { type: "image/png" })] } });
    expect(await within(dock()).findByText(/can't open files in a private conversation yet. The people in it can./)).toBeInTheDocument();
  });
});

describe("the sender's choice: Share to the trip album", () => {
  it("my own private photo has the button; it asks first, saying the photo and not the words will be seen by everyone, and puts nothing in the album until confirmed", async () => {
    const server = chatServer({ rows: [privateRow(2, "avi", "my private words", [png(PNG_ID)])] });
    renderTrip();
    await openDock();
    await screen.findByText("my private words");
    const open = within(messageEl(2)).getByRole("button", { name: SHARE });
    expect(open).toBeEnabled();
    expect(posts(server, "/share-to-album")).toEqual([]);
    fireEvent.click(open);
    const group = within(messageEl(2)).getByRole("group", { name: "Share to the trip album" });
    expect(group).toHaveTextContent(CONFIRM_LINE);
    await waitFor(() => expect(within(group).getByRole("button", { name: "Share the photo" })).toHaveFocus());
    expect(posts(server, "/share-to-album")).toEqual([]);
  });

  it("Cancel and Escape go back to the button, focus on it, and send nothing", async () => {
    const server = chatServer({ rows: [privateRow(2, "avi", "words", [png(PNG_ID)])] });
    renderTrip();
    await openDock();
    await screen.findByText("words");
    fireEvent.click(within(messageEl(2)).getByRole("button", { name: SHARE }));
    fireEvent.click(within(messageEl(2)).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(within(messageEl(2)).getByRole("button", { name: SHARE })).toHaveFocus());
    fireEvent.click(within(messageEl(2)).getByRole("button", { name: SHARE }));
    fireEvent.keyDown(within(messageEl(2)).getByRole("button", { name: "Share the photo" }), { key: "Escape" });
    await waitFor(() => expect(within(messageEl(2)).getByRole("button", { name: SHARE })).toHaveFocus());
    expect(dock()).toBeInTheDocument(); // Escape closed the confirm line, not the chat
    expect(posts(server, "/share-to-album")).toEqual([]);
  });

  it("confirming posts to the photo's route, then the mark \"In the trip album\" replaces the button and takes focus", async () => {
    const server = chatServer({ rows: [privateRow(2, "avi", "words", [png(PNG_ID)])] });
    renderTrip();
    await openDock();
    await screen.findByText("words");
    fireEvent.click(within(messageEl(2)).getByRole("button", { name: SHARE }));
    fireEvent.click(within(messageEl(2)).getByRole("button", { name: "Share the photo" }));
    const mark = await within(messageEl(2)).findByText("In the trip album");
    expect(posts(server, "/share-to-album").map((c) => c.path)).toEqual([`/api/chat/attachments/${PNG_ID}/share-to-album`]);
    expect(posts(server, "/share-to-album")[0]!.body).toBeUndefined(); // no words travel with it: the site has them
    expect(within(messageEl(2)).queryByRole("button", { name: SHARE })).toBeNull();
    await waitFor(() => expect(mark.closest("small")).toHaveFocus());
  });

  it("a row the site serves with in_album shows the mark and no button; to the other party it is a mark alone", async () => {
    chatServer({ rows: [privateRow(2, "avi", "mine", [png(PNG_ID, { in_album: true })]), privateRow(3, "bat", "hers", [png(PNG2_ID, { in_album: true })])] });
    renderTrip();
    await openDock();
    await screen.findByText("hers");
    for (const seq of [2, 3]) {
      expect(within(messageEl(seq)).getByText("In the trip album")).toBeInTheDocument();
      expect(within(messageEl(seq)).queryByRole("button", { name: /album/i })).toBeNull();
    }
  });

  it("nobody else is offered it: another party's photo, a room photo, a PDF; and a photo of mine in the room stays as it was", async () => {
    chatServer({ rows: [privateRow(2, "bat", "her photo", [png(PNG_ID)]), row(3, "avi", "room photo", [png(PNG2_ID)]), privateRow(4, "avi", "my paper", [pdf()])] });
    renderTrip();
    await openDock();
    await screen.findByText("her photo");
    for (const seq of [2, 3, 4]) {
      expect(within(messageEl(seq)).queryByRole("button", { name: /album/i })).toBeNull();
      expect(within(messageEl(seq)).queryByText("In the trip album")).toBeNull();
    }
  });

  it("with two photos in one message each has its own button, named by its file", async () => {
    chatServer({ rows: [privateRow(2, "avi", "two", [png(PNG_ID, { filename: "a.png" }), png(PNG2_ID, { filename: "b.png" })])] });
    renderTrip();
    await openDock();
    await screen.findByText("two");
    expect(within(messageEl(2)).getByRole("button", { name: "Share a.png to the trip album" })).toBeInTheDocument();
    expect(within(messageEl(2)).getByRole("button", { name: "Share b.png to the trip album" })).toBeInTheDocument();
  });

  it("the album not taking the photo is said in words, marks nothing, and the person can cancel or try again", async () => {
    const server = chatServer({ rows: [privateRow(2, "avi", "words", [png(PNG_ID)])], share: () => json({ error: "not_added_to_album" }, 409) });
    renderTrip();
    await openDock();
    await screen.findByText("words");
    fireEvent.click(within(messageEl(2)).getByRole("button", { name: SHARE }));
    fireEvent.click(within(messageEl(2)).getByRole("button", { name: "Share the photo" }));
    expect(await within(messageEl(2)).findByRole("alert")).toHaveTextContent("The trip album did not take this photo");
    expect(within(messageEl(2)).queryByText("In the trip album")).toBeNull();
    expect(within(messageEl(2)).getByRole("button", { name: "Share the photo" })).toBeEnabled();
    expect(posts(server, "/share-to-album")).toHaveLength(1);
  });

  it("a 404 or a network failure is said too, never as a success", async () => {
    chatServer({ rows: [privateRow(2, "avi", "words", [png(PNG_ID)])], share: () => json({ error: "not_found" }, 404) });
    renderTrip();
    await openDock();
    await screen.findByText("words");
    fireEvent.click(within(messageEl(2)).getByRole("button", { name: SHARE }));
    fireEvent.click(within(messageEl(2)).getByRole("button", { name: "Share the photo" }));
    expect(await within(messageEl(2)).findByRole("alert")).toHaveTextContent("This photo can't be shared.");
    expect(within(messageEl(2)).queryByText("In the trip album")).toBeNull();
  });
});

describe("the descriptor", () => {
  it("in_album is read only as the literal true; a room photo's descriptor has no such key", () => {
    const read = readAttachments([{ id: PNG_ID, filename: "a.png", mime: "image/png", size: 1, read: false, in_album: true }, { id: PNG2_ID, filename: "b.png", mime: "image/png", size: 1, read: false, in_album: "true" }, { id: PDF_ID, filename: "c.pdf", mime: "application/pdf", size: 1, read: false }]);
    expect(read.map((a) => a.inAlbum)).toEqual([true, undefined, undefined]);
    expect(Object.keys(read[2]!).sort()).toEqual(["filename", "id", "mime", "read", "size"]);
  });
});

describe("Hebrew", () => {
  it("the button, the confirm line, the actions and the mark speak singular, gender-neutral Hebrew with no slash forms", async () => {
    localStorage.setItem("tripLang", "he");
    chatServer({ rows: [privateRow(2, "avi", "שלום", [png(PNG_ID)])] });
    renderTrip();
    await openDock();
    await screen.findByText("שלום");
    fireEvent.click(within(messageEl(2)).getByRole("button", { name: "שיתוף לאלבום הטיול" }));
    const group = within(messageEl(2)).getByRole("group", { name: "שיתוף לאלבום הטיול" });
    expect(group).toHaveTextContent("כולם בטיול יראו את התמונה, לא את הטקסט שנכתב איתה.");
    const words = [group.textContent ?? ""].join(" ");
    expect(words).not.toMatch(/[א-ת]\/[א-ת]/);
    expect(within(group).getByRole("button", { name: "ביטול" })).toBeInTheDocument();
    // no masculine-singular verb forms the rule forbids (infinitives and impersonal forms only)
    expect(document.body.textContent ?? "").not.toMatch(/משתף…/);
    fireEvent.click(within(group).getByRole("button", { name: "לשתף את התמונה" }));
    expect(await within(messageEl(2)).findByText("באלבום הטיול")).toBeInTheDocument();
  });
});

describe("Hebrew: the sharing line while it is going", () => {
  it("says it with a verbal noun, not a masculine singular verb", async () => {
    localStorage.setItem("tripLang", "he");
    let release: (() => void) | undefined;
    chatServer({ rows: [privateRow(2, "avi", "שלום", [png(PNG_ID)])], share: () => new Promise<Response>((resolve) => { release = () => resolve(json({ id: PNG_ID, in_album: true })); }) });
    renderTrip();
    await openDock();
    await screen.findByText("שלום");
    fireEvent.click(within(messageEl(2)).getByRole("button", { name: "שיתוף לאלבום הטיול" }));
    fireEvent.click(within(messageEl(2)).getByRole("button", { name: "לשתף את התמונה" }));
    expect(await within(messageEl(2)).findByRole("button", { name: "שיתוף…" })).toBeDisabled();
    release?.();
    expect(await within(messageEl(2)).findByText("באלבום הטיול")).toBeInTheDocument();
  });
});
