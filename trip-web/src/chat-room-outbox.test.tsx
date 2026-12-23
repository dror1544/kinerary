/**
 * Each photo stands on its own, and what a reload or a killed app must not lose is kept (chat-room.ts, chat-outbox-store.ts;
 * docs/specs/sprint-9/x-web-group-chat.md, S7 "Photos that wait to be sent"). The room's hook against a fake server that plays the chat
 * routes (a message is stored once per author and nonce; an upload answers with an id) and an in-memory storage behind the store's own
 * interface. A "reload" is a new hook, a new React Query client and a new upload queue over the SAME storage.
 *
 * The real IndexedDB adapter is not exercised here (no fake-indexeddb in the tree); its failure paths are, with a stand-in factory.
 */
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./api";
import type { ChatFix, UploadedFile } from "./chat-api";
import { applyChanges, type RoomState, useChatRoom } from "./chat-room";
import { clearOutbox, indexedDbBackend, MemoryBackend, OutboxStore, outboxScope, useOutboxStoreForTests, type StoredFile, KEEP_MS } from "./chat-outbox-store";
import { CLAIM_REFRESH_MS } from "./chat-outbox";

type Held = { name: string; file: File; resolve: (file: UploadedFile) => void; reject: (error: unknown) => void; signal: AbortSignal; progress: (n: number) => void };
type Body = { text: string; addressed: boolean; client_nonce: string; attachments?: string[]; location?: ChatFix; reply_to_seq?: number; conversation_id?: number };

const server = vi.hoisted(() => ({
  uploads: [] as Array<unknown>, posts: [] as Array<unknown>, stored: new Map<string, unknown>(), deleted: [] as string[],
  post: null as null | ((body: unknown) => Promise<unknown>),
}));

vi.mock("./chat-api", async (original) => {
  const actual = await original<typeof import("./chat-api")>();
  return {
    ...actual,
    getNewestMessages: vi.fn(async () => ({ rows: [], hasMore: false, cursor: 0, unread: 0, status: null })),
    getChatChanges: vi.fn(async () => ({ rows: [], hasMore: false, cursor: 0, unread: 0, status: null })),
    postChatRead: vi.fn(async () => 0),
    deleteChatAttachment: vi.fn(async (id: string) => { server.deleted.push(id); }),
    uploadChatAttachment: vi.fn((file: File, progress: (n: number) => void, signal: AbortSignal) => new Promise<UploadedFile>((resolve, reject) => {
      const held: Held = { name: file.name, file, resolve, reject, signal, progress };
      signal.addEventListener("abort", () => reject(new ApiError("aborted", 0, {})), { once: true });
      (server.uploads as Held[]).push(held);
    })),
    postChatMessage: vi.fn(async (body: Body) => {
      server.posts.push(body);
      if (server.post) return server.post(body);
      return storeMessage(body);
    }),
  };
});

import { readRow } from "./chat-api";

/** The server's side of a POST: one stored message per nonce, a replay answered with the stored row. */
function storeMessage(body: Body) {
  const known = server.stored.get(body.client_nonce);
  if (known) return known;
  const seq = 100 + server.stored.size;
  const row = readRow({
    seq, change_seq: seq, author_kind: "member", author: "avi", text: body.text, blocks: null, addressed: body.addressed ? 1 : 0, relay_state: "local",
    created_at: "2026-12-05T09:00:00.000Z",
    attachments: (body.attachments ?? []).map((id) => ({ id, filename: `${id.slice(0, 4)}.png`, mime: "image/png", size: 10, read: false })),
  })!;
  server.stored.set(body.client_nonce, row);
  return row;
}

