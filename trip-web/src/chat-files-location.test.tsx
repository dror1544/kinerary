/**
 * The trip chat's files (S7: AC-25, AC-27) and the phone's location (S11: AC-38, AC-39) in the browser
 * (docs/specs/sprint-9/x-web-group-chat.md). The whole App against a fetch stand-in that plays server/trip-chat.js's routes, a fake
 * XMLHttpRequest for the upload (so progress is observable) and a fake `navigator.geolocation` (so "the browser never asks" is a count).
 */
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { roundFix, takeFix, locationEnabled, LOCATION_KEY, FIX_MAX_AGE_MS, FIX_TIMEOUT_MS, FIX_RETRY_TIMEOUT_MS } from "./chat-location";
import { SOFT_NOTE_MS } from "./chat-location-switch";
import { readAttachments, readRow } from "./chat-api";
import { applyChanges, type Outgoing, type RoomState } from "./chat-room";
import { MemoryBackend, OutboxStore, outboxScope, outboxTrip, useOutboxStoreForTests, type StoredFile } from "./chat-outbox-store";
import { config, dayItems, renderTrip, stubTripFetch, todayContext, useJsdomBasics } from "./test/video-fixtures";

vi.mock("./event-stream", () => ({ startEventStream: () => () => {} }));

const PNG_ID = "ab".repeat(16);
const PDF_ID = "cd".repeat(16);
type Attachment = { id: string; filename: string; mime: string; size: number; read: boolean };
type Row = {
  seq: number; change_seq: number; author_kind: string; author: string | null; text: string; blocks: null;
  addressed: 0 | 1; relay_state: string; created_at: string; attachments?: Attachment[];
};
const T0 = Date.parse("2026-12-03T09:00:00Z");
const row = (seq: number, author: string, text: string, extra: Partial<Row> = {}): Row => ({
  seq, change_seq: seq, author_kind: "member", author, text, blocks: null, addressed: 1, relay_state: "local", created_at: new Date(T0 + seq * 60_000).toISOString(), ...extra,
});

/** The uploads the fake XMLHttpRequest accepted, and what each answered. */
const uploads: Array<{ name: string; size: number; auth: string | null; answer: { status: number; body: unknown } }> = [];
let uploadAnswer: (name: string, size: number) => { status: number; body: unknown } = (name, size) => ({ status: 201, body: { id: name.endsWith(".pdf") ? PDF_ID : PNG_ID, filename: name, mime: name.endsWith(".pdf") ? "application/pdf" : "image/png", size } });
let holdUploads = false;
const pendingUploads: Array<() => void> = [];

class FakeXhr {
  upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  status = 0;
  responseText = "";
  aborted = false;
  private headers = new Map<string, string>();
  open(_method: string, _url: string) { /* recorded by send */ }
  setRequestHeader(name: string, value: string) { this.headers.set(name.toLowerCase(), value); }
  abort() { this.aborted = true; this.onabort?.(); }
  send(form: FormData) {
    const file = form.get("file") as File;
    const answer = uploadAnswer(file.name, file.size);
    uploads.push({ name: file.name, size: file.size, auth: this.headers.get("authorization") ?? null, answer });
    const finish = () => {
      if (this.aborted) return;
      this.upload.onprogress?.({ lengthComputable: true, loaded: file.size, total: file.size });
      this.status = answer.status; this.responseText = JSON.stringify(answer.body); this.onload?.();
    };
    this.upload.onprogress?.({ lengthComputable: true, loaded: Math.floor(file.size / 2), total: file.size });
    if (holdUploads) pendingUploads.push(finish); else setTimeout(finish, 5);
  }
}

function chatServer(opts: { rows?: Row[]; post?: (body: Record<string, unknown>, n: number) => Response | Promise<Response> } = {}) {
  const server = { rows: opts.rows ?? [], calls: [] as Array<{ method: string; path: string; body?: Record<string, unknown> }>, nextSeq: 1000, posts: 0 };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const all = stubTripFetch(() => ({ config: config({ web_chat: true }), today: todayContext(dayItems()), items: dayItems() }));
  const base = all.getMockImplementation()!;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://trip.test");
    if (url.pathname === "/api/events") return new Response(null, { status: 404 });
    if (!url.pathname.startsWith("/api/chat/")) return base(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    server.calls.push({ method, path: url.pathname, body });
    const newest = server.rows.reduce((max, r) => Math.max(max, r.change_seq), 0);
    if (url.pathname === "/api/chat/messages" && method === "GET") return json({ messages: server.rows, has_more: false, cursor: newest, unread: 0 });
    if (url.pathname === "/api/chat/changes") return json({ changes: [], has_more: false, cursor: newest, unread: 0 });
    if (url.pathname === "/api/chat/read") return json({ ok: true, unread: 0 });
    if (url.pathname.startsWith("/api/chat/attachments/") && method === "GET") {
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status: 200, headers: { "content-type": "image/png" } });
    }
    if (url.pathname === "/api/chat/messages" && method === "POST") {
      server.posts += 1;
      if (opts.post) return opts.post(body!, server.posts);
      const ids = Array.isArray(body!.attachments) ? body!.attachments as string[] : [];
      const stored = row(server.nextSeq, "avi", String(body!.text), {
        addressed: body!.addressed ? 1 : 0, relay_state: body!.addressed ? "pending" : "local",
        attachments: ids.map((id) => ({ id, filename: id === PDF_ID ? "ticket.pdf" : "room.png", mime: id === PDF_ID ? "application/pdf" : "image/png", size: 10, read: false })),
      });
      server.nextSeq += 1;
      server.rows.push(stored);
      return json(stored, 201);
    }
    return json({ error: "not stubbed" }, 404);
  }));
  return server;
}

