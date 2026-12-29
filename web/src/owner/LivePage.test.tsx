import { act, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import OwnerApp from "./OwnerApp";
import type { LiveSnapshot } from "./live-api";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const SESSION = { owner: { id: "ownr_1", username: "dror" }, via: "session" };

/** A stand-in for the browser's EventSource that a test drives by hand. */
class FakeEventSource {
  static readonly CLOSED = 2;
  static instances: FakeEventSource[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closedByPage = false;
  private listeners = new Map<string, Array<(event: Event) => void>>();
  constructor(readonly url: string) { FakeEventSource.instances.push(this); }
  addEventListener(type: string, listener: (event: Event) => void) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]); }
  close() { this.closedByPage = true; this.readyState = 2; }
  open() { this.readyState = 1; this.onopen?.(); }
  emit(type: string, data: unknown) { for (const l of this.listeners.get(type) ?? []) l(new MessageEvent(type, { data: JSON.stringify(data) })); }
  static get last() { return FakeEventSource.instances[FakeEventSource.instances.length - 1]!; }
}

const health = (over: Record<string, unknown> = {}) => ({
  at: "2026-12-05T12:00:00Z",
  relay: { status: "ok", state: "up", observedAt: new Date().toISOString() },
  whatsappBridge: { status: "ok", state: "connected", observedAt: new Date().toISOString() },
  gateways: { status: "ok", running: 4, stopped: 1, duplicate: 0, absent: 0, unobserved: 0, wantedButNotRunning: 0, failing: 0, lastSweepAt: new Date().toISOString() },
  database: { status: "ok" },
  events: { status: "ok", lastEventAt: new Date().toISOString() },
  ...over,
});
const snapshot = (over: Partial<LiveSnapshot> = {}): LiveSnapshot => ({
  generatedAt: "2026-12-05T12:00:00Z", cursor: 41,
  windows: { fiveMinutesSince: "2026-12-05T11:55:00Z", todaySince: "2026-12-05T00:00:00Z" },
  trips: [
    {
      id: "trip_alsace0001", slug: "alsace-2026", state: "ready_private", release: { id: "rel_1", revision: "abcdef012345", status: "available" }, activeNow: true, lastMessageAt: new Date().toISOString(),
      channels: [
        { channel: "telegram", lastInAt: new Date().toISOString(), lastOutAt: new Date().toISOString(), in5m: 3, out5m: 2, inToday: 11, outToday: 9, in5mByRole: { organizer: 1, member: 2, unknown: 0 }, inTodayByRole: { organizer: 4, member: 6, unknown: 1 } },
        { channel: "whatsapp", lastInAt: null, lastOutAt: null, in5m: 0, out5m: 0, inToday: 1, outToday: 0, in5mByRole: { organizer: 0, member: 0, unknown: 0 }, inTodayByRole: { organizer: 0, member: 0, unknown: 1 } },
      ],
    },
    { id: "trip_japan00002", slug: "japan-2025", state: "active", release: null, activeNow: false, lastMessageAt: null, channels: [] },
  ],
  changes: [{ kind: "release_rolled", at: "2026-12-05T10:00:00Z", trip: "trip_alsace0001", from: null, to: "rel_1", result: "ok", failedStep: null }],
  health: health() as LiveSnapshot["health"],
  ...over,
});

function stub(handler: (url: string) => Response | undefined) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url === "/v1/owner/session") return json(SESSION);
    return handler(url) ?? json({}, 404);
  }));
  return calls;
}
function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}><MemoryRouter initialEntries={["/owner/live"]}><Routes><Route path="/owner/*" element={<OwnerApp />} /></Routes></MemoryRouter></QueryClientProvider>);
}

