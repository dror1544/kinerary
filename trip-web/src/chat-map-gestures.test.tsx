// One finger belongs to the chat, two to the map (docs/specs/sprint-10/879-chat-interactive-map.md, section 3; AC-13 to AC-19).
// jsdom has no touch, no scrolling and no WebGL, so this asserts what can be asserted: the options the map is built with (MapLibre's
// cooperative gestures, rotation, tilt and double-click zoom off), the touch-action rules, the hint's show-once behaviour, and that the
// card never cancels a one-finger move or a wheel. Whether the chat really scrolls under a finger, and the fling, are the manual
// real-device checks in the handover (AC-13, AC-14, AC-19).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readChatMap } from "./api";
import type { ChatData } from "./chat-actions";
import type { ChatAttachment } from "./chat-api";
import { ChatMapCard, resetMapHints } from "./chat-map";

const mocks = vi.hoisted(() => ({ maps: [] as any[], markers: [] as any[] }));
vi.mock("maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url", () => ({ default: "/assets/test-worker.js" }));
vi.mock("maplibre-gl", () => ({
  setWorkerUrl: vi.fn(),
  Map: class {
    handlers: Record<string, Function[]> = {};
    options: any;
    touchZoomRotate = { disableRotation: vi.fn() };
    remove = vi.fn(); resize = vi.fn(); jumpTo = vi.fn(); easeTo = vi.fn(); fitBounds = vi.fn(); zoomIn = vi.fn(); zoomOut = vi.fn();
    addSource = vi.fn(); addLayer = vi.fn();
    getZoom = () => 12;
    getCenter = () => ({ lng: 7.35, lat: 48.07 });
    getBounds = () => ({ contains: () => true });
    on = (event: string, callback: Function) => { (this.handlers[event] ??= []).push(callback); };
    fire = (event: string) => { (this.handlers[event] ?? []).forEach((callback) => callback()); };
    constructor(options: any) { this.options = options; mocks.maps.push(this); }
  },
  Marker: class {
    element: HTMLElement;
    remove = vi.fn();
    constructor(options: { element: HTMLElement }) { this.element = options.element; mocks.markers.push(this); }
    setLngLat() { return this; }
    addTo() { return this; }
  },
}));
vi.mock("./chat-api", async (importOriginal) => ({ ...(await importOriginal<typeof import("./chat-api")>()), fetchChatAttachment: vi.fn(async () => new Blob(["x"])) }));

const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");
const rule = (selector: string) => {
  const start = css.indexOf(`${selector} {`);
  expect(start, `styles.css has a rule for ${selector}`).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf("}", start));
};

const observers: Array<(entries: Array<{ isIntersecting: boolean }>) => void> = [];
class FakeObserver {
  constructor(callback: never) { observers.push(callback); }
  observe() {}
  disconnect() {}
}
const poster = (n: number): ChatAttachment => ({ id: n.toString(16).padStart(32, "0"), filename: "map.png", mime: "image/png", size: 10, read: false });
const map = readChatMap({ places: [{ n: 1, name: "A", lat: 48.0794, lng: 7.3558 }, { n: 2, name: "B", lat: 48.0801, lng: 7.359 }] })!;
const data: ChatData = { items: [], days: [], bookings: [], navApp: "google", lang: "en" };

async function liveCard(n = 1) {
  const view = render(<QueryClientProvider client={new QueryClient()}><ChatMapCard map={map} poster={poster(n)} data={data} /></QueryClientProvider>);
  await act(async () => { observers.forEach((callback) => callback([{ isIntersecting: true }])); });
  await waitFor(() => expect(mocks.maps).toHaveLength(1));
  const live = mocks.maps[0];
  act(() => live.fire("load"));
  return { ...view, live, surface: view.container.querySelector<HTMLElement>(".chat-map-view")!, hint: view.container.querySelector<HTMLElement>(".chat-map-hint")! };
}
const finger = (x: number, y: number) => ({ clientX: x, clientY: y });