type GeoMode = "ok" | "denied" | "timeout" | "stale" | "unavailable";
// `mode` answers the first look (maximumAge > 0); `retryMode` answers a look that asks for a position taken now (maximumAge 0), and is `mode` when unset.
type Geo = { calls: Array<{ options: PositionOptions }>; mode: GeoMode; retryMode?: GeoMode; position: () => { coords: { latitude: number; longitude: number; accuracy: number }; timestamp: number } };
function stubGeolocation(): Geo {
  const geo: Geo = {
    calls: [], mode: "ok",
    position: () => ({ coords: { latitude: 48.07949, longitude: 7.35849, accuracy: 96.4 }, timestamp: Date.now() - 20_000 }),
  };
  Object.defineProperty(navigator, "geolocation", {
    configurable: true,
    value: {
      getCurrentPosition: (ok: (p: unknown) => void, fail: (e: { code: number }) => void, options: PositionOptions) => {
        geo.calls.push({ options });
        const mode = options.maximumAge === 0 ? geo.retryMode ?? geo.mode : geo.mode;
        if (mode === "denied") fail({ code: 1 });
        else if (mode === "unavailable") fail({ code: 2 });
        else if (mode === "timeout") fail({ code: 3 });
        else if (mode === "stale") ok({ ...geo.position(), timestamp: Date.now() - 10 * 60_000 });
        else ok(geo.position());
      },
    },
  });
  return geo;
}

