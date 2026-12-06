/**
 * What the browser keeps for photos that wait to be sent (chat-outbox-store.ts): signing out clears it and keeps it cleared, a failing or
 * missing storage says so once and never throws, and a session that ended clears the trip's records.
 */
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppMenu } from "./App";
import { renderTrip, useJsdomBasics } from "./test/video-fixtures";
import { useChatRoom } from "./chat-room";
import { clearOutbox, MemoryBackend, OutboxStore, outboxScope, outboxStore, outboxTrip, reopenOutbox, useOutboxStoreForTests, type StoredFile } from "./chat-outbox-store";

vi.mock("./chat-api", async (original) => {
  const actual = await original<typeof import("./chat-api")>();
  return {
    ...actual,
    getNewestMessages: vi.fn(async () => ({ rows: [], hasMore: false, cursor: 0, unread: 0, status: null })),
    getChatChanges: vi.fn(async () => ({ rows: [], hasMore: false, cursor: 0, unread: 0, status: null })),
    postChatRead: vi.fn(async () => 0),
  };
});

const record = (id: string, trip: string, extra: Partial<StoredFile> = {}): StoredFile => ({
  id, trip, scope: outboxScope(trip, "avi"), group: "g", order: 1, text: "", addressed: true, createdAt: "2026-12-05T09:00:00.000Z",
  name: `${id}.png`, type: "image/png", size: 20, savedAt: Date.now(), ...extra,
});

let backend: MemoryBackend;
beforeEach(() => { useJsdomBasics(); backend = new MemoryBackend(); useOutboxStoreForTests(new OutboxStore(backend)); });
afterEach(() => { cleanup(); useOutboxStoreForTests(null); vi.restoreAllMocks(); Reflect.deleteProperty(window, "runtimeLogout"); });

describe("signing out", () => {
  it("the Sign out button clears this trip's waiting photos BEFORE it signs out, and not another trip's; nothing is written for the trip afterwards", async () => {
    await backend.put(record("mine", outboxTrip()));
    await backend.put(record("elsewhere", "other.test/"));
    const order: string[] = [];
    let finish: () => void = () => {};
    (window as unknown as { runtimeLogout: () => Promise<void> }).runtimeLogout = () => new Promise<void>((resolve) => {
      order.push(`logout (records: ${[...backend.records.keys()].join(",")})`);
      finish = resolve;
    });
    render(<AppMenu open lang="en" currentUser={{ username: "avi" }} setOpen={vi.fn()} setLang={vi.fn()} openModule={vi.fn()} openVideoTab={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /Sign out/ }));
    await waitFor(() => expect(order).toHaveLength(1));
    expect(order[0], "the clear came first").toBe("logout (records: elsewhere)");
    // An upload that ends while the sign-out waits on the network cannot put its record back.
    await act(async () => { await outboxStore().put(record("late", outboxTrip())); });
    expect([...backend.records.keys()]).toEqual(["elsewhere"]);
    finish();
  });

  it("a sign-out that fails opens the storage again, so the photos still waiting are kept", async () => {
    await clearOutbox(outboxTrip());
    const store = outboxStore();
    await store.put(record("refused", outboxTrip()));
    expect(backend.records.size).toBe(0);
    reopenOutbox(outboxTrip());
    await store.put(record("kept", outboxTrip()));
    expect([...backend.records.keys()]).toEqual(["kept"]);
  });

  it("the button reopens the storage when the sign-out throws", async () => {
    vi.spyOn(window, "alert").mockImplementation(() => {});
    (window as unknown as { runtimeLogout: () => Promise<void> }).runtimeLogout = async () => { throw new Error("offline"); };
    render(<AppMenu open lang="en" currentUser={{ username: "avi" }} setOpen={vi.fn()} setLang={vi.fn()} openModule={vi.fn()} openVideoTab={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /Sign out/ }));
    await waitFor(() => expect(window.alert).toHaveBeenCalled());
    await outboxStore().put(record("after", outboxTrip()));
    expect([...backend.records.keys()]).toEqual(["after"]);
  });
});

describe("a session that ended", () => {
  it("a 401 from the trip's API clears what this trip kept, even when the chat was never on the page (a stale token is refused before the dock mounts), and seals it: a later write cannot put a record back; another trip's are untouched", async () => {
    await backend.put(record("old", outboxTrip()));
    await backend.put(record("elsewhere", "other.test/"));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: { "content-type": "application/json" } })));
    renderTrip(); // a token is in storage; every request answers 401, so the chat button never appears
    await waitFor(() => expect([...backend.records.keys()]).toEqual(["elsewhere"]));
    expect(screen.queryByRole("button", { name: /^Trip chat/ })).toBeNull();
    // A late write (an upload that ended after the 401) is refused for this trip, not for another.
    await outboxStore().put(record("late", outboxTrip()));
    await outboxStore().put(record("other-late", "other.test/"));
    expect([...backend.records.keys()].sort()).toEqual(["elsewhere", "other-late"]);
    vi.unstubAllGlobals();
  });

  it("a hook that is mounted when the 401 arrives cannot write its record back afterwards", async () => {
    const trip = outboxTrip();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useChatRoom({ enabled: true, me: "zed", tripKey: trip }), { wrapper });
    await waitFor(() => expect(view.result.current.state).toBeDefined());
    await outboxStore().signOut(trip); // what the App does on the 401
    act(() => view.result.current.send("", true, { jobs: [view.result.current.uploads.add(new File([new Uint8Array(5)], "a.png", { type: "image/png" })).key] }));
    await waitFor(() => expect(view.result.current.state!.outgoing).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(backend.records.size, "sealed: the photo is not written for the trip").toBe(0);
  });
});

describe("storage that does not work says so, once", () => {
  it("a missing or failing storage logs a single line and never throws; a storage that works logs nothing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const missing = new OutboxStore(null);
    await missing.list("x"); await missing.put(record("a", "t")); await missing.remove("a");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toMatch(/chat outbox: browser storage is not available/);
    expect(missing.degraded).toMatch(/not available/);
    warn.mockClear();
    class Full extends MemoryBackend { async put(): Promise<void> { throw new DOMException("quota", "QuotaExceededError"); } }
    const full = new OutboxStore(new Full());
    await full.put(record("a", "t")); await full.put(record("b", "t"));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain("QuotaExceededError");
    expect(full.degraded).toContain("QuotaExceededError");
    warn.mockClear();
    const fine = new OutboxStore(new MemoryBackend());
    await fine.put(record("a", "t")); await fine.list("x");
    expect(warn).not.toHaveBeenCalled();
    expect(fine.degraded).toBeNull();
  });
});