const idFor = (name: string) => [...name].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("").padEnd(32, "0").slice(0, 32);
const png = (name: string) => new File([new Uint8Array(20)], name, { type: "image/png" });
const held = () => server.uploads as Held[];
const bodies = () => server.posts as Body[];
const TRIP = "trip.test/";
const flush = async () => { for (let i = 0; i < 6; i += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };

/** Let every upload that is in flight finish (the names in `fail` fail instead), until nothing is held. */
async function settleUploads(fail: Record<string, unknown> = {}) {
  for (let round = 0; round < 30; round += 1) {
    const open = held().filter((upload) => !upload.signal.aborted && !(upload as Held & { done?: boolean }).done);
    if (!open.length) { await flush(); if (!held().some((upload) => !(upload as Held & { done?: boolean }).done && !upload.signal.aborted)) return; continue; }
    for (const upload of open) {
      (upload as Held & { done?: boolean }).done = true;
      if (upload.name in fail) upload.reject(fail[upload.name]);
      else upload.resolve({ id: idFor(upload.name), filename: upload.name, mime: "image/png", size: 20 });
    }
    await flush();
  }
}

let backend: MemoryBackend;
let store: OutboxStore;
let clients: QueryClient[] = [];

function mount(me = "avi", trip = TRIP) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
  const view = renderHook(() => useChatRoom({ enabled: true, me, tripKey: trip }), { wrapper });
  return { ...view, client };
}
async function ready(hook: ReturnType<typeof mount>) { await waitFor(() => expect(hook.result.current.state).toBeDefined()); await flush(); }
const outgoing = (hook: ReturnType<typeof mount>) => hook.result.current.state!.outgoing;
const addJobs = (hook: ReturnType<typeof mount>, names: string[]) => names.map((name) => hook.result.current.uploads.add(png(name)).key);