describe("the owner's Live page", () => {
  beforeEach(() => { vi.unstubAllGlobals(); FakeEventSource.instances = []; vi.stubGlobal("EventSource", FakeEventSource); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("shows the active trips with their release and per-channel counts, and a health panel that says what each part reported", async () => {
    stub((url) => url === "/v1/owner/live/snapshot" ? json(snapshot()) : undefined);
    renderPage();
    const trips = await screen.findByRole("table", { name: "Active trips" });
    expect(within(trips).getByText("alsace-2026 ●")).toBeInTheDocument();
    expect(within(trips).getByText("abcdef012345 (available)")).toBeInTheDocument();
    const telegram = within(trips).getByText("Telegram").closest("tr")!;
    expect(within(telegram).getAllByRole("cell").map((c) => c.textContent)).toEqual(expect.arrayContaining(["3", "2", "11", "9"]));
    expect(within(trips).getByText("4 org · 6 members · 1 unknown")).toBeInTheDocument();
    expect(within(trips).getByText("WhatsApp")).toBeInTheDocument();
    expect(within(trips).getByText("No messages recorded")).toBeInTheDocument();
    expect(within(trips).getByText("unknown")).toBeInTheDocument(); // japan: no release recorded
    const panel = screen.getByRole("table", { name: "Health" });
    for (const part of ["Relay", "WhatsApp bridge", "Companion gateways", "Database", "Message feed"]) expect(within(panel).getByText(part)).toBeInTheDocument();
    expect(within(panel).getByText(/4 running, 1 stopped/)).toBeInTheDocument();
    expect(await screen.findByRole("table", { name: "Trip changes" })).toHaveTextContent(/Release rel_1 rolled: ok/);
  });

  it("says plainly when a part has not reported, rather than showing it green", async () => {
    stub((url) => url === "/v1/owner/live/snapshot" ? json(snapshot({ health: health({
      relay: { status: "unknown", state: null, observedAt: null },
      whatsappBridge: { status: "stale", state: "connected", observedAt: new Date(Date.now() - 120_000).toISOString() },
      gateways: { status: "degraded", running: 1, stopped: 0, duplicate: 0, absent: 0, unobserved: 0, wantedButNotRunning: 2, failing: 1, lastSweepAt: null },
      events: { status: "unknown", lastEventAt: null },
    }) as LiveSnapshot["health"] })) : undefined);
    renderPage();
    const panel = await screen.findByRole("table", { name: "Health" });
    expect(within(panel).getByText(/has not reported: the relay writes a heartbeat only with OWNER_LIVE_ENABLED=1/)).toBeInTheDocument();
    expect(within(panel).getByText("Stale")).toBeInTheDocument();
    expect(within(panel).getByText(/2 wanted but not running/)).toBeInTheDocument();
    expect(within(panel).getByText(/assistant events are not being recorded/)).toBeInTheDocument();
    expect(within(panel).getAllByText("Not reported").length).toBe(2);
  });

  it("opens the stream from the snapshot's cursor, shows a message the moment it arrives without any words, and re-reads the snapshot for the counts", async () => {
    const calls = stub((url) => url === "/v1/owner/live/snapshot" ? json(snapshot()) : undefined);
    renderPage();
    await screen.findByRole("table", { name: "Active trips" });
    await waitFor(() => expect(FakeEventSource.instances.length).toBe(1));
    expect(FakeEventSource.last.url).toBe("/v1/owner/live?after=41");
    act(() => FakeEventSource.last.open());
    expect(await screen.findByRole("status", { name: "Stream status" })).toHaveTextContent(/Live/);
    // A rogue frame with extra fields: only the known ones are ever drawn.
    act(() => FakeEventSource.last.emit("message", {
      seq: 42, at: new Date().toISOString(), trip: "trip_alsace0001", channel: "web", direction: "in", role: "organizer", kind: "request_forwarded", outcome: "dispatched",
      text: "SENTINEL-WORDS-A-PERSON-SAID", sender: "SENTINEL-NAME", chat_id: "-100123456",
    }));
    const feed = await screen.findByRole("table", { name: "Recent messages" });
    expect(within(feed).getByText("alsace-2026")).toBeInTheDocument();
    expect(within(feed).getByText("Web chat")).toBeInTheDocument();
    expect(within(feed).getByText(/In: message from an organizer to the companion/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/SENTINEL|-100123456/);
    // The counts come from the server again, not from the page's own tally.
    await waitFor(() => expect(calls.filter((u) => u === "/v1/owner/live/snapshot").length).toBeGreaterThanOrEqual(2), { timeout: 6000 });
  });

  it("puts a change from the stream at the top of the timeline, and takes a health frame as the new health", async () => {
    stub((url) => url === "/v1/owner/live/snapshot" ? json(snapshot()) : undefined);
    renderPage();
    await screen.findByRole("table", { name: "Active trips" });
    await waitFor(() => expect(FakeEventSource.instances.length).toBe(1));
    act(() => {
      FakeEventSource.last.emit("change", { kind: "lifecycle", at: new Date().toISOString(), trip: "trip_japan00002", state: "completed", suspended: false });
      FakeEventSource.last.emit("change", { kind: "plan_change", at: new Date(Date.now() - 1000).toISOString(), trip: "trip_alsace0001" });
      FakeEventSource.last.emit("health", health({ whatsappBridge: { status: "down", state: "logged_out", observedAt: new Date().toISOString() } }));
    });
    const timeline = await screen.findByRole("table", { name: "Trip changes" });
    const rows = within(timeline).getAllByRole("row").slice(1).map((r) => r.textContent);
    expect(rows[0]).toMatch(/japan-2025.*Now completed/);
    expect(rows[1]).toMatch(/alsace-2026.*The plan changed/);
    expect(rows[2]).toMatch(/Release rel_1 rolled: ok/);
    expect(within(screen.getByRole("table", { name: "Health" })).getByText("Down")).toBeInTheDocument();
    expect(within(screen.getByRole("table", { name: "Health" })).getByText(/logged out/)).toBeInTheDocument();
  });

  it("adds the document store and the refused system sends to the health block, one line each", async () => {
    stub((url) => url === "/v1/owner/live/snapshot" ? json(snapshot({ health: health({
      documentStore: { state: "ready", reason: null, at: new Date().toISOString() },
      systemSendRefusals: { today: 2, last7Days: 9, byChannel: [{ channel: "whatsapp", today: 2, last7Days: 8 }, { channel: "telegram", today: 0, last7Days: 1 }] },
    }) as LiveSnapshot["health"] })) : undefined);
    renderPage();
    await screen.findByRole("table", { name: "Health" });
    expect(screen.getByText("Document store: ready")).toBeInTheDocument();
    const sends = screen.getByText("System sends refused: 2 today, 9 this week");
    expect(sends).toHaveTextContent("WhatsApp 8, Telegram 1");
  });

  it("says a store that is not ready in words, with the reason", async () => {
    stub((url) => url === "/v1/owner/live/snapshot" ? json(snapshot({ health: health({ documentStore: { state: "not_ready", reason: "NO_MARKER", at: new Date().toISOString() } }) as LiveSnapshot["health"] })) : undefined);
    renderPage();
    expect(await screen.findByText("Document store: not ready, the volume's marker file is missing")).toBeInTheDocument();
  });

  it("shows neither fact when they are null or absent, and no sends line when both counts are zero", async () => {
    stub((url) => url === "/v1/owner/live/snapshot" ? json(snapshot({ health: health({ documentStore: null, systemSendRefusals: { today: 0, last7Days: 0, byChannel: [] } }) as LiveSnapshot["health"] })) : undefined);
    renderPage();
    await screen.findByRole("table", { name: "Health" });
    expect(screen.queryByText(/Document store/)).toBeNull();
    expect(screen.queryByText(/System sends refused/)).toBeNull();
  });

  it("keeps the two facts when a health frame from the stream does not carry them", async () => {
    stub((url) => url === "/v1/owner/live/snapshot" ? json(snapshot({ health: health({ documentStore: { state: "ready", reason: null, at: new Date().toISOString() } }) as LiveSnapshot["health"] })) : undefined);
    renderPage();
    await screen.findByText("Document store: ready");
    await waitFor(() => expect(FakeEventSource.instances.length).toBe(1));
    act(() => FakeEventSource.last.emit("health", health({ whatsappBridge: { status: "down", state: "logged_out", observedAt: new Date().toISOString() } })));
    expect(await screen.findByText("Down")).toBeInTheDocument();
    expect(screen.getByText("Document store: ready")).toBeInTheDocument();
  });

  it("shows a switch change as one line like its neighbours, from the snapshot and from the stream", async () => {
    stub((url) => url === "/v1/owner/live/snapshot" ? json(snapshot({ changes: [
      { kind: "switch_changed", at: "2026-12-05T10:30:00Z", trip: "trip_alsace0001", switch: "web_chat", on: true, scope: "trip" },
    ] as LiveSnapshot["changes"] })) : undefined);
    renderPage();
    const timeline = await screen.findByRole("table", { name: "Trip changes" });
    expect(within(timeline).getByText("Web chat turned on for this trip")).toBeInTheDocument();
    expect(within(timeline).getAllByRole("row")[1]).toHaveTextContent("alsace-2026");
    await waitFor(() => expect(FakeEventSource.instances.length).toBe(1));
    act(() => FakeEventSource.last.emit("change", { kind: "switch_changed", at: new Date().toISOString(), trip: "trip_japan00002", switch: "whatsapp", on: false, scope: "trip" }));
    expect(await within(timeline).findByText("WhatsApp turned off for this trip")).toBeInTheDocument();
  });

  it("names a changed trip that is not active, and falls back to its id when the server sends no name", async () => {
    stub((url) => url === "/v1/owner/live/snapshot" ? json(snapshot({ tripSlugs: { trip_draft00003: "oslo-2027" }, changes: [
      { kind: "lifecycle", at: "2026-12-05T10:30:00Z", trip: "trip_draft00003", state: "draft", suspended: false },
      { kind: "lifecycle", at: "2026-12-05T10:20:00Z", trip: "trip_gone000004", state: "draft", suspended: false },
    ] })) : undefined);
    renderPage();
    const rows = within(await screen.findByRole("table", { name: "Trip changes" })).getAllByRole("row");
    expect(rows[1]).toHaveTextContent("oslo-2027");
    expect(rows[2]).toHaveTextContent("trip_gone000004");
  });

  it("reads a switch change that names no trip or a different spelling without breaking", async () => {
    stub((url) => url === "/v1/owner/live/snapshot" ? json(snapshot({ changes: [
      { kind: "switch_changed", at: "2026-12-05T10:30:00Z", trip: null, name: "web_chat", enabled: false, scope: "all_trips" },
    ] as unknown as LiveSnapshot["changes"] })) : undefined);
    renderPage();
    const timeline = await screen.findByRole("table", { name: "Trip changes" });
    expect(within(timeline).getByText("Web chat turned off for every trip")).toBeInTheDocument();
  });

  it("on a resync it reads the snapshot again and reopens the stream from the new cursor", async () => {
    let cursor = 41;
    stub((url) => url === "/v1/owner/live/snapshot" ? json(snapshot({ cursor })) : undefined);
    renderPage();
    await screen.findByRole("table", { name: "Active trips" });
    await waitFor(() => expect(FakeEventSource.instances.length).toBe(1));
    cursor = 900;
    const first = FakeEventSource.last;
    act(() => first.emit("resync", { cursor: 900 }));
    await waitFor(() => expect(FakeEventSource.instances.length).toBe(2));
    expect(first.closedByPage).toBe(true);
    expect(FakeEventSource.last.url).toBe("/v1/owner/live?after=900");
  });

  it("shows the stream as reconnecting when the connection drops, and not connected when the server closes it", async () => {
    stub((url) => url === "/v1/owner/live/snapshot" ? json(snapshot()) : undefined);
    renderPage();
    await screen.findByRole("table", { name: "Active trips" });
    await waitFor(() => expect(FakeEventSource.instances.length).toBe(1));
    act(() => { FakeEventSource.last.open(); });
    act(() => { FakeEventSource.last.readyState = 0; FakeEventSource.last.onerror?.(); });
    expect(await screen.findByRole("status", { name: "Stream status" })).toHaveTextContent("Reconnecting");
    act(() => FakeEventSource.last.emit("closed", { reason: "busy" }));
    expect(await screen.findByRole("status", { name: "Stream status" })).toHaveTextContent("Not connected");
  });

  it("a stream closed because the owner's session ended asks who is signed in again, which sends the page to sign-in", async () => {
    let signedIn = true;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/v1/owner/session") return signedIn ? json(SESSION) : json({ error: "AUTHENTICATION_REQUIRED" }, 401);
      if (url === "/v1/owner/live/snapshot") return json(snapshot());
      return json({}, 404);
    }));
    renderPage();
    await screen.findByRole("table", { name: "Active trips" });
    await waitFor(() => expect(FakeEventSource.instances.length).toBe(1));
    signedIn = false;
    act(() => FakeEventSource.last.emit("closed", { reason: "auth" }));
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeInTheDocument();
  });

  it("with the switch off on the server (the API answers 404) it says so, and opens no stream", async () => {
    stub((url) => url === "/v1/owner/live/snapshot" ? json({ message: "Route GET:/v1/owner/live/snapshot not found" }, 404) : undefined);
    renderPage();
    expect(await screen.findByRole("alert")).toHaveTextContent(/live view is off on this server/i);
    expect(FakeEventSource.instances.length).toBe(0);
  });

  it("is in the owner navigation", async () => {
    stub((url) => url === "/v1/owner/live/snapshot" ? json(snapshot()) : undefined);
    renderPage();
    const nav = await screen.findByRole("navigation", { name: "Owner" });
    expect(within(nav).getByRole("link", { name: "Live" })).toHaveAttribute("href", "/owner/live");
  });
});