beforeEach(() => {
  useJsdomBasics();
  uploads.length = 0; pendingUploads.length = 0; holdUploads = false;
  uploadAnswer = (name, size) => ({ status: 201, body: { id: name.endsWith(".pdf") ? PDF_ID : PNG_ID, filename: name, mime: name.endsWith(".pdf") ? "application/pdf" : "image/png", size } });
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
  URL.createObjectURL = vi.fn(() => "blob:fake-thumb");
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => {
  useOutboxStoreForTests(null);
  cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear(); window.location.hash = "";
  Reflect.deleteProperty(navigator, "geolocation");
});

const fab = () => screen.findByRole("button", { name: /^Trip chat/ });
const dock = () => screen.getByRole("dialog");
async function openDock() { fireEvent.click(await fab()); return dock(); }
const posts = (server: ReturnType<typeof chatServer>) => server.calls.filter((call) => call.method === "POST" && call.path === "/api/chat/messages");
const bigFile = (name: string, size: number) => { const file = new File(["x"], name, { type: "application/octet-stream" }); Object.defineProperty(file, "size", { value: size }); return file; };
const pick = (files: File[]) => {
  const input = dock().querySelector<HTMLInputElement>("input[type=file]")!;
  fireEvent.change(input, { target: { files } });
};
const write = (text: string) => fireEvent.change(within(dock()).getByRole("textbox", { name: "Message" }), { target: { value: text } });
const send = () => fireEvent.click(within(dock()).getByRole("button", { name: "Send" }));
const locationSwitch = () => within(dock()).queryByRole("switch", { name: /Let the companion use my location|לאפשר לעוזר/ });

describe("S7: files in the composer (AC-25)", () => {
  it("a file over 25 MB is refused in the chip with the reason and no upload starts; a refused file does not stop the next", async () => {
    chatServer();
    renderTrip();
    await openDock();
    pick([bigFile("huge.pdf", 25 * 1024 * 1024 + 1)]);
    const chips = within(dock()).getByRole("list", { name: "Files to send" });
    expect(within(chips).getByText("huge.pdf")).toBeInTheDocument();
    expect(within(chips).getByRole("status")).toHaveTextContent("Larger than 25 MB");
    expect(uploads).toEqual([]);
    expect(within(dock()).getByRole("button", { name: "Send" })).toBeDisabled();
    fireEvent.click(within(chips).getByRole("button", { name: "Remove huge.pdf" }));
    expect(within(dock()).queryByRole("list", { name: "Files to send" })).toBeNull();
  });

  it("a file of exactly 25 MB goes up; the chip shows progress and then its size; the session's header rides the upload", async () => {
    chatServer();
    renderTrip();
    await openDock();
    holdUploads = true;
    pick([new File([new Uint8Array(25 * 1024 * 1024)], "room.png", { type: "image/png" })]); // a real 25 MB: the limit is inclusive
    const chips = within(dock()).getByRole("list", { name: "Files to send" });
    expect(await within(chips).findByRole("progressbar", { name: "Uploading room.png" })).toBeInTheDocument();
    // The member need not wait: sending is possible while the file goes up (the message waits for it, see "asynchronous sending with files" below).
    expect(within(dock()).getByRole("button", { name: "Send" })).toBeEnabled();
    await act(async () => { pendingUploads.splice(0).forEach((finish) => finish()); });
    await waitFor(() => expect(within(chips).queryByRole("progressbar")).toBeNull());
    expect(chips).toHaveTextContent("25 MB");
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toMatchObject({ name: "room.png", size: 25 * 1024 * 1024, auth: "Bearer test-token" });
    expect(within(dock()).getByRole("button", { name: "Send" })).toBeEnabled();
  });

  it("the server's refusal is shown as the reason (an unsupported type)", async () => {
    chatServer();
    renderTrip();
    await openDock();
    uploadAnswer = () => ({ status: 415, body: { error: "unsupported_file_type" } });
    pick([bigFile("run.exe", 100)]);
    expect(await within(dock()).findByText("This kind of file can't be sent")).toBeInTheDocument();
    // A limit (429) is not a refusal: the queue waits and goes again (chat-outbox.test.ts), so no reason is shown for it.
  });

  it("files alone can be sent: each file is a message of its own and rides its POST by id, and the messages show them", async () => {
    const server = chatServer();
    renderTrip();
    await openDock();
    pick([bigFile("room.png", 1000), bigFile("ticket.pdf", 2000)]);
    await waitFor(() => expect(within(dock()).getByRole("button", { name: "Send" })).toBeEnabled());
    send();
    await waitFor(() => expect(posts(server)).toHaveLength(2));
    expect(posts(server)[0]!.body).toMatchObject({ text: "", addressed: true, attachments: [PNG_ID] });
    expect(posts(server)[1]!.body).toMatchObject({ text: "", addressed: true, attachments: [PDF_ID] });
    expect(posts(server)[0]!.body).not.toHaveProperty("location");
    expect(within(dock()).queryByRole("list", { name: "Files to send" })).toBeNull();
    expect(await within(dock()).findByRole("button", { name: "Open ticket.pdf" })).toBeInTheDocument();
  });

  it("removing a chip while it uploads cancels it, and the message does not claim it", async () => {
    const server = chatServer();
    renderTrip();
    await openDock();
    holdUploads = true;
    pick([bigFile("room.png", 1000)]);
    const chips = within(dock()).getByRole("list", { name: "Files to send" });
    fireEvent.click(within(chips).getByRole("button", { name: "Remove room.png" }));
    expect(within(dock()).queryByRole("list", { name: "Files to send" })).toBeNull();
    await act(async () => { pendingUploads.splice(0).forEach((finish) => finish()); });
    write("just words");
    send();
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    expect(posts(server)[0]!.body).not.toHaveProperty("attachments");
  });
});

describe("S7: files on a message (AC-27)", () => {
  const files: Attachment[] = [
    { id: PNG_ID, filename: "room.png", mime: "image/png", size: 2048, read: true },
    { id: PDF_ID, filename: "ticket.pdf", mime: "application/pdf", size: 123456, read: false },
  ];

  it("an image shows as a thumbnail fetched through the member route, any other file as a chip; 'Read by the companion' only on a file the relay read", async () => {
    const server = chatServer({ rows: [row(1, "avi", "the hotel and the ticket", { attachments: files })] });
    renderTrip();
    await openDock();
    const message = dock().querySelector("#chat-msg-1")!;
    const thumb = await within(message as HTMLElement).findByRole("img", { name: "room.png" });
    expect(thumb).toHaveAttribute("src", "blob:fake-thumb");
    expect(server.calls.some((call) => call.method === "GET" && call.path === `/api/chat/attachments/${PNG_ID}`)).toBe(true);
    expect(server.calls.some((call) => call.path === `/api/chat/attachments/${PDF_ID}`), "a pdf is not fetched until it is opened").toBe(false);
    const chip = within(message as HTMLElement).getByRole("button", { name: "Open ticket.pdf" });
    expect(chip).toHaveTextContent("ticket.pdf");
    expect(chip).toHaveTextContent("121 KB");
    expect(within(message as HTMLElement).getAllByText("Read by the companion")).toHaveLength(1);
    expect(message.querySelector(".chat-file-item:last-child .chat-file-read")).toBeNull();
  });

  it("in Hebrew the labels are Hebrew and the file names keep their own direction", async () => {
    chatServer({ rows: [row(1, "avi", "", { attachments: [{ ...files[0]!, filename: "חדר.png" }] })] });
    localStorage.setItem("tripLang", "he");
    renderTrip();
    fireEvent.click(await screen.findByRole("button", { name: /^צ'אט הטיול/ }));
    const dockEl = screen.getByRole("dialog", { name: "צ'אט הטיול" });
    expect(await within(dockEl).findByText("נקרא על ידי העוזר")).toBeInTheDocument();
    expect(within(dockEl).getByRole("button", { name: "צירוף קבצים" })).toBeInTheDocument();
  });

  it("an unreadable row's attachments are dropped: an id that is not 32 hex characters never becomes a request", () => {
    expect(readAttachments([{ id: "../../etc/passwd", filename: "x", mime: "x", size: 1 }, { id: PNG_ID, filename: "a.png", mime: "image/png", size: 5, read: true }, null, 3]))
      .toEqual([{ id: PNG_ID, filename: "a.png", mime: "image/png", size: 5, read: true }]);
    expect(readAttachments("nope")).toEqual([]);
    expect(readRow({ seq: 1, text: "x", attachments: [{ id: "zz", filename: "x", mime: "x", size: 1 }] })!.attachments).toEqual([]);
  });
});

describe("S11: the phone's location (AC-38, AC-39)", () => {
  it("AC-38: the switch is off by default, and with it off nothing asks the browser: not on opening, not on sending, no location in the message", async () => {
    const geo = stubGeolocation();
    const server = chatServer();
    renderTrip();
    await openDock();
    expect(locationSwitch()).toHaveAttribute("aria-checked", "false");
    expect(locationEnabled()).toBe(false);
    write("a pharmacy near me?");
    send();
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    expect(posts(server)[0]!.body).toEqual({ text: "a pharmacy near me?", addressed: true, client_nonce: expect.any(String) });
    expect(geo.calls).toHaveLength(0);
  });

  it("a browser without geolocation shows no switch at all", async () => {
    chatServer();
    renderTrip();
    await openDock();
    expect(locationSwitch()).toBeNull();
  });

  it("turning it on asks for permission once, now; granted, it is on for this device and stays on after a reload", async () => {
    const geo = stubGeolocation();
    chatServer();
    renderTrip();
    await openDock();
    fireEvent.click(locationSwitch()!);
    await waitFor(() => expect(locationSwitch()).toHaveAttribute("aria-checked", "true"));
    expect(geo.calls).toHaveLength(1);
    expect(localStorage.getItem(LOCATION_KEY)).toBe("on");
    cleanup();
    renderTrip();
    await openDock();
    expect(locationSwitch()).toHaveAttribute("aria-checked", "true");
    expect(geo.calls, "reopening the chat asks nothing").toHaveLength(1);
  });

  it("AC-39: refused permission when turning it on leaves it off with a short reason", async () => {
    const geo = stubGeolocation();
    geo.mode = "denied";
    chatServer();
    renderTrip();
    await openDock();
    fireEvent.click(locationSwitch()!);
    expect(await within(dock()).findByRole("status")).toHaveTextContent("Location is blocked for this site in your browser, so it was turned off.");
    expect(locationSwitch()).toHaveAttribute("aria-checked", "false");
    expect(localStorage.getItem(LOCATION_KEY)).toBeNull();
  });

  it("AC-39: with it on, an addressed message carries {lat, lng, accuracy_m, taken_at} rounded to 3 decimals from a fix at most 2 minutes old", async () => {
    const geo = stubGeolocation();
    const server = chatServer();
    renderTrip();
    await openDock();
    fireEvent.click(locationSwitch()!);
    await waitFor(() => expect(locationSwitch()).toHaveAttribute("aria-checked", "true"));
    write("a pharmacy near me?");
    const before = Date.now();
    send();
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    const location = posts(server)[0]!.body!.location as { lat: number; lng: number; accuracy_m: number; taken_at: string };
    expect(Object.keys(location).sort()).toEqual(["accuracy_m", "lat", "lng", "taken_at"]);
    expect(location).toMatchObject({ lat: 48.079, lng: 7.358, accuracy_m: 96 });
    expect(before - Date.parse(location.taken_at)).toBeLessThanOrEqual(FIX_MAX_AGE_MS);
    expect(geo.calls.at(-1)!.options).toMatchObject({ maximumAge: FIX_MAX_AGE_MS, timeout: FIX_TIMEOUT_MS });
  });

  it("AC-39: a 'family only' message carries none and takes no fix, though the switch stays on", async () => {
    const geo = stubGeolocation();
    const server = chatServer();
    renderTrip();
    await openDock();
    fireEvent.click(locationSwitch()!);
    await waitFor(() => expect(locationSwitch()).toHaveAttribute("aria-checked", "true"));
    const asked = geo.calls.length;
    fireEvent.click(within(dock()).getByRole("switch", { name: "Ask the companion" }));
    write("lunch at one?");
    send();
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    expect(posts(server)[0]!.body).toMatchObject({ addressed: false });
    expect(posts(server)[0]!.body).not.toHaveProperty("location");
    expect(geo.calls).toHaveLength(asked);
    expect(locationSwitch()).toHaveAttribute("aria-checked", "true");
  });

  it("AC-39: a REFUSAL at send time sends the message WITHOUT a location, turns the switch off and says why; it is not retried", async () => {
    const geo = stubGeolocation();
    const server = chatServer();
    renderTrip();
    await openDock();
    fireEvent.click(locationSwitch()!);
    await waitFor(() => expect(locationSwitch()).toHaveAttribute("aria-checked", "true"));
    geo.mode = "denied";
    const asked = geo.calls.length;
    write("where is the station?");
    send();
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    expect(posts(server)[0]!.body).not.toHaveProperty("location");
    expect(posts(server)[0]!.body).toMatchObject({ text: "where is the station?", addressed: true });
    await waitFor(() => expect(locationSwitch()).toHaveAttribute("aria-checked", "false"));
    expect(within(dock()).getByRole("status")).toHaveTextContent("turned off");
    expect(localStorage.getItem(LOCATION_KEY)).toBeNull();
    expect(geo.calls.length, "a refusal is not retried").toBe(asked + 1);
  });

  it("a cached position older than two minutes is retried once for one taken now; the fresh one is sent, and the switch stays on", async () => {
    const geo = stubGeolocation();
    const server = chatServer();
    renderTrip();
    await openDock();
    fireEvent.click(locationSwitch()!);
    await waitFor(() => expect(locationSwitch()).toHaveAttribute("aria-checked", "true"));
    geo.mode = "stale"; geo.retryMode = "ok"; // the phone's cached position is old; asked for one taken now, it has a fresh one
    const asked = geo.calls.length;
    write("anything open nearby?");
    send();
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    expect(posts(server)[0]!.body).toMatchObject({ location: { lat: 48.079, lng: 7.358, accuracy_m: 96 } });
    expect(geo.calls).toHaveLength(asked + 2);
    expect(geo.calls[asked]!.options).toMatchObject({ maximumAge: FIX_MAX_AGE_MS, timeout: FIX_TIMEOUT_MS });
    expect(geo.calls[asked + 1]!.options).toMatchObject({ maximumAge: 0, timeout: FIX_RETRY_TIMEOUT_MS });
    expect(locationSwitch()).toHaveAttribute("aria-checked", "true");
    expect(localStorage.getItem(LOCATION_KEY)).toBe("on");
    expect(within(dock()).queryByRole("status")).toBeNull();
  });

  it("a position still older than two minutes after the retry is not used: the message goes without it, the switch STAYS ON, and a soft note says so", async () => {
    const geo = stubGeolocation();
    const server = chatServer();
    renderTrip();
    await openDock();
    fireEvent.click(locationSwitch()!);
    await waitFor(() => expect(locationSwitch()).toHaveAttribute("aria-checked", "true"));
    geo.mode = "stale"; // however it is asked for
    write("anything open nearby?");
    send();
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    expect(posts(server)[0]!.body).not.toHaveProperty("location");
    expect(posts(server)[0]!.body).toMatchObject({ text: "anything open nearby?", addressed: true });
    const note = await within(dock()).findByRole("status");
    expect(note).toHaveTextContent("Couldn't get a fresh location this time, so the message was sent without it.");
    expect(note).toHaveClass("is-soft");
    expect(locationSwitch()).toHaveAttribute("aria-checked", "true");
    expect(localStorage.getItem(LOCATION_KEY)).toBe("on");
    // The next message tries again, and a good fix clears the note.
    geo.mode = "ok";
    write("and now?");
    send();
    await waitFor(() => expect(posts(server)).toHaveLength(2));
    expect(posts(server)[1]!.body).toHaveProperty("location");
    await waitFor(() => expect(within(dock()).queryByRole("status")).toBeNull());
  });

  it.each([["timeout" as const], ["unavailable" as const]])("a phone that is %s at send time (after the retry too) sends without a location and keeps the switch on", async (mode) => {
    const geo = stubGeolocation();
    const server = chatServer();
    renderTrip();
    await openDock();
    fireEvent.click(locationSwitch()!);
    await waitFor(() => expect(locationSwitch()).toHaveAttribute("aria-checked", "true"));
    geo.mode = mode;
    const asked = geo.calls.length;
    write("a bakery?");
    send();
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    expect(posts(server)[0]!.body).not.toHaveProperty("location");
    expect(geo.calls).toHaveLength(asked + 2); // the look, and the one retry
    expect(await within(dock()).findByRole("status")).toHaveClass("is-soft");
    expect(locationSwitch()).toHaveAttribute("aria-checked", "true");
    expect(localStorage.getItem(LOCATION_KEY)).toBe("on");
  });

  it("the soft note reads in Hebrew and goes away by itself", async () => {
    const geo = stubGeolocation();
    geo.mode = "stale";
    const server = chatServer();
    localStorage.setItem("tripLang", "he");
    localStorage.setItem(LOCATION_KEY, "on");
    renderTrip();
    fireEvent.click(await screen.findByRole("button", { name: /^צ'אט הטיול/ }));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.change(within(dock()).getByRole("textbox", { name: "הודעה" }), { target: { value: "יש מאפייה?" } });
    fireEvent.click(within(dock()).getByRole("button", { name: "שליחה" }));
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    expect(await within(dock()).findByRole("status")).toHaveTextContent("לא הצלחנו לקבל מיקום עדכני הפעם, ולכן ההודעה נשלחה בלעדיו.");
    await act(async () => { await vi.advanceTimersByTimeAsync(SOFT_NOTE_MS + 100); });
    expect(within(dock()).queryByRole("status")).toBeNull();
    expect(locationSwitch()).toHaveAttribute("aria-checked", "true");
  });

  it("turning the switch on when the phone's position is stale (permission not refused) leaves it on, with a soft note", async () => {
    const geo = stubGeolocation();
    geo.mode = "stale";
    chatServer();
    renderTrip();
    await openDock();
    fireEvent.click(locationSwitch()!);
    await waitFor(() => expect(locationSwitch()).toHaveAttribute("aria-checked", "true"));
    expect(localStorage.getItem(LOCATION_KEY)).toBe("on");
    expect(await within(dock()).findByRole("status")).toHaveClass("is-soft");
  });

  it("opening the dock takes no fix, even with the switch on: a location is only taken when an addressed message is posted", async () => {
    const geo = stubGeolocation();
    localStorage.setItem(LOCATION_KEY, "on");
    chatServer();
    renderTrip();
    await openDock();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(geo.calls).toHaveLength(0);
  });

  it("a retry never resends a location, and 'Send again' takes a fresh fix of its own", async () => {
    const geo = stubGeolocation();
    const server = chatServer({ post: (_body, n) => (n === 1 ? new Response(JSON.stringify({ error: "boom" }), { status: 500, headers: { "content-type": "application/json" } }) : new Response(JSON.stringify(row(2000 + n, "avi", "retry", { relay_state: "pending" })), { status: 201, headers: { "content-type": "application/json" } })) });
    renderTrip();
    await openDock();
    fireEvent.click(locationSwitch()!);
    await waitFor(() => expect(locationSwitch()).toHaveAttribute("aria-checked", "true"));
    write("near me?");
    send();
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    expect(posts(server)[0]!.body).toHaveProperty("location");
    fireEvent.click(await within(dock()).findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(posts(server)).toHaveLength(2));
    expect(posts(server)[1]!.body).not.toHaveProperty("location");
    expect(geo.calls.length).toBe(2); // the switch-on and the first send; the retry took none
  });

  it("Send again on an unanswered message takes a fresh fix when the switch is on", async () => {
    const geo = stubGeolocation();
    const server = chatServer({ rows: [row(1, "avi", "is it open?", { relay_state: "unanswered" })] });
    renderTrip();
    await openDock();
    fireEvent.click(locationSwitch()!);
    await waitFor(() => expect(locationSwitch()).toHaveAttribute("aria-checked", "true"));
    fireEvent.click(await within(dock()).findByRole("button", { name: "Send again" }));
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    expect(posts(server)[0]!.body).toMatchObject({ text: "is it open?", addressed: true, location: { lat: 48.079, lng: 7.358 } });
    expect(geo.calls).toHaveLength(2);
  });

  it("the Hebrew switch reads in Hebrew", async () => {
    stubGeolocation();
    chatServer();
    localStorage.setItem("tripLang", "he");
    renderTrip();
    fireEvent.click(await screen.findByRole("button", { name: /^צ'אט הטיול/ }));
    expect(locationSwitch()).toHaveAccessibleName("לאפשר לעוזר להשתמש במיקום שלי");
    expect(locationSwitch()!.textContent).toBe(""); // an icon, no words: the message line keeps the room
  });
});

describe("chat-location: the fix itself", () => {
  it("roundFix: 3 decimals for the coordinates, whole metres for the accuracy, the fix's own time", () => {
    expect(roundFix({ coords: { latitude: 48.07949, longitude: -7.35851, accuracy: 96.5 }, timestamp: Date.parse("2026-12-03T09:00:05.900Z") }))
      .toEqual({ lat: 48.079, lng: -7.359, accuracy_m: 97, taken_at: "2026-12-03T09:00:05.000Z" });
  });

  it("takeFix: ok; denied maps to its reason and is never retried; a browser without geolocation says unsupported; never throws", async () => {
    const geo = stubGeolocation();
    expect(await takeFix()).toMatchObject({ ok: true, fix: { lat: 48.079 } });
    expect(geo.calls).toHaveLength(1);
    geo.mode = "denied"; geo.calls.length = 0;
    expect(await takeFix()).toEqual({ ok: false, reason: "denied" });
    expect(geo.calls).toHaveLength(1);
    Reflect.deleteProperty(navigator, "geolocation");
    expect(await takeFix()).toEqual({ ok: false, reason: "unsupported" });
  });

  it("takeFix: unavailable, timeout and stale are looked at once more, asking for a position taken now; the second answer is the result", async () => {
    const geo = stubGeolocation();
    for (const mode of ["unavailable", "timeout", "stale"] as const) {
      geo.mode = mode; geo.retryMode = undefined; geo.calls.length = 0;
      expect(await takeFix()).toEqual({ ok: false, reason: mode });
      expect(geo.calls.map((call) => call.options.maximumAge)).toEqual([FIX_MAX_AGE_MS, 0]);
      geo.retryMode = "ok"; geo.calls.length = 0;
      expect(await takeFix()).toMatchObject({ ok: true });
      expect(geo.calls).toHaveLength(2);
    }
  });

  it("takeFix: a stale position after the retry is still 'stale' (judged by its own timestamp, never relabelled); a getCurrentPosition that throws is 'unavailable'", async () => {
    const geo = stubGeolocation();
    geo.mode = "stale";
    expect(await takeFix()).toEqual({ ok: false, reason: "stale" });
    Object.defineProperty(navigator, "geolocation", { configurable: true, value: { getCurrentPosition: () => { throw new Error("boom"); } } });
    expect(await takeFix()).toEqual({ ok: false, reason: "unavailable" });
  });
});

// ── Asynchronous sending with files (owner's request, 2026-12-05) ────────────────────────────────────────────────────────────────
// Pressing send frees the composer at once: the message shows as the member's own pending row with the pictures from their own files,
// the files go up in the background (two at a time), and the message is POSTed when they are all up, in the order it was sent.
describe("asynchronous sending with files", () => {
  const idFor = (name: string) => [...name].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("").padEnd(32, "0").slice(0, 32);
  const goodAnswer = (name: string, size: number) => ({ status: 201, body: { id: idFor(name), filename: name, mime: "image/png", size } });
  const png = (name: string) => new File([new Uint8Array(20)], name, { type: "image/png" });
  const settleUploads = async () => {
    for (let round = 0; round < 12; round += 1) await act(async () => { pendingUploads.splice(0).forEach((finish) => finish()); await new Promise((resolve) => setTimeout(resolve, 0)); });
  };
  beforeEach(() => { uploadAnswer = goodAnswer; });
  const bodies = (server: ReturnType<typeof chatServer>) => posts(server).map((call) => call.body!);

  it("the composer is free at once: each picture shows as its own pending message, the words on the first, two files go up at a time, nothing is posted yet", async () => {
    const server = chatServer();
    renderTrip();
    await openDock();
    holdUploads = true;
    pick([png("a.png"), png("b.png"), png("c.png")]);
    write("Dinner tonight");
    send();
    expect(within(dock()).getByRole("textbox", { name: "Message" })).toHaveValue("");
    expect(within(dock()).queryByRole("list", { name: "Files to send" })).toBeNull();
    const rows = () => [...dock().querySelectorAll<HTMLElement>(".is-outgoing")];
    expect(rows()).toHaveLength(3);
    expect(rows()[0]).toHaveTextContent("Dinner tonight");
    expect(rows()[1]).not.toHaveTextContent("Dinner tonight");
    for (const row of rows()) expect(within(row).getAllByRole("img")).toHaveLength(1);
    expect(within(rows()[0]!).getByRole("status")).toHaveTextContent("Uploading…");
    expect(uploads).toHaveLength(2); // the server holds two in flight per member
    expect(posts(server)).toHaveLength(0);
    // The member goes on writing meanwhile.
    expect(within(dock()).getByRole("button", { name: "Send" })).toBeDisabled(); // nothing written yet
    write("and the second message");
    expect(within(dock()).getByRole("button", { name: "Send" })).toBeEnabled();
    await settleUploads();
    await waitFor(() => expect(posts(server)).toHaveLength(3));
    expect(bodies(server).map((body) => [body.text, body.attachments])).toEqual([
      ["Dinner tonight", [idFor("a.png")]], ["", [idFor("b.png")]], ["", [idFor("c.png")]],
    ]);
  });

  it("each picture is posted as soon as ITS upload is done: the first goes while the others are still going up", async () => {
    const server = chatServer();
    renderTrip();
    await openDock();
    holdUploads = true;
    pick([png("a.png"), png("b.png"), png("c.png")]);
    write("caption");
    send();
    await waitFor(() => expect(pendingUploads).toHaveLength(2));
    await act(async () => { pendingUploads.shift()!(); await new Promise((resolve) => setTimeout(resolve, 20)); });
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    expect(bodies(server)[0]).toMatchObject({ text: "caption", attachments: [idFor("a.png")] });
    expect(dock().querySelectorAll(".is-outgoing")).toHaveLength(2);
    await settleUploads();
    await waitFor(() => expect(posts(server)).toHaveLength(3));
  });

  it("messages are posted in the order they were sent, a text message behind the pictures sent before it; each pending row becomes the real one once, with no new download of the pictures", async () => {
    const server = chatServer();
    renderTrip();
    await openDock();
    holdUploads = true;
    pick([png("a.png"), png("b.png")]);
    write("first, with pictures");
    send();
    write("second, words only");
    send();
    await waitFor(() => expect(dock().querySelectorAll(".is-outgoing")).toHaveLength(3));
    expect(dock().querySelectorAll(".is-outgoing")[2]).toHaveTextContent("Sending…");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    expect(posts(server), "the words wait for the pictures sent before them").toHaveLength(0);
    await settleUploads();
    await waitFor(() => expect(posts(server)).toHaveLength(3));
    expect(bodies(server).map((body) => body.text)).toEqual(["first, with pictures", "", "second, words only"]);
    expect(bodies(server).map((body) => body.attachments)).toEqual([[idFor("a.png")], [idFor("b.png")], undefined]);
    await waitFor(() => expect(dock().querySelectorAll(".is-outgoing")).toHaveLength(0));
    expect(within(dock()).getAllByText("first, with pictures")).toHaveLength(1);
    expect(within(dock()).getAllByText("second, words only")).toHaveLength(1);
    const message = dock().querySelector<HTMLElement>("#chat-msg-1000")!;
    expect(within(message).getAllByRole("img")).toHaveLength(1);
    expect(dock().querySelector<HTMLElement>("#chat-msg-1001")!.querySelectorAll("img")).toHaveLength(1);
    expect(server.calls.filter((call) => call.method === "GET" && call.path.startsWith("/api/chat/attachments/")), "the pictures are the member's own copies").toHaveLength(0);
  });

  it("a file that does not go up: it shows its own try again / remove and holds nobody back; the rest of the send, and a later message, are posted", async () => {
    const server = chatServer();
    renderTrip();
    await openDock();
    uploadAnswer = (name, size) => (name === "bad.png" ? { status: 500, body: { error: "save_failed" } } : goodAnswer(name, size));
    pick([png("good.png"), png("bad.png"), png("fine.png")]);
    write("three pictures");
    send();
    const pending = () => dock().querySelector<HTMLElement>(".is-outgoing")!;
    await waitFor(() => expect(posts(server)).toHaveLength(2));
    expect(bodies(server)[0]).toMatchObject({ text: "three pictures", attachments: [idFor("good.png")] });
    expect(bodies(server)[1]).toMatchObject({ text: "", attachments: [idFor("fine.png")] });
    await waitFor(() => expect(pending()).toHaveTextContent("Not sent: a file did not go up"));
    expect(dock().querySelectorAll(".is-outgoing")).toHaveLength(1);
    write("something else");
    send();
    await waitFor(() => expect(posts(server)).toHaveLength(3));
    expect(bodies(server)[2]).toMatchObject({ text: "something else" });
    uploadAnswer = goodAnswer;
    fireEvent.click(within(pending()).getByRole("button", { name: "Try bad.png again" }));
    await waitFor(() => expect(posts(server)).toHaveLength(4));
    expect(bodies(server)[3]).toMatchObject({ text: "", attachments: [idFor("bad.png")] });
    await waitFor(() => expect(dock().querySelectorAll(".is-outgoing")).toHaveLength(0));
  });

  it("when the first picture does not go up the words go with the first picture that is posted; a picture taken off with words and nothing behind it posts the words alone", async () => {
    const server = chatServer();
    renderTrip();
    await openDock();
    uploadAnswer = (name, size) => (name === "bad.png" ? { status: 500, body: { error: "save_failed" } } : goodAnswer(name, size));
    pick([png("bad.png"), png("good.png")]);
    write("keep my words");
    send();
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    expect(bodies(server)[0]).toMatchObject({ text: "keep my words", attachments: [idFor("good.png")] });
    const pending = () => dock().querySelector<HTMLElement>(".is-outgoing")!;
    await waitFor(() => expect(pending()).toHaveTextContent("Not sent"));
    expect(pending()).not.toHaveTextContent("keep my words");
    pick([png("bad.png")]);
    write("only words left");
    send();
    await waitFor(() => expect(dock().querySelectorAll(".is-outgoing")).toHaveLength(2));
    fireEvent.click(within(dock().querySelectorAll<HTMLElement>(".is-outgoing")[1]!).getByRole("button", { name: "Remove bad.png" }));
    await waitFor(() => expect(posts(server)).toHaveLength(2));
    expect(bodies(server)[1]).toMatchObject({ text: "only words left" });
    expect(bodies(server)[1]).not.toHaveProperty("attachments");
    // Only a failed file, no words: removing it removes the message.
    fireEvent.click(within(pending()).getByRole("button", { name: "Remove bad.png" }));
    await waitFor(() => expect(dock().querySelectorAll(".is-outgoing")).toHaveLength(0));
    expect(bodies(server), "no empty message is ever posted").toHaveLength(2);
  });

  it("files that waited past the server's 24-hour window are uploaded again before their message is posted", async () => {
    const server = chatServer();
    const realNow = Date.now.bind(Date);
    let skew = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
    renderTrip();
    await openDock();
    holdUploads = true;
    pick([png("a.png")]);
    write("A");
    send();
    pick([png("b.png")]);
    write("B");
    send();
    await waitFor(() => expect(pendingUploads).toHaveLength(2));
    await act(async () => { pendingUploads.splice(1, 1)[0]!(); }); // b is up first and then waits behind A
    skew = 24 * 3_600_000;
    await settleUploads();
    await waitFor(() => expect(posts(server)).toHaveLength(2));
    expect(bodies(server).map((body) => body.text)).toEqual(["A", "B"]);
    expect(uploads.map((upload) => upload.name), "b went up a second time").toEqual(["a.png", "b.png", "b.png"]);
    vi.restoreAllMocks();
  });

  it("after a reload the photos that were waiting come back as pending rows that say they are being resumed, in both languages; they go up, post, and leave nothing on the phone", async () => {
    const backend = new MemoryBackend();
    useOutboxStoreForTests(new OutboxStore(backend));
    const scope = outboxScope(outboxTrip(), "avi");
    const record = (id: string, order: number, extra: Partial<StoredFile>): StoredFile => ({
      id, trip: outboxTrip(), scope, group: "g-1", order, text: "", addressed: true, createdAt: new Date().toISOString(),
      name: `${id}.png`, type: "image/png", size: 20, savedAt: Date.now(), ...extra,
    });
    await backend.put(record("w-up", 1, { text: "from the lake", uploaded: { id: idFor("up.png"), filename: "up.png", mime: "image/png", size: 20 }, uploadedAt: Date.now() }));
    await backend.put(record("w-blob", 2, { blob: png("blob.png"), name: "blob.png" }));
    const server = chatServer();
    holdUploads = true;
    renderTrip();
    await openDock();
    await waitFor(() => expect(dock().querySelectorAll(".is-outgoing").length + posts(server).length).toBeGreaterThan(0));
    expect(posts(server)[0]!.body).toMatchObject({ client_nonce: "w-up", text: "from the lake", attachments: [idFor("up.png")] });
    const pending = () => dock().querySelectorAll<HTMLElement>(".is-outgoing");
    await waitFor(() => expect(pending()).toHaveLength(1));
    expect(pending()[0]).toHaveTextContent("Resuming 1 photo…");
    expect(uploads.map((upload) => upload.name)).toEqual(["blob.png"]);
    await settleUploads();
    await waitFor(() => expect(posts(server)).toHaveLength(2));
    expect(posts(server)[1]!.body).toMatchObject({ client_nonce: "w-blob", attachments: [idFor("blob.png")] });
    await waitFor(() => expect(pending()).toHaveLength(0));
    expect(backend.records.size).toBe(0);
  });

  it("the resuming line reads in Hebrew, and counts the photos that are still to go", async () => {
    const backend = new MemoryBackend();
    useOutboxStoreForTests(new OutboxStore(backend));
    for (const [index, name] of ["a", "b", "c"].entries()) {
      await backend.put({
        id: `w-${name}`, trip: outboxTrip(), scope: outboxScope(outboxTrip(), "avi"), group: "g-2", order: index + 1, text: "", addressed: true, createdAt: new Date().toISOString(),
        name: `${name}.png`, type: "image/png", size: 20, blob: png(`${name}.png`), savedAt: Date.now(),
      });
    }
    chatServer();
    holdUploads = true;
    localStorage.setItem("tripLang", "he");
    renderTrip();
    fireEvent.click(await screen.findByRole("button", { name: /^צ'אט הטיול/ }));
    const dockEl = screen.getByRole("dialog", { name: "צ'אט הטיול" });
    await waitFor(() => expect(dockEl.querySelectorAll(".is-outgoing")).toHaveLength(3));
    expect(dockEl.querySelector(".is-outgoing")).toHaveTextContent("ממשיך 3 תמונות…");
  });

  it("the location is taken when the message is posted, not when the button was pressed (a fix is good for two minutes only)", async () => {
    const geo = stubGeolocation();
    const server = chatServer();
    renderTrip();
    await openDock();
    fireEvent.click(locationSwitch()!);
    await waitFor(() => expect(locationSwitch()).toHaveAttribute("aria-checked", "true"));
    expect(geo.calls).toHaveLength(1);
    holdUploads = true;
    pick([png("a.png")]);
    write("near here");
    send();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    expect(geo.calls, "no fix yet: the picture is still going up").toHaveLength(1);
    await settleUploads();
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    expect(geo.calls).toHaveLength(2);
    expect(bodies(server)[0]!.location).toMatchObject({ lat: 48.079 });
  });

  it("closing the chat while files go up does not stop them; the message is posted all the same", async () => {
    const server = chatServer();
    renderTrip();
    await openDock();
    holdUploads = true;
    pick([png("a.png")]);
    write("while closed");
    send();
    fireEvent.click(within(dock()).getByRole("button", { name: "Close chat" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await settleUploads();
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    expect(bodies(server)[0]).toMatchObject({ text: "while closed", attachments: [idFor("a.png")] });
  });
});

describe("a pending message and the room's own feed", () => {
  const me = (seq: number, text: string, attachments = 0) => readRow({
    seq, change_seq: seq, author_kind: "member", author: "avi", text, blocks: null, addressed: 1, relay_state: "local", created_at: "2026-12-03T09:00:00.000Z",
    attachments: Array.from({ length: attachments }, () => ({ id: "a".repeat(32), filename: "p.png", mime: "image/png", size: 1, read: false })),
  })!;
  const entry = (patch: Partial<Outgoing>): Outgoing => ({ nonce: "w-1", text: "hello", addressed: true, files: [], jobs: [], group: "g-1", order: 1, status: "sending", afterSeq: 0, created_at: "2026-12-03T09:00:00.000Z", ...patch });
  const state = (outgoing: Outgoing[]): RoomState => ({ rows: [], cursor: 0, hasEarlier: false, unread: 0, outgoing, incoming: null, status: null });

  it("a row with the same words does not settle a message that has not been posted yet (its files are still going up, or it failed to upload)", () => {
    for (const waiting of [entry({ status: "uploading", jobs: ["u1"] }), entry({ status: "failed", why: "upload", jobs: ["u1"] })]) {
      expect(applyChanges(state([waiting]), [me(5, "hello")], 5, 0, "avi").outgoing).toHaveLength(1);
    }
  });

  it("once posted, the same message arriving in the feed settles it (once), by its words and its number of files", () => {
    const posted = entry({ jobs: ["u1"], files: [{ id: "a".repeat(32), filename: "p.png", mime: "image/png", size: 1 }] });
    expect(applyChanges(state([posted]), [me(5, "hello", 0)], 5, 0, "avi").outgoing, "words alone are not this message").toHaveLength(1);
    expect(applyChanges(state([posted]), [me(5, "hello", 1)], 5, 0, "avi").outgoing).toHaveLength(0);
  });
});