beforeEach(() => {
  server.uploads.length = 0; server.posts.length = 0; server.stored.clear(); server.deleted.length = 0; server.post = null;
  backend = new MemoryBackend();
  store = new OutboxStore(backend);
  useOutboxStoreForTests(store);
  URL.createObjectURL = vi.fn(() => "blob:fake");
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => { cleanup(); for (const client of clients) client.clear(); clients = []; useOutboxStoreForTests(null); vi.useRealTimers(); vi.restoreAllMocks(); });

describe("each photo stands on its own", () => {
  it("seven photos, the third fails: the first posts with the words, the others each on their own in the order picked, the third shows try again; trying again posts it", async () => {
    const hook = mount();
    await ready(hook);
    const names = ["p1.png", "p2.png", "p3.png", "p4.png", "p5.png", "p6.png", "p7.png"];
    act(() => hook.result.current.send("Dinner tonight", true, { jobs: addJobs(hook, names) }));
    await waitFor(() => expect(outgoing(hook)).toHaveLength(7));
    expect(outgoing(hook).map((entry) => entry.text)).toEqual(["Dinner tonight", "", "", "", "", "", ""]);
    await settleUploads({ "p3.png": new ApiError("save_failed", 500, {}) });
    await waitFor(() => expect(bodies()).toHaveLength(6));
    expect(bodies().map((body) => [body.text, body.attachments])).toEqual([
      ["Dinner tonight", [idFor("p1.png")]], ["", [idFor("p2.png")]], ["", [idFor("p4.png")]], ["", [idFor("p5.png")]], ["", [idFor("p6.png")]], ["", [idFor("p7.png")]],
    ]);
    const failed = outgoing(hook);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ status: "failed", why: "upload" });
    // The failed photo is still kept for a reload; the posted ones are not.
    expect([...backend.records.values()].map((record) => record.name)).toEqual(["p3.png"]);
    act(() => hook.result.current.retry(failed[0]!.nonce));
    await settleUploads();
    await waitFor(() => expect(bodies()).toHaveLength(7));
    expect(bodies()[6]).toMatchObject({ text: "", attachments: [idFor("p3.png")] });
    await waitFor(() => expect(outgoing(hook)).toHaveLength(0));
    expect(backend.records.size).toBe(0);
    expect(new Set(bodies().map((body) => body.client_nonce)).size, "seven different messages").toBe(7);
  });

  it("when the first photo fails the words ride with the first photo that is posted; a photo taken off hands its words to the next one", async () => {
    const hook = mount();
    await ready(hook);
    act(() => hook.result.current.send("my words", true, { jobs: addJobs(hook, ["a.png", "b.png", "c.png"]) }));
    await settleUploads({ "a.png": new ApiError("save_failed", 500, {}) });
    await waitFor(() => expect(bodies()).toHaveLength(2));
    expect(bodies().map((body) => [body.text, body.attachments])).toEqual([["my words", [idFor("b.png")]], ["", [idFor("c.png")]]]);
    expect(outgoing(hook)[0]).toMatchObject({ status: "failed", text: "" });
    // Another send: its first photo is taken off before anything went: the words go on to the next.
    server.uploads.length = 0;
    act(() => hook.result.current.send("second words", true, { jobs: addJobs(hook, ["d.png", "e.png"]) }));
    await waitFor(() => expect(outgoing(hook).find((entry) => entry.text === "second words")).toBeDefined());
    const first = outgoing(hook).find((entry) => entry.text === "second words")!;
    act(() => hook.result.current.discard(first.nonce));
    await waitFor(() => expect(outgoing(hook).filter((entry) => entry.group === first.group)).toHaveLength(1));
    expect(outgoing(hook).find((entry) => entry.text === "second words")).toBeDefined();
    await settleUploads();
    await waitFor(() => expect(bodies()).toHaveLength(3));
    expect(bodies()[2]).toMatchObject({ text: "second words", attachments: [idFor("e.png")] });
  });

  it("a photo is posted as soon as its own upload is done, and one still going up holds back the ones after it (the order they were picked)", async () => {
    const hook = mount();
    await ready(hook);
    act(() => hook.result.current.send("", true, { jobs: addJobs(hook, ["a.png", "b.png", "c.png"]) }));
    expect(held().map((upload) => upload.name)).toEqual(["a.png", "b.png"]);
    await act(async () => { held()[1]!.resolve({ id: idFor("b.png"), filename: "b.png", mime: "image/png", size: 20 }); });
    await flush();
    expect(bodies(), "b is up but a is not: b waits").toHaveLength(0);
    await act(async () => { held()[0]!.resolve({ id: idFor("a.png"), filename: "a.png", mime: "image/png", size: 20 }); });
    await waitFor(() => expect(bodies().map((body) => body.attachments?.[0])).toEqual([idFor("a.png"), idFor("b.png")]));
    expect(outgoing(hook).map((entry) => entry.status)).toEqual(["uploading"]);
  });

  it("the words alone are an ordinary message, kept nowhere", async () => {
    const hook = mount();
    await ready(hook);
    act(() => hook.result.current.send("just words", true));
    await waitFor(() => expect(bodies()).toHaveLength(1));
    expect(bodies()[0]).toMatchObject({ text: "just words" });
    expect(bodies()[0]).not.toHaveProperty("attachments");
    expect(backend.records.size).toBe(0);
    expect(outgoing(hook)).toHaveLength(0);
  });

  it("the location is taken once per send, for the first message that is posted, and only an addressed send takes one", async () => {
    const fix: ChatFix = { lat: 48.079, lng: 7.358, accuracy_m: 100, taken_at: new Date().toISOString() };
    const take = vi.fn(async () => fix);
    const hook = mount();
    await ready(hook);
    act(() => hook.result.current.send("here", true, { jobs: addJobs(hook, ["a.png", "b.png", "c.png"]), fix: take }));
    await settleUploads();
    await waitFor(() => expect(bodies()).toHaveLength(3));
    expect(take).toHaveBeenCalledTimes(1);
    expect(bodies()[0]!.location).toMatchObject({ lat: 48.079 });
    expect(bodies()[1]).not.toHaveProperty("location");
    expect(bodies()[2]).not.toHaveProperty("location");
    const family = vi.fn(async () => fix);
    server.uploads.length = 0;
    act(() => hook.result.current.send("family only", false, { jobs: addJobs(hook, ["d.png"]), fix: family }));
    await settleUploads();
    await waitFor(() => expect(bodies()).toHaveLength(4));
    expect(family).not.toHaveBeenCalled();
    expect(bodies()[3]).not.toHaveProperty("location");
  });

  it("a limit on messages (many photos in a burst) is waited out for a photo, not shown as a failure", async () => {
    const hook = mount();
    await ready(hook);
    let refused = 0;
    server.post = async (body) => {
      if (refused < 2) { refused += 1; throw new ApiError("rate_limited", 429, { retry_after: 0.03 }); }
      return storeMessage(body as Body);
    };
    act(() => hook.result.current.send("", true, { jobs: addJobs(hook, ["a.png", "b.png"]) }));
    await settleUploads();
    await waitFor(() => expect(outgoing(hook)).toHaveLength(0), { timeout: 3000 });
    expect(refused).toBe(2);
    expect(new Set(bodies().map((body) => body.client_nonce)).size).toBe(2);
    expect(server.stored.size, "two messages, each stored once").toBe(2);
  });

  it("a photo taken off after it went up is let go of at the server; one that was posted is not", async () => {
    const hook = mount();
    await ready(hook);
    server.post = () => new Promise(() => {}); // the first photo is never answered: it stays "sending"
    act(() => hook.result.current.send("", true, { jobs: addJobs(hook, ["a.png", "b.png"]) }));
    await settleUploads();
    await waitFor(() => expect(outgoing(hook).map((entry) => entry.status)).toEqual(["sending", "uploading"]));
    const second = outgoing(hook)[1]!;
    act(() => hook.result.current.discard(second.nonce));
    await waitFor(() => expect(server.deleted).toEqual([idFor("b.png")]));
    expect(backend.records.size, "only the photo that is still to be posted is kept").toBe(1);
  });
});

