// The map card and the media bubble inside the real dock (docs/specs/sprint-10/879-chat-interactive-map.md: AC-29, AC-1/4 in place, the
// touch guard of the sheet). The whole App against a fetch stand-in that plays the chat's routes, with the `chat_interactive_map` switch
// off, on, and absent.
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config, dayItems, renderTrip, stubTripFetch, todayContext, useJsdomBasics } from "./test/video-fixtures";

vi.mock("./event-stream", () => ({ startEventStream: () => () => {} }));
const engine = vi.hoisted(() => ({ load: vi.fn(() => new Promise(() => {})) }));
vi.mock("./map-engine", async (importOriginal) => ({ ...(await importOriginal<typeof import("./map-engine")>()), loadMapLibre: engine.load }));

const MAP_PNG = "ab".repeat(16);
const PHOTO = (n: number) => n.toString(16).padStart(32, "0");
const T0 = Date.parse("2026-12-03T09:00:00Z");
const PLACES = [
  { n: 1, name: "Maison Pfister", address: "36 Rue des Marchands", lat: 48.0794, lng: 7.3558 },
  { n: 2, name: "Café de la Poste", lat: 48.0801, lng: 7.359 },
];
const mapRow = (extra: Record<string, unknown> = {}) => ({
  seq: 1, change_seq: 1, author_kind: "companion", author: null, text: "Order is the way I would walk it.", blocks: null, addressed: 1, relay_state: "local",
  created_at: new Date(T0 + 60_000).toISOString(),
  attachments: [{ id: MAP_PNG, filename: "map.png", mime: "image/png", size: 5000, read: false }],
  map: { places: PLACES },
  ...extra,
});
const photoRow = (count: number) => ({
  seq: 2, change_seq: 2, author_kind: "member", author: "bat", text: "From the market", blocks: null, addressed: 0, relay_state: "local",
  created_at: new Date(T0 + 120_000).toISOString(),
  attachments: Array.from({ length: count }, (_, i) => ({ id: PHOTO(i + 1), filename: `p${i + 1}.jpg`, mime: "image/jpeg", size: 1000, read: false, width: 400, height: 300 })),
});

function chatServer(rows: unknown[], features: Record<string, boolean>) {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const all = stubTripFetch(() => ({ config: config(features), today: todayContext(dayItems()), items: dayItems() }));
  const base = all.getMockImplementation()!;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://trip.test");
    if (url.pathname === "/api/events") return new Response(null, { status: 404 });
    if (!url.pathname.startsWith("/api/chat/")) return base(input);
    if (url.pathname === "/api/chat/messages") return json({ messages: rows, has_more: false, cursor: 9, unread: 0 });
    if (url.pathname === "/api/chat/changes") return json({ changes: [], has_more: false, cursor: 9, unread: 0 });
    if (url.pathname === "/api/chat/read") return json({ ok: true, unread: 0 });
    if (url.pathname.startsWith("/api/chat/attachments/")) return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status: 200, headers: { "content-type": "image/png" } });
    return json({ error: "not stubbed" }, 404);
  }));
}

async function openDock() {
  fireEvent.click(await screen.findByRole("button", { name: /^Trip chat/ }));
  return screen.getByRole("dialog");
}

beforeEach(() => {
  useJsdomBasics();
  engine.load.mockClear();
  URL.createObjectURL = vi.fn(() => "blob:picture");
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); window.location.hash = ""; });

describe("AC-29: the switch", () => {
  it.each([
    ["off", { web_chat: true, chat_interactive_map: false }],
    ["absent", { web_chat: true }],
  ])("%s: the companion's map is its picture exactly as before (a thumbnail, no card, no media bubble) and the map engine is never loaded", async (_label, features) => {
    chatServer([mapRow()], features);
    renderTrip();
    const dock = await openDock();
    const message = dock.querySelector<HTMLElement>("#chat-msg-1")!;
    expect(await within(message).findByRole("img", { name: "map.png" })).toHaveAttribute("src", "blob:picture");
    expect(message.querySelector(".chat-file-thumb")).not.toBeNull();
    expect(message.querySelector(".chat-map")).toBeNull();
    expect(message.classList.contains("is-media")).toBe(false);
    expect(message.querySelector(".chat-bubble")!.classList.contains("is-media")).toBe(false);
    expect(message).toHaveTextContent("Order is the way I would walk it.");
    expect(engine.load).not.toHaveBeenCalled();
  });

  it("anything but the literal true is off", async () => {
    chatServer([mapRow()], { web_chat: true, chat_interactive_map: "yes" as unknown as boolean });
    renderTrip();
    const dock = await openDock();
    expect(await within(dock).findByRole("img", { name: "map.png" })).toBeInTheDocument();
    expect(dock.querySelector(".chat-map")).toBeNull();
  });

  it("on: the same message is the card, in a media bubble, with its words under it; a map row that does not parse stays a picture", async () => {
    chatServer([mapRow(), mapRow({ seq: 3, change_seq: 3, text: "", map: { places: [{ name: "No position" }] } })], { web_chat: true, chat_interactive_map: true });
    renderTrip();
    const dock = await openDock();
    const message = dock.querySelector<HTMLElement>("#chat-msg-1")!;
    await waitFor(() => expect(message.querySelector(".chat-map")).not.toBeNull());
    expect(within(message).getByRole("group", { name: "Map, 2 places" })).toBeInTheDocument();
    expect(message.querySelector(".chat-bubble")).toHaveClass("is-media");
    const bubble = message.querySelector(".chat-bubble")!;
    const kids = [...bubble.children].map((child) => child.className);
    expect(kids.findIndex((name) => name.includes("chat-map"))).toBeLessThan(kids.findIndex((name) => name.includes("chat-text")));
    expect(message.querySelector(".chat-file-thumb")).toBeNull();
    const broken = dock.querySelector<HTMLElement>("#chat-msg-3")!;
    expect(broken.querySelector(".chat-map")).toBeNull();
    expect(await within(broken).findByRole("img", { name: "map.png" })).toBeInTheDocument();
  });

  it("a member's map payload is ignored: only a companion's row can carry a card", async () => {
    chatServer([mapRow({ author_kind: "member", author: "bat" })], { web_chat: true, chat_interactive_map: true });
    renderTrip();
    const dock = await openDock();
    await within(dock).findByRole("img", { name: "map.png" });
    expect(dock.querySelector(".chat-map")).toBeNull();
  });
});