beforeEach(() => {
  mocks.maps.length = 0; mocks.markers.length = 0; observers.length = 0;
  resetMapHints();
  vi.stubGlobal("IntersectionObserver", FakeObserver);
  URL.createObjectURL = vi.fn(() => "blob:poster");
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe("AC-13, AC-14, AC-17: the map is built so that one finger scrolls the chat", () => {
  it("uses MapLibre's cooperative gestures, with rotation, tilt and double-click zoom off", async () => {
    const { live } = await liveCard();
    expect(live.options).toMatchObject({ cooperativeGestures: true, dragRotate: false, touchPitch: false, pitchWithRotate: false, doubleClickZoom: false });
    expect(live.touchZoomRotate.disableRotation).toHaveBeenCalledOnce(); // two fingers pan and pinch; they do not turn the map
  });

  it("the map keeps the browser's one-finger vertical scroll (touch-action pan-y), and the strip pans both ways itself", () => {
    expect(rule(".video-layout .chat-map-canvas")).toMatch(/touch-action:\s*pan-y/);
    const deep = rule(".video-layout .chat-map-canvas,\n.video-layout .chat-map-canvas .maplibregl-canvas-container,\n.video-layout .chat-map-canvas .maplibregl-canvas");
    expect(deep).toMatch(/touch-action:\s*pan-y !important/);
    expect(rule(".video-layout .chat-map-strip")).toMatch(/touch-action:\s*pan-x pan-y/);
    expect(rule(".video-layout .chat-map-strip")).toMatch(/scroll-snap-type:\s*x mandatory/);
  });

  it("MapLibre's own gesture screen is replaced by the card's hint", () => {
    expect(rule(".video-layout .chat-map .maplibregl-cooperative-gesture-screen")).toMatch(/display:\s*none !important/);
  });

  it("the card never cancels a one-finger move or a fling: the chat keeps scrolling through it", async () => {
    const { surface } = await liveCard();
    expect(fireEvent.touchStart(surface, { touches: [finger(100, 100)] })).toBe(true);
    expect(fireEvent.touchMove(surface, { touches: [finger(100, 40)] })).toBe(true);
    expect(fireEvent.touchEnd(surface, { touches: [] })).toBe(true);
  });
});

describe("AC-15: the hint", () => {
  it("shows 'Use two fingers to move the map' on a one-finger drag, fades after 1.2 seconds, and never comes back for this map", async () => {
    const { surface, hint } = await liveCard();
    vi.useFakeTimers();
    expect(hint).not.toHaveClass("is-on");
    fireEvent.touchStart(surface, { touches: [finger(100, 100)] });
    fireEvent.touchMove(surface, { touches: [finger(100, 130)] });
    expect(hint).toHaveClass("is-on");
    expect(hint).toHaveTextContent("Use two fingers to move the map");
    expect(hint).toHaveAttribute("aria-hidden", "true"); // not announced
    act(() => { vi.advanceTimersByTime(1199); });
    expect(hint).toHaveClass("is-on");
    act(() => { vi.advanceTimersByTime(2); });
    expect(hint).not.toHaveClass("is-on");
    fireEvent.touchStart(surface, { touches: [finger(100, 100)] });
    fireEvent.touchMove(surface, { touches: [finger(100, 200)] });
    expect(hint).not.toHaveClass("is-on");
  });

  it("a tap, a tiny movement and a two-finger move are not a one-finger drag: no hint", async () => {
    const { surface, hint } = await liveCard();
    fireEvent.touchStart(surface, { touches: [finger(100, 100)] });
    fireEvent.touchMove(surface, { touches: [finger(103, 102)] });
    expect(hint).not.toHaveClass("is-on");
    fireEvent.touchStart(surface, { touches: [finger(100, 100), finger(160, 100)] });
    fireEvent.touchMove(surface, { touches: [finger(100, 150), finger(160, 150)] });
    expect(hint).not.toHaveClass("is-on");
  });

  it("it is once per map: another map has its own", async () => {
    const first = await liveCard(1);
    fireEvent.touchStart(first.surface, { touches: [finger(0, 0)] });
    fireEvent.touchMove(first.surface, { touches: [finger(0, 50)] });
    expect(first.hint).toHaveClass("is-on");
    first.unmount();
    mocks.maps.length = 0; observers.length = 0;
    const same = await liveCard(1);
    fireEvent.touchStart(same.surface, { touches: [finger(0, 0)] });
    fireEvent.touchMove(same.surface, { touches: [finger(0, 50)] });
    expect(same.hint).not.toHaveClass("is-on"); // the same picture's map, the same session
    same.unmount();
    mocks.maps.length = 0; observers.length = 0;
    const other = await liveCard(2);
    fireEvent.touchStart(other.surface, { touches: [finger(0, 0)] });
    fireEvent.touchMove(other.surface, { touches: [finger(0, 50)] });
    expect(other.hint).toHaveClass("is-on");
  });

  it("there is no hint on the poster: only a live map has a gesture to explain", async () => {
    const view = render(<QueryClientProvider client={new QueryClient()}><ChatMapCard map={map} poster={poster(1)} data={data} /></QueryClientProvider>);
    const surface = view.container.querySelector<HTMLElement>(".chat-map-view")!;
    fireEvent.touchStart(surface, { touches: [finger(0, 0)] });
    fireEvent.touchMove(surface, { touches: [finger(0, 90)] });
    expect(view.container.querySelector(".chat-map-hint")).not.toHaveClass("is-on");
  });
});

describe("AC-16: the wheel", () => {
  it("a plain wheel is left alone (it scrolls the chat) and says how to zoom; with Ctrl or Command it is the map's, and no hint", async () => {
    const { surface, hint } = await liveCard();
    expect(fireEvent.wheel(surface, { deltaY: 120 })).toBe(true); // not cancelled: the chat scrolls
    expect(hint).toHaveClass("is-on");
    expect(hint).toHaveTextContent("Hold Ctrl or ⌘ and scroll to zoom the map");
    cleanup();
    mocks.maps.length = 0; observers.length = 0; resetMapHints();
    const again = await liveCard();
    fireEvent.wheel(again.surface, { deltaY: -120, ctrlKey: true });
    fireEvent.wheel(again.surface, { deltaY: -120, metaKey: true });
    expect(again.hint).not.toHaveClass("is-on");
  });
});

describe("AC-18: the zoom buttons", () => {
  it("+ and − zoom by one level each, on every kind of device (they do not depend on a pointer)", async () => {
    for (const coarse of [true, false]) {
      vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("coarse") ? coarse : query.includes("fine") ? !coarse : false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
      mocks.maps.length = 0; observers.length = 0;
      const { live, unmount } = await liveCard();
      fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
      fireEvent.click(screen.getByRole("button", { name: "Zoom out" }));
      expect(live.zoomIn).toHaveBeenCalledOnce();
      expect(live.zoomOut).toHaveBeenCalledOnce();
      unmount();
    }
  });
});
