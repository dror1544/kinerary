/**
 * The trip chat's files (S7: AC-25, AC-27) and the phone's location (S11: AC-38, AC-39) in the browser
 * (docs/specs/sprint-9/x-web-group-chat.md). The whole App against a fetch stand-in that plays server/trip-chat.js's routes, a fake
 * XMLHttpRequest for the upload (so progress is observable) and a fake `navigator.geolocation` (so "the browser never asks" is a count).
 */
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { roundFix, takeFix, locationEnabled, LOCATION_KEY, FIX_MAX_AGE_MS, FIX_TIMEOUT_MS } from "./chat-location";
import { readAttachments, readRow } from "./chat-api";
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

type Geo = { calls: Array<{ options: PositionOptions }>; mode: "ok" | "denied" | "timeout" | "stale" | "unavailable"; position: () => { coords: { latitude: number; longitude: number; accuracy: number }; timestamp: number } };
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
        if (geo.mode === "denied") fail({ code: 1 });
        else if (geo.mode === "unavailable") fail({ code: 2 });
        else if (geo.mode === "timeout") fail({ code: 3 });
        else if (geo.mode === "stale") ok({ ...geo.position(), timestamp: Date.now() - 10 * 60_000 });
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
    expect(within(dock()).getByRole("button", { name: "Send" })).toBeDisabled();
    await act(async () => { pendingUploads.splice(0).forEach((finish) => finish()); });
    await waitFor(() => expect(within(chips).queryByRole("progressbar")).toBeNull());
    expect(chips).toHaveTextContent("25 MB");
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toMatchObject({ name: "room.png", size: 25 * 1024 * 1024, auth: "Bearer test-token" });
    expect(within(dock()).getByRole("button", { name: "Send" })).toBeEnabled();
  });

  it("the server's refusal is shown as the reason (an unsupported type, too many at once)", async () => {
    chatServer();
    renderTrip();
    await openDock();
    uploadAnswer = () => ({ status: 415, body: { error: "unsupported_file_type" } });
    pick([bigFile("run.exe", 100)]);
    expect(await within(dock()).findByText("This kind of file can't be sent")).toBeInTheDocument();
    uploadAnswer = () => ({ status: 429, body: { error: "rate_limited" } });
    pick([bigFile("a.png", 100)]);
    expect(await within(dock()).findByText("Too many files at once. Wait a moment.")).toBeInTheDocument();
  });

  it("a message of files alone can be sent: the files ride the POST by id, and the message shows them", async () => {
    const server = chatServer();
    renderTrip();
    await openDock();
    pick([bigFile("room.png", 1000), bigFile("ticket.pdf", 2000)]);
    await waitFor(() => expect(within(dock()).getByRole("button", { name: "Send" })).toBeEnabled());
    send();
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    expect(posts(server)[0]!.body).toMatchObject({ text: "", addressed: true, attachments: [PNG_ID, PDF_ID] });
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

  it("AC-39: a failed fix at send time sends the message WITHOUT a location, turns the switch off and says why", async () => {
    const geo = stubGeolocation();
    const server = chatServer();
    renderTrip();
    await openDock();
    fireEvent.click(locationSwitch()!);
    await waitFor(() => expect(locationSwitch()).toHaveAttribute("aria-checked", "true"));
    geo.mode = "denied";
    write("where is the station?");
    send();
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    expect(posts(server)[0]!.body).not.toHaveProperty("location");
    expect(posts(server)[0]!.body).toMatchObject({ text: "where is the station?", addressed: true });
    await waitFor(() => expect(locationSwitch()).toHaveAttribute("aria-checked", "false"));
    expect(within(dock()).getByRole("status")).toHaveTextContent("turned off");
    expect(localStorage.getItem(LOCATION_KEY)).toBeNull();
  });

  it("AC-39: a fix the browser hands back that is older than two minutes by its own timestamp is not used, however it was asked for", async () => {
    const geo = stubGeolocation();
    const server = chatServer();
    renderTrip();
    await openDock();
    fireEvent.click(locationSwitch()!);
    await waitFor(() => expect(locationSwitch()).toHaveAttribute("aria-checked", "true"));
    geo.mode = "stale";
    write("anything open nearby?");
    send();
    await waitFor(() => expect(posts(server)).toHaveLength(1));
    expect(posts(server)[0]!.body).not.toHaveProperty("location");
    await waitFor(() => expect(locationSwitch()).toHaveAttribute("aria-checked", "false"));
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

  it("takeFix: ok; denied / unavailable / timeout map to their reasons; a browser without geolocation says unsupported; never throws", async () => {
    const geo = stubGeolocation();
    expect(await takeFix()).toMatchObject({ ok: true, fix: { lat: 48.079 } });
    geo.mode = "unavailable"; expect(await takeFix()).toEqual({ ok: false, reason: "unavailable" });
    geo.mode = "timeout"; expect(await takeFix()).toEqual({ ok: false, reason: "timeout" });
    geo.mode = "denied"; expect(await takeFix()).toEqual({ ok: false, reason: "denied" });
    geo.mode = "stale"; expect(await takeFix()).toEqual({ ok: false, reason: "stale" });
    Reflect.deleteProperty(navigator, "geolocation");
    expect(await takeFix()).toEqual({ ok: false, reason: "unsupported" });
  });
});