describe("media bubbles in the dock (not behind the switch)", () => {
  it.each([1, 2, 3, 4, 6])("a member's %i photos are one media bubble with the caption under them", async (count) => {
    chatServer([photoRow(count)], { web_chat: true });
    renderTrip();
    const dock = await openDock();
    const message = dock.querySelector<HTMLElement>("#chat-msg-2")!;
    expect(message).toHaveClass("is-media");
    const bubble = message.querySelector(".chat-bubble")!;
    expect(bubble).toHaveClass("is-media");
    const grid = bubble.querySelector(".chat-media-grid")!;
    expect(grid).toHaveClass(`is-${Math.min(count, 4)}`);
    expect(grid.compareDocumentPosition(bubble.querySelector(".chat-text")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(bubble).toHaveTextContent("From the market");
    if (count > 4) expect(bubble.querySelector(".chat-media-more")).toHaveTextContent(`+${count - 4}`);
  });

  it("Escape closes the photo viewer and not the chat behind it; the viewer opens at the tapped photo", async () => {
    chatServer([photoRow(3)], { web_chat: true });
    renderTrip();
    const dock = await openDock();
    fireEvent.click(await within(dock).findByRole("button", { name: "Open p2.jpg" }));
    const viewer = screen.getByRole("dialog", { name: "Photos" });
    expect(viewer).toHaveAttribute("data-index", "1");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Photos" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "Trip chat" })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Trip chat" })).toBeNull();
  });

  it("a message of words only keeps the text bubble", async () => {
    chatServer([{ ...photoRow(1), attachments: [], seq: 2 }], { web_chat: true });
    renderTrip();
    const dock = await openDock();
    expect(dock.querySelector("#chat-msg-2")).not.toHaveClass("is-media");
    expect(dock.querySelector("#chat-msg-2 .chat-bubble")).not.toHaveClass("is-media");
  });
});

describe("the sheet's touch guard does not eat the photo viewer's swipe", () => {
  it("a sideways move on the viewer's track (drawn on the body, outside the sheet) is its own while there is more to swipe to", async () => {
    chatServer([photoRow(3)], { web_chat: true });
    renderTrip();
    const dock = await openDock();
    fireEvent.click(await within(dock).findByRole("button", { name: "Open p1.jpg" }));
    const track = document.querySelector<HTMLElement>(".chat-viewer-track")!;
    track.style.overflowX = "auto";
    Object.defineProperty(track, "scrollWidth", { configurable: true, value: 900 });
    Object.defineProperty(track, "clientWidth", { configurable: true, value: 300 });
    const move = (type: "touchstart" | "touchmove", x: number, y: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, "touches", { value: [{ clientX: x, clientY: y }] });
      track.dispatchEvent(event);
      return event;
    };
    move("touchstart", 200, 100);
    expect(move("touchmove", 120, 103).defaultPrevented).toBe(false);
    track.scrollLeft = 600;
    move("touchstart", 200, 100);
    expect(move("touchmove", 120, 103).defaultPrevented, "at the last photo: held, as before").toBe(true);
  });
});

describe("the sheet's touch guard does not eat the strip's swipe", () => {
  function touch(type: "touchstart" | "touchmove", target: EventTarget, x: number, y: number) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "touches", { value: [{ clientX: x, clientY: y }] });
    target.dispatchEvent(event);
    return event;
  }

  it("a sideways move on a strip that can still scroll that way is left to the strip; at its end, and any vertical move, are still held", async () => {
    chatServer([mapRow()], { web_chat: true, chat_interactive_map: true });
    renderTrip();
    const dock = await openDock();
    const strip = await waitFor(() => { const found = dock.querySelector<HTMLElement>(".chat-map-strip"); expect(found).not.toBeNull(); return found!; });
    // styles.css is not loaded in jsdom: give the strip what the stylesheet gives it.
    strip.style.overflowX = "auto";
    Object.defineProperty(strip, "scrollWidth", { configurable: true, value: 900 });
    Object.defineProperty(strip, "clientWidth", { configurable: true, value: 300 });

    touch("touchstart", strip, 200, 100);
    expect(touch("touchmove", strip, 120, 103).defaultPrevented, "swiping left, more places to come").toBe(false);

    strip.scrollLeft = 600; // the last place
    touch("touchstart", strip, 200, 100);
    expect(touch("touchmove", strip, 120, 103).defaultPrevented, "swiping left, nothing further: the page behind stays put").toBe(true);
    expect(touch("touchmove", strip, 280, 103).defaultPrevented, "swiping right is back toward the first place").toBe(false);

    strip.scrollLeft = 0;
    touch("touchstart", strip, 200, 100);
    expect(touch("touchmove", strip, 203, 20).defaultPrevented, "a vertical move on the strip is the chat's, held as before").toBe(true);
  });
});