describe("what a reload or a killed app must not lose", () => {
  it("uploaded ids are posted without uploading again, unuploaded photos go up again from their blobs, nothing is posted twice, and what is on the phone is gone once it is not needed", async () => {
    const first = mount();
    await ready(first);
    server.post = () => new Promise(() => {}); // the app is killed with the first POST in the air
    act(() => first.result.current.send("Four photos", true, { jobs: addJobs(first, ["p1.png", "p2.png", "p3.png", "p4.png"]) }));
    // p1 and p2 are up; p3 is mid-upload, p4 not started.
    await act(async () => {
      held()[0]!.resolve({ id: idFor("p1.png"), filename: "p1.png", mime: "image/png", size: 20 });
      held()[1]!.resolve({ id: idFor("p2.png"), filename: "p2.png", mime: "image/png", size: 20 });
    });
    await waitFor(() => expect(held().map((upload) => upload.name)).toEqual(["p1.png", "p2.png", "p3.png", "p4.png"]));
    await flush();
    const firstNonce = bodies()[0]!.client_nonce;
    expect(bodies()).toHaveLength(1);
    const records = [...backend.records.values()].sort((a, b) => a.order - b.order);
    expect(records.map((record) => record.name)).toEqual(["p1.png", "p2.png", "p3.png", "p4.png"]);
    expect(records.map((record) => Boolean(record.blob)), "bytes only for what is not up yet").toEqual([false, false, true, true]);
    expect(records.map((record) => record.uploaded?.id)).toEqual([idFor("p1.png"), idFor("p2.png"), undefined, undefined]);
    expect(records[0]).toMatchObject({ text: "Four photos", id: firstNonce });

    first.unmount(); // the app is gone
    server.post = null;
    server.uploads.length = 0;
    server.posts.length = 0;

    const second = mount();
    await ready(second);
    await waitFor(() => expect(bodies()).toHaveLength(2));
    expect(outgoing(second).every((entry) => entry.resumed), "the rows say they were resumed").toBe(true);
    await waitFor(() => expect(bodies().map((body) => body.attachments?.[0])).toEqual([idFor("p1.png"), idFor("p2.png")]));
    expect(bodies()[0]).toMatchObject({ client_nonce: firstNonce, text: "Four photos" });
    expect(held().map((upload) => upload.name), "p1 and p2 are not uploaded again; p3 and p4 are, from the first byte").toEqual(["p3.png", "p4.png"]);
    expect(await held()[0]!.file.arrayBuffer()).toHaveProperty("byteLength", 20);
    await settleUploads();
    await waitFor(() => expect(outgoing(second)).toHaveLength(0));
    expect(bodies().map((body) => body.attachments?.[0])).toEqual([idFor("p1.png"), idFor("p2.png"), idFor("p3.png"), idFor("p4.png")]);
    expect([...server.stored.keys()].length, "four messages stored, none twice").toBe(4);
    expect(backend.records.size, "nothing is kept once it is posted").toBe(0);
  });

  it("a reply (D-7) rides with every message of a send: it is in each stored record, and after a reload each photo is posted with the same reply_to_seq", async () => {
    const first = mount();
    await ready(first);
    server.post = () => new Promise(() => {}); // the app is killed with the first POST in the air
    act(() => first.result.current.send("Look at these", true, { jobs: addJobs(first, ["p1.png", "p2.png"]), replyTo: 42 }));
    await act(async () => {
      held()[0]!.resolve({ id: idFor("p1.png"), filename: "p1.png", mime: "image/png", size: 20 });
      held()[1]!.resolve({ id: idFor("p2.png"), filename: "p2.png", mime: "image/png", size: 20 });
    });
    await waitFor(() => expect(bodies()).toHaveLength(1));
    expect(bodies()[0]).toMatchObject({ text: "Look at these", reply_to_seq: 42 });
    await flush();
    expect([...backend.records.values()].map((record) => record.replyTo), "each record keeps the reply").toEqual([42, 42]);
    first.unmount();
    server.post = null; server.uploads.length = 0; server.posts.length = 0;
    const second = mount();
    await ready(second);
    await waitFor(() => expect(bodies()).toHaveLength(2));
    expect(bodies().map((body) => body.reply_to_seq)).toEqual([42, 42]);
    await waitFor(() => expect(outgoing(second)).toHaveLength(0));
  });

  it("a private conversation (S2) rides with every message of a send: it is in each stored record, and after a reload each is posted to the same conversation, never to the room", async () => {
    const first = mount();
    await ready(first);
    server.post = () => new Promise(() => {}); // the app is killed with the first POST in the air
    act(() => first.result.current.send("Look at these", false, { jobs: addJobs(first, ["p1.png", "p2.png"]), conversationId: 7 }));
    await act(async () => {
      held()[0]!.resolve({ id: idFor("p1.png"), filename: "p1.png", mime: "image/png", size: 20 });
      held()[1]!.resolve({ id: idFor("p2.png"), filename: "p2.png", mime: "image/png", size: 20 });
    });
    await waitFor(() => expect(bodies()).toHaveLength(1));
    expect(bodies()[0]).toMatchObject({ conversation_id: 7 });
    await flush();
    expect([...backend.records.values()].map((record) => record.conversationId), "each record keeps the conversation").toEqual([7, 7]);
    first.unmount();
    server.post = null; server.uploads.length = 0; server.posts.length = 0;
    const second = mount();
    await ready(second);
    await waitFor(() => expect(bodies()).toHaveLength(2));
    expect(bodies().map((body) => body.conversation_id)).toEqual([7, 7]);
  });

  it("a stored record whose conversation is not an id the site could have given is dropped, never posted (it could only become the room's)", async () => {
    const base = (id: string, extra: Partial<StoredFile>): StoredFile => ({
      id, trip: TRIP, scope: outboxScope(TRIP, "avi"), group: `g-${id}`, order: Number(id.replace(/\D/g, "")), text: "", addressed: false, createdAt: new Date().toISOString(),
      name: `${id}.png`, type: "image/png", size: 20, savedAt: Date.now(), uploaded: { id: idFor(id), filename: `${id}.png`, mime: "image/png", size: 20 }, uploadedAt: Date.now() - 1000, ...extra,
    });
    await backend.put(base("n1", { conversationId: 0 }));
    await backend.put(base("n2", { conversationId: 1.5 }));
    await backend.put(base("n3", { conversationId: "7" as unknown as number }));
    await backend.put(base("n4", { conversationId: 7 }));
    const hook = mount();
    await ready(hook);
    await waitFor(() => expect(bodies()).toHaveLength(1));
    expect(bodies()[0]).toMatchObject({ conversation_id: 7, attachments: [idFor("n4")] });
    await waitFor(() => expect(hook.result.current.lost).toBe(3));
  });

  it("a private message the site will not take (404, or an organizer turned them off) fails as `private`: no retry loop, and a retry never leaves the conversation", async () => {
    const hook = mount();
    await ready(hook);
    server.post = async () => { throw new ApiError("not_found", 404, {}); };
    act(() => hook.result.current.send("hello", false, { conversationId: 7 }));
    await waitFor(() => expect(outgoing(hook)[0]?.why).toBe("private"));
    expect(outgoing(hook)[0]).toMatchObject({ status: "failed", conversationId: 7 });
    server.post = async () => { throw new ApiError("private_chats_off", 409, {}); };
    act(() => hook.result.current.retry(outgoing(hook)[0]!.nonce));
    await waitFor(() => expect(outgoing(hook)[0]?.why).toBe("private"));
    expect(bodies().every((body) => body.conversation_id === 7)).toBe(true);
  });

  it("a row of mine in the room does not settle a pending private message with the same words, and the other way round", () => {
    const state = { rows: [], cursor: 0, hasEarlier: false, unread: 0, incoming: null, status: null, outgoing: [{ nonce: "n", text: "same words", addressed: false, files: [], jobs: [], group: "g", order: 1, status: "sending" as const, afterSeq: 0, created_at: "x", conversationId: 7 }] };
    const room = readRow({ seq: 5, change_seq: 5, author_kind: "member", author: "avi", text: "same words", blocks: null, addressed: 0, relay_state: "local", created_at: "x" })!;
    const priv = readRow({ seq: 6, change_seq: 6, author_kind: "member", author: "avi", text: "same words", blocks: null, addressed: 0, relay_state: "local", created_at: "x", private: true, conversation_id: 7, parties: [] })!;
    const other = readRow({ seq: 7, change_seq: 7, author_kind: "member", author: "avi", text: "same words", blocks: null, addressed: 0, relay_state: "local", created_at: "x", private: true, conversation_id: 8, parties: [] })!;
    expect(applyChanges(state, [room], 5, 0, "avi").outgoing).toHaveLength(1);
    expect(applyChanges(state, [other], 7, 0, "avi").outgoing).toHaveLength(1);
    expect(applyChanges(state, [priv], 6, 0, "avi").outgoing).toHaveLength(0);
    const roomPending = { ...state, outgoing: [{ ...state.outgoing[0]!, conversationId: undefined }] };
    expect(applyChanges(roomPending, [priv], 6, 0, "avi").outgoing).toHaveLength(1);
    expect(applyChanges(roomPending, [room], 5, 0, "avi").outgoing).toHaveLength(0);
  });

  it("a message that is not a reply stores no reply and posts none", async () => {
    const hook = mount();
    await ready(hook);
    act(() => hook.result.current.send("plain", true, { jobs: addJobs(hook, ["p1.png"]) }));
    await settleUploads();
    await waitFor(() => expect(bodies()).toHaveLength(1));
    expect(bodies()[0]).not.toHaveProperty("reply_to_seq");
  });

  it("the bytes of a photo are dropped from the phone in the same write that records its upload", async () => {
    const hook = mount();
    await ready(hook);
    server.post = () => new Promise(() => {});
    act(() => hook.result.current.send("", true, { jobs: addJobs(hook, ["a.png"]) }));
    await flush();
    expect([...backend.records.values()][0]).toMatchObject({ name: "a.png", blob: expect.any(Blob) });
    await act(async () => { held()[0]!.resolve({ id: idFor("a.png"), filename: "a.png", mime: "image/png", size: 20 }); });
    await flush();
    const record = [...backend.records.values()][0]!;
    expect(record.blob).toBeUndefined();
    expect(record.uploaded?.id).toBe(idFor("a.png"));
  });

  it("a member's pending photos are theirs alone: another member on the same browser neither sees nor posts them, and loses none of their own; another trip's are never touched", async () => {
    const put = (id: string, member: string, trip: string, extra: Partial<StoredFile> = {}) => backend.put({
      id, trip, scope: outboxScope(trip, member), group: `g-${id}`, order: Date.now() * 100, text: "", addressed: true, createdAt: new Date().toISOString(),
      name: `${id}.png`, type: "image/png", size: 20, uploaded: { id: idFor(id), filename: `${id}.png`, mime: "image/png", size: 20 }, uploadedAt: Date.now(), savedAt: Date.now(), ...extra,
    });
    await put("mine", "avi", TRIP);
    await put("theirs", "gil", TRIP);
    await put("elsewhere", "gil", "other.test/");
    const hook = mount("avi");
    await ready(hook);
    await waitFor(() => expect(bodies()).toHaveLength(1));
    expect(bodies()[0]!.attachments).toEqual([idFor("mine")]);
    expect(outgoing(hook).every((entry) => entry.nonce === "mine")).toBe(true);
    expect([...backend.records.keys()].sort(), "the other member's photo on this trip is gone; the other trip's stays").toEqual(["elsewhere"]);
  });

  it("signing out clears what this trip kept, and only this trip's", async () => {
    const hook = mount();
    await ready(hook);
    server.post = () => new Promise(() => {});
    act(() => hook.result.current.send("", true, { jobs: addJobs(hook, ["a.png"]) }));
    await flush();
    await backend.put({ id: "other", trip: "other.test/", scope: outboxScope("other.test/", "avi"), group: "g", order: 1, text: "", addressed: true, createdAt: "", name: "o.png", type: "image/png", size: 1, savedAt: Date.now() });
    expect(backend.records.size).toBe(2);
    await clearOutbox(TRIP);
    expect([...backend.records.keys()]).toEqual(["other"]);
  });

  it("storage that is missing, refuses or fails never stops the chat: the photos go as they did before there was any storage", async () => {
    class Broken extends MemoryBackend {
      async list(): Promise<StoredFile[]> { throw new Error("SecurityError"); }
      async put(): Promise<void> { throw new DOMException("quota", "QuotaExceededError"); }
      async remove(): Promise<void> { throw new Error("gone"); }
      async removeOthers(): Promise<void> { throw new Error("gone"); }
      async clearTrip(): Promise<void> { throw new Error("gone"); }
    }
    const throwingFactory = { open: () => { throw new Error("SecurityError"); } } as unknown as IDBFactory;
    const brokenOpen = { open: () => { const request = {} as IDBOpenDBRequest; setTimeout(() => (request.onerror as (() => void) | null)?.(), 0); return request; } } as unknown as IDBFactory;
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    for (const candidate of [new OutboxStore(null), new OutboxStore(new Broken()), new OutboxStore(indexedDbBackend(throwingFactory)), new OutboxStore(indexedDbBackend(brokenOpen))]) {
      useOutboxStoreForTests(candidate);
      server.uploads.length = 0; server.posts.length = 0; server.stored.clear();
      const hook = mount();
      await ready(hook);
      act(() => hook.result.current.send("still works", true, { jobs: addJobs(hook, ["a.png", "b.png"]) }));
      await settleUploads();
      await waitFor(() => expect(bodies()).toHaveLength(2));
      expect(bodies()[0]).toMatchObject({ text: "still works" });
      await waitFor(() => expect(outgoing(hook)).toHaveLength(0));
      hook.unmount();
    }
    await clearOutbox(TRIP, 50);
    expect(await new OutboxStore(indexedDbBackend(throwingFactory)).list("x")).toEqual([]);
    expect(unhandled).not.toHaveBeenCalled();
    process.off("unhandledRejection", unhandled);
    // a browser with no IndexedDB at all
    expect(indexedDbBackend(undefined)).toBeNull();
  });

  it("older than the server's claim window: an id alone is dropped with a note, a photo whose bytes are still here goes up again, and what nobody came back for in a week is dropped", async () => {
    const base = (id: string, extra: Partial<StoredFile>): StoredFile => ({
      id, trip: TRIP, scope: outboxScope(TRIP, "avi"), group: `g-${id}`, order: Number(id.replace(/\D/g, "")), text: "", addressed: true, createdAt: new Date().toISOString(),
      name: `${id}.png`, type: "image/png", size: 20, savedAt: Date.now(), ...extra,
    });
    const stale = Date.now() - CLAIM_REFRESH_MS - 60_000;
    await backend.put(base("n1", { uploaded: { id: idFor("n1"), filename: "n1.png", mime: "image/png", size: 20 }, uploadedAt: stale }));
    await backend.put(base("n2", { blob: png("n2.png"), savedAt: Date.now() - 2 * 24 * 3_600_000 }));
    await backend.put(base("n3", { blob: png("n3.png"), savedAt: Date.now() - KEEP_MS - 1000 }));
    await backend.put(base("n4", { uploaded: { id: idFor("n4"), filename: "n4.png", mime: "image/png", size: 20 }, uploadedAt: Date.now() - 3_600_000 }));
    const hook = mount();
    await ready(hook);
    await waitFor(() => expect(hook.result.current.lost).toBe(2));
    await settleUploads();
    await waitFor(() => expect(bodies().map((body) => body.attachments?.[0]).sort()).toEqual([idFor("n2.png"), idFor("n4")].sort()));
    expect(held().map((upload) => upload.name)).toEqual(["n2.png"]);
    act(() => hook.result.current.dismissLost());
    expect(hook.result.current.lost).toBe(0);
    await waitFor(() => expect(backend.records.size).toBe(0));
  });

  it("an id the server no longer holds (swept, or never claimed in time) and no bytes to send again: the row goes with a visible note, not a stuck failure", async () => {
    await backend.put({
      id: "gone", trip: TRIP, scope: outboxScope(TRIP, "avi"), group: "g", order: 1, text: "", addressed: true, createdAt: new Date().toISOString(),
      name: "gone.png", type: "image/png", size: 20, uploaded: { id: idFor("gone"), filename: "gone.png", mime: "image/png", size: 20 }, uploadedAt: Date.now() - 1000, savedAt: Date.now(),
    });
    server.post = async () => { throw new ApiError("invalid_attachments", 400, {}); };
    const hook = mount();
    await ready(hook);
    await waitFor(() => expect(hook.result.current.lost).toBe(1));
    expect(outgoing(hook)).toHaveLength(0);
    await waitFor(() => expect(backend.records.size).toBe(0));
  });

  it("a photo whose upload was claimed too late is uploaded again from its bytes when they are still here (a live page)", async () => {
    const hook = mount();
    await ready(hook);
    let tries = 0;
    server.post = async (body) => { tries += 1; if (tries === 1) throw new ApiError("invalid_attachments", 400, {}); return storeMessage(body as Body); };
    act(() => hook.result.current.send("", true, { jobs: addJobs(hook, ["a.png"]) }));
    await settleUploads();
    await waitFor(() => expect(outgoing(hook)).toHaveLength(0));
    expect(held().map((upload) => upload.name), "uploaded a second time").toEqual(["a.png", "a.png"]);
    expect(server.deleted, "and the first copy was let go of").toEqual([idFor("a.png")]);
    expect(hook.result.current.lost).toBe(0);
  });
});

describe("the page comes back to the screen", () => {
  it("an upload the system froze (no progress for a while) is stopped and started again when the page is visible, and a photo that came into storage meanwhile is picked up", async () => {
    const hook = mount();
    await ready(hook);
    act(() => hook.result.current.send("", true, { jobs: addJobs(hook, ["a.png"]) }));
    expect(held()).toHaveLength(1);
    const real = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => real + 60_000);
    await backend.put({
      id: "late", trip: TRIP, scope: outboxScope(TRIP, "avi"), group: "g", order: 2, text: "", addressed: true, createdAt: new Date().toISOString(),
      name: "late.png", type: "image/png", size: 20, uploaded: { id: idFor("late"), filename: "late.png", mime: "image/png", size: 20 }, uploadedAt: real, savedAt: real,
    });
    act(() => { window.dispatchEvent(new Event("pageshow")); });
    await waitFor(() => expect(held()).toHaveLength(2));
    expect(held()[0]!.signal.aborted).toBe(true);
    expect(held()[1]!.name).toBe("a.png");
    await waitFor(() => expect(bodies().map((body) => body.attachments?.[0])).toContain(idFor("late")));
    // While hidden nothing is touched.
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(held()).toHaveLength(2);
  });

  it("a POST the system froze never answers: when the page is back it is asked again with the same nonce, and the server stores it once", async () => {
    const hook = mount();
    await ready(hook);
    let calls = 0;
    server.post = (body) => { calls += 1; return calls === 1 ? new Promise(() => {}) : Promise.resolve(storeMessage(body as Body)); };
    act(() => hook.result.current.send("", true, { jobs: addJobs(hook, ["a.png"]) }));
    await settleUploads();
    await waitFor(() => expect(bodies()).toHaveLength(1));
    const real = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => real + 60_000);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await waitFor(() => expect(bodies()).toHaveLength(2));
    expect(bodies()[1]!.client_nonce).toBe(bodies()[0]!.client_nonce);
    await waitFor(() => expect(outgoing(hook)).toHaveLength(0));
    expect(server.stored.size).toBe(1);
  });
});

describe("a pending message is settled by its files, not only by its words", () => {
  it("two photos with no words are two messages: a row of mine with the other photo does not settle this one", () => {
    const row = (seq: number, id: string) => readRow({ seq, change_seq: seq, author_kind: "member", author: "avi", text: "", blocks: null, addressed: 1, relay_state: "local", created_at: "2026-12-05T09:00:00.000Z", attachments: [{ id, filename: "p.png", mime: "image/png", size: 1, read: false }] })!;
    const entry = (nonce: string, id: string) => ({
      nonce, text: "", addressed: true, files: [{ id, filename: "p.png", mime: "image/png", size: 1 }], jobs: [], group: "g", order: 1, status: "sending" as const,
      afterSeq: 0, created_at: "2026-12-05T09:00:00.000Z",
    });
    const state: RoomState = { rows: [], cursor: 0, hasEarlier: false, unread: 0, outgoing: [entry("n1", idFor("a")), entry("n2", idFor("b"))], incoming: null, status: null };
    const settled = applyChanges(state, [row(5, idFor("b"))], 5, 0, "avi");
    expect(settled.outgoing.map((pending) => pending.nonce)).toEqual(["n1"]);
  });
});
