// The map card (docs/specs/sprint-10/879-chat-interactive-map.md: AC-5 to AC-12, AC-20 to AC-22, AC-25, AC-26).
// MapLibre is mocked as in interactive-map.test.tsx, with the calls the card adds; IntersectionObserver is a stub the test drives.
// AC-24 (the full-screen viewer) is not built in this slice: there is nothing to test.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readChatMap, type ChatMapData } from "./api";
import type { ChatData } from "./chat-actions";
import type { ChatAttachment } from "./chat-api";
import { ChatMapCard, MAP_LOAD_MS, liveMapCount, resetMapHints } from "./chat-map";
import { item } from "./test/video-fixtures";

const mocks = vi.hoisted(() => ({ maps: [] as any[], markers: [] as any[], worker: vi.fn(), throwOnCreate: false, inView: true }));
vi.mock("maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url", () => ({ default: "/assets/test-worker.js" }));
vi.mock("maplibre-gl", () => ({
  setWorkerUrl: mocks.worker,
  NavigationControl: class {},
  Map: class {
    handlers: Record<string, Function[]> = {};
    options: any;
    removed = false;
    zoom = 12;
    center = { lng: 7.358, lat: 48.079 };
    touchZoomRotate = { disableRotation: vi.fn() };
    remove = vi.fn(() => { this.removed = true; });
    resize = vi.fn(); jumpTo = vi.fn(); flyTo = vi.fn(); easeTo = vi.fn(); fitBounds = vi.fn();
    zoomIn = vi.fn(); zoomOut = vi.fn(); addSource = vi.fn(); addLayer = vi.fn();
    getZoom = () => this.zoom;
    getCenter = () => this.center;
    getBounds = () => ({ contains: () => mocks.inView });
    on = (event: string, callback: Function) => { (this.handlers[event] ??= []).push(callback); };
    fire = (event: string, payload?: unknown) => { (this.handlers[event] ?? []).forEach((callback) => callback(payload)); };
    constructor(options: any) {
      if (mocks.throwOnCreate) throw new Error("WebGL is not available");
      this.options = options;
      mocks.maps.push(this);
    }
  },
  Marker: class {
    element: HTMLElement;
    remove = vi.fn();
    constructor(options: { element: HTMLElement }) { this.element = options.element; mocks.markers.push(this); }
    setLngLat() { return this; }
    addTo() { return this; }
  },
}));
const comments = vi.hoisted(() => ({ get: vi.fn(async () => [] as Array<{ id: number; username: string; body: string }>) }));
vi.mock("./parity-api", async (importOriginal) => ({ ...(await importOriginal<typeof import("./parity-api")>()), getVenueComments: comments.get }));
const fetchMock = vi.hoisted(() => vi.fn(async () => new Blob(["x"], { type: "image/png" })));
vi.mock("./chat-api", async (importOriginal) => ({ ...(await importOriginal<typeof import("./chat-api")>()), fetchChatAttachment: fetchMock }));

// An IntersectionObserver the test drives: `near(true)` is "within a screen of the viewport".
const observers: Array<{ callback: (entries: Array<{ isIntersecting: boolean }>) => void; target?: Element; options?: IntersectionObserverInit }> = [];
class FakeObserver {
  entry: (typeof observers)[number];
  constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    this.entry = { callback: callback as never, options };
    observers.push(this.entry);
  }
  observe(target: Element) { this.entry.target = target; }
  disconnect() { observers.splice(observers.indexOf(this.entry), 1); }
  unobserve() {}
}
// The card watches itself twice: a band a screen wider than the viewport on each side (a map is built inside it) and the viewport itself (who may lose theirs).
const drive = (value: boolean, target: Element | undefined, which: "band" | "sight" | "both") => act(() => {
  observers
    .filter((observer) => !target || observer.target === target)
    .filter((observer) => which === "both" || (which === "band") === (observer.options?.rootMargin !== "0px"))
    .forEach((observer) => observer.callback([{ isIntersecting: value }]));
});
const near = (value: boolean, target?: Element) => drive(value, target, "both");
const band = (value: boolean, target?: Element) => drive(value, target, "band");
const sight = (value: boolean, target?: Element) => drive(value, target, "sight");

const poster = (n = 1): ChatAttachment => ({ id: n.toString(16).padStart(32, "0"), filename: "map.png", mime: "image/png", size: 5000, read: false });
const places = readChatMap({
  places: [
    { n: 1, name: "Maison Pfister", address: "36 Rue des Marchands", lat: 48.0794, lng: 7.3558 },
    { n: 2, name: "Café de la Poste", kind: "Café", address: "Rue Berthe 4", lat: 48.0801, lng: 7.359 },
    { n: 3, name: "Petite Venise", lat: 48.077, lng: 7.36 },
  ],
})!;

function dataFor(extra: Partial<ChatData> = {}): ChatData {
  return { items: [], days: [], bookings: [], config: undefined, navApp: "google", lang: "en", ...extra };
}

function renderCard(props: { map?: ChatMapData; data?: ChatData; ratings?: Record<string, Record<string, number>>; onOpen?: (link: unknown) => void; poster?: ChatAttachment } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ChatMapCard map={props.map ?? places} poster={props.poster ?? poster()} data={props.data ?? dataFor()} ratings={props.ratings} onOpen={props.onOpen as never} />
    </QueryClientProvider>,
  );
}

/** Near the screen, the map built, its style loaded. */
async function goLive(count = 1) {
  await near(true);
  await waitFor(() => expect(mocks.maps).toHaveLength(count));
  const live = mocks.maps[count - 1];
  act(() => live.fire("load"));
  return live;
}

const realSetTimeout = globalThis.setTimeout;
/** The timeouts the card sets, by delay, so a test can run the 8-second one without waiting for it (promises and the library's own loading stay real). */
function captureTimers() {
  const set: Array<{ callback: () => void; ms: number }> = [];
  const real = realSetTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, ms?: number, ...rest: unknown[]) => {
    if (typeof ms === "number" && ms >= 1000) set.push({ callback, ms });
    return real(callback, ms, ...rest);
  }) as never);
  return { fire: (ms: number) => set.filter((timer) => timer.ms === ms).forEach((timer) => timer.callback()) };
}
const strip = (container: HTMLElement) => container.querySelector<HTMLElement>(".chat-map-strip")!;
const activePlace = (container: HTMLElement) => container.querySelector<HTMLElement>(".chat-map-place.is-active")!;
const pinOf = (index: number) => (mocks.markers[index].element as HTMLElement).querySelector("button") as HTMLButtonElement;
function sizeStrip(el: HTMLElement, width = 300) {
  Object.defineProperty(el, "clientWidth", { configurable: true, value: width });
  el.scrollTo = vi.fn() as never;
}
function swipeTo(el: HTMLElement, index: number, width = 300) {
  el.scrollLeft = index * width;
  fireEvent.scroll(el);
  act(() => { vi.advanceTimersByTime(120); });
}

beforeEach(() => {
  mocks.maps.length = 0; mocks.markers.length = 0; mocks.throwOnCreate = false; mocks.inView = true;
  observers.length = 0;
  resetMapHints();
  vi.stubGlobal("IntersectionObserver", FakeObserver);
  fetchMock.mockClear();
  URL.createObjectURL = vi.fn(() => "blob:poster");
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => {
  cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.clearAllMocks();
});

describe("AC-5: the card opens on place 1 with every pin in view", () => {
  it("shows the first place's name, kind and address, pin 1 selected, and the map fitted to all three places", async () => {
    const { container } = renderCard();
    expect(screen.getByRole("group", { name: "Map, 3 places" })).toBeInTheDocument();
    const live = await goLive();
    expect(live.options.bounds).toEqual([[7.3558, 48.077], [7.36, 48.0801]]);
    expect(mocks.markers).toHaveLength(3);
    expect(pinOf(0)).toHaveClass("is-selected");
    expect(pinOf(1)).not.toHaveClass("is-selected");
    const first = activePlace(container);
    expect(within(first).getByRole("heading")).toHaveTextContent("Maison Pfister");
    expect(first).toHaveTextContent("36 Rue des Marchands");
  });

  it("a place the payload gave no kind or address for shows no empty row", async () => {
    const { container } = renderCard();
    await goLive();
    fireEvent.click(screen.getByRole("button", { name: "Next place" }));
    fireEvent.click(screen.getByRole("button", { name: "Next place" }));
    const third = activePlace(container);
    expect(third).toHaveTextContent("Petite Venise");
    expect(third.querySelector(".chat-map-sub")).toBeNull();
    expect(third.querySelector(".chat-map-meta")).toBeNull();
  });
});

describe("AC-6: swiping the strip", () => {
  it("moves the map to place 2 when the swipe settles, enlarges pin 2, returns pin 1, and the dots read 2/3", async () => {
    const { container } = renderCard();
    const live = await goLive();
    vi.useFakeTimers();
    sizeStrip(strip(container));
    fireEvent.scroll(strip(container)); // mid-swipe: nothing yet
    expect(live.easeTo).not.toHaveBeenCalled();
    swipeTo(strip(container), 1);
    expect(live.easeTo).toHaveBeenCalledWith(expect.objectContaining({ center: [7.359, 48.0801] }));
    expect(pinOf(1)).toHaveClass("is-selected");
    expect(pinOf(0)).not.toHaveClass("is-selected");
    expect(container.querySelector(".chat-map-dots")).toHaveAttribute("data-position", "2/3");
    expect(within(activePlace(container)).getByRole("heading")).toHaveTextContent("Café de la Poste");
  });
});

describe("AC-7: tapping a pin", () => {
  it("scrolls the strip to that place and shows its content", async () => {
    const { container } = renderCard();
    await goLive();
    sizeStrip(strip(container));
    fireEvent.click(pinOf(2));
    expect(strip(container).scrollTo).toHaveBeenCalledWith(expect.objectContaining({ left: 600 }));
    expect(within(activePlace(container)).getByRole("heading")).toHaveTextContent("Petite Venise");
    expect(pinOf(2)).toHaveClass("is-selected");
  });
});

describe("AC-8: previous and next", () => {
  it("move one place along the route, and are disabled at the ends instead of wrapping", async () => {
    const { container } = renderCard();
    await goLive();
    sizeStrip(strip(container));
    const previous = screen.getByRole("button", { name: "Previous place" });
    const next = screen.getByRole("button", { name: "Next place" });
    expect(previous).toBeDisabled();
    fireEvent.click(next);
    fireEvent.click(next);
    expect(within(activePlace(container)).getByRole("heading")).toHaveTextContent("Petite Venise");
    expect(next).toBeDisabled();
    fireEvent.click(previous);
    expect(within(activePlace(container)).getByRole("heading")).toHaveTextContent("Café de la Poste");
  });

  it("the arrow keys do the same with the strip focused", async () => {
    const { container } = renderCard();
    await goLive();
    sizeStrip(strip(container));
    fireEvent.keyDown(strip(container), { key: "ArrowRight" });
    expect(within(activePlace(container)).getByRole("heading")).toHaveTextContent("Café de la Poste");
    fireEvent.keyDown(strip(container), { key: "ArrowLeft" });
    fireEvent.keyDown(strip(container), { key: "ArrowLeft" });
    expect(within(activePlace(container)).getByRole("heading")).toHaveTextContent("Maison Pfister");
  });
});

describe("AC-9: the reader's own zoom", () => {
  it("pans to a place that is in view without touching the zoom, fits both when it is out of view, and fit-all restores the overview", async () => {
    const { container } = renderCard();
    const live = await goLive();
    live.zoom = 17; // street level
    sizeStrip(strip(container));
    mocks.inView = true;
    fireEvent.click(screen.getByRole("button", { name: "Next place" }));
    expect(live.easeTo).toHaveBeenCalledTimes(1);
    expect(live.easeTo.mock.calls[0][0]).not.toHaveProperty("zoom");
    expect(live.fitBounds).not.toHaveBeenCalled();
    mocks.inView = false;
    fireEvent.click(screen.getByRole("button", { name: "Next place" }));
    expect(live.fitBounds).toHaveBeenCalledWith([[7.359, 48.077], [7.36, 48.0801]], expect.objectContaining({ maxZoom: 17 }));
    fireEvent.click(screen.getByRole("button", { name: "Fit all places" }));
    expect(live.fitBounds).toHaveBeenLastCalledWith([[7.3558, 48.077], [7.36, 48.0801]], expect.objectContaining({ maxZoom: 15 }));
    expect(container).toBeTruthy();
  });
});

describe("AC-10: what the viewer's own plan adds", () => {
  const plan = item({ item_uid: "i-cafe", text_en: "Coffee at Café de la Poste", item_type: "meal", date: "2026-12-03", time: "10:30", location_url: "https://www.google.com/maps/@48.0801,7.3591,17z" });
  const data = dataFor({
    items: [plan],
    config: { phases: [{ id: "colmar", venues: [{ id: "v-cafe", name: "Café de la Poste", item_uid: "i-cafe" }] }] } as never,
  });

  it("a place that is in the plan has 'In the plan' and the family's rating; one that is not has neither and nothing blank", async () => {
    const opened: unknown[] = [];
    const { container } = renderCard({ data, ratings: { "v-cafe": { avi: 5, bat: 5, gal: 4 } }, onOpen: (link) => opened.push(link) });
    await goLive();
    const first = activePlace(container);
    expect(within(first).queryByRole("button", { name: "In the plan" })).toBeNull();
    expect(first.querySelector(".chat-map-rating")).toBeNull();
    expect(first.querySelector(".chat-map-meta")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Next place" }));
    const second = activePlace(container);
    expect(second.querySelector(".chat-map-rating")).toHaveTextContent("★ 4.7 · 3 of us");
    fireEvent.click(within(second).getByRole("button", { name: "In the plan" }));
    expect(opened).toEqual([{ kind: "item", uid: "i-cafe" }]);
  });

  it("expanding a place shows the plan's words and when; tapping the body again collapses it, and the card does not change size", async () => {
    const { container } = renderCard({ data, ratings: { "v-cafe": { avi: 4 } } });
    await goLive();
    fireEvent.click(screen.getByRole("button", { name: "Next place" }));
    expect(container.querySelector(".chat-map-more")).toBeNull();
    fireEvent.click(within(activePlace(container)).getByRole("heading"));
    const more = container.querySelector<HTMLElement>(".chat-map-more")!;
    expect(more).toHaveTextContent("Coffee at Café de la Poste");
    expect(more).toHaveTextContent("10:30");
    expect(more.closest(".chat-map-stripwrap")).not.toBeNull(); // inside the card, over the map: never over the chat
    fireEvent.click(more);
    expect(container.querySelector(".chat-map-more")).toBeNull();
  });

  it("a place with nothing to say beyond the payload cannot be expanded (no empty panel)", async () => {
    const { container } = renderCard();
    await goLive();
    fireEvent.click(within(activePlace(container)).getByRole("heading"));
    expect(container.querySelector(".chat-map-more")).toBeNull();
    expect(container.querySelector(".chat-map-expand")).toBeNull();
  });

  it("the Navigate link is built from the coordinates, in the trip's navigation app, and never from the payload's text", async () => {
    const { container, rerender } = renderCard();
    await goLive();
    const link = within(activePlace(container)).getByRole("link", { name: "Navigate" });
    expect(link).toHaveAttribute("href", "https://www.google.com/maps/dir/?api=1&destination=48.079400%2C7.355800");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <ChatMapCard map={places} poster={poster()} data={dataFor({ navApp: "waze" })} />
      </QueryClientProvider>,
    );
    expect(within(activePlace(container)).getByRole("link", { name: "Navigate" })).toHaveAttribute("href", "https://waze.com/ul?ll=48.079400%2C7.355800&navigate=yes");
  });
});

describe("AC-11: text from outside is only ever text", () => {
  const hostile = readChatMap({
    places: [
      { n: 1, name: "<img src=x onerror=alert(1)>", address: "A".repeat(1000), lat: 48.08, lng: 7.36 },
      { n: 2, name: "Second", kind: "<script>alert(2)</script>", lat: 48.081, lng: 7.361 },
    ],
  })!;

  it("a name with markup is drawn as the characters it is, an address of 1,000 characters is cut, and nothing executes", async () => {
    const alert = vi.fn();
    vi.stubGlobal("alert", alert);
    const { container } = renderCard({ map: hostile });
    await goLive();
    expect(container.querySelector("img[src='x']")).toBeNull();
    expect(container.querySelector("[onerror]")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    const first = activePlace(container);
    expect(within(first).getByRole("heading")).toHaveTextContent("<img src=x onerror=alert(1)>");
    expect([...first.querySelector(".chat-map-sub")!.textContent!].length).toBeLessThanOrEqual(160);
    expect(first.querySelector(".chat-map-sub")!.textContent).toMatch(/…$/);
    // The pin's accessible name and the live region carry the same text, as text.
    expect(pinOf(0).getAttribute("aria-label")).toBe("1, <img src=x onerror=alert(1)>");
    expect(pinOf(0).querySelector("*")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Next place" }));
    expect(container.querySelector(".chat-sr[role=status]")!.children).toHaveLength(0);
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector(".chat-map-sub")).toBeTruthy();
    expect(alert).not.toHaveBeenCalled();
  });

  it("the payload reader refuses what is not exactly a map: more than 8 places, a bad coordinate, a non-string name, no places", () => {
    const ok = { n: 1, name: "A", lat: 1, lng: 1 };
    expect(readChatMap({ places: Array.from({ length: 9 }, () => ok) })).toBeNull();
    expect(readChatMap({ places: [{ ...ok, lat: 91 }] })).toBeNull();
    expect(readChatMap({ places: [{ ...ok, lng: "7" }] })).toBeNull();
    expect(readChatMap({ places: [{ ...ok, name: 42 }] })).toBeNull();
    expect(readChatMap({ places: [] })).toBeNull();
    expect(readChatMap({ places: "x" })).toBeNull();
    expect(readChatMap(null)).toBeNull();
    expect(readChatMap({ places: [ok] })).toEqual({ places: [ok] });
    // A name of 1,000 characters is cut; control and bidi characters are not kept; a non-string address is left off, not a failure.
    const long = readChatMap({ places: [{ ...ok, name: "N".repeat(1000), address: 7, kind: "a‮b\u0000c" }] })!;
    expect([...long.places[0]!.name]).toHaveLength(90);
    expect(long.places[0]).not.toHaveProperty("address");
    expect(long.places[0]!.kind).toBe("a b c");
  });
});

describe("AC-12: Hebrew", () => {
  it("the strip runs right to left, next is on the left (arrow left), an English name keeps its own direction, and the words are Hebrew", async () => {
    const { container } = renderCard({ data: dataFor({ lang: "he" }) });
    await goLive();
    expect(screen.getByRole("group", { name: "מפה, 3 מקומות" })).toBeInTheDocument();
    expect(strip(container)).toHaveAttribute("dir", "rtl");
    // The arrows are placed by inline-start/end, which read the direction of their own parent: the wrapper has to be right to left too, or
    // "previous" sits on the left with a right-pointing arrow (found on a phone, 2026-12-12).
    expect(strip(container).parentElement).toHaveAttribute("dir", "rtl");
    const heading = within(activePlace(container)).getByRole("heading").querySelector("[dir=auto]")!;
    expect(heading).toHaveTextContent("Maison Pfister");
    const next = screen.getByRole("button", { name: "המקום הבא" });
    expect(next).toHaveClass("is-next");
    expect(next).toHaveTextContent("‹");
    sizeStrip(strip(container));
    fireEvent.keyDown(strip(container), { key: "ArrowLeft" });
    expect(within(activePlace(container)).getByRole("heading")).toHaveTextContent("Café de la Poste");
    fireEvent.keyDown(strip(container), { key: "ArrowRight" });
    expect(within(activePlace(container)).getByRole("heading")).toHaveTextContent("Maison Pfister");
    expect(within(activePlace(container)).getByRole("link", { name: "ניווט" })).toBeInTheDocument();
  });
});

describe("AC-20, AC-21: poster first, at most two live maps", () => {
  it("far from the screen there is no MapLibre instance, and the poster is there at the same size", async () => {
    const { container } = renderCard();
    expect(mocks.maps).toHaveLength(0);
    await waitFor(() => expect(container.querySelector(".chat-map-poster")).toHaveAttribute("src", "blob:poster"));
    expect(container.querySelector(".chat-map-view")).toBeInTheDocument();
    expect(observers[0]!.options).toMatchObject({ rootMargin: "100% 0px" }); // within one screen of the viewport
  });

  it("leaving the screen destroys the map and shows the poster; coming back restores the place and the zoom", async () => {
    const { container } = renderCard();
    const first = await goLive();
    sizeStrip(strip(container));
    fireEvent.click(screen.getByRole("button", { name: "Next place" }));
    first.zoom = 14;
    first.center = { lng: 7.4, lat: 48.1 };
    act(() => first.fire("moveend"));
    await near(false);
    expect(first.remove).toHaveBeenCalledOnce();
    expect(liveMapCount()).toBe(0);
    expect(container.querySelector(".chat-map-poster")).toBeInTheDocument();
    await near(true);
    await waitFor(() => expect(mocks.maps).toHaveLength(2));
    expect(mocks.maps[1].options).toMatchObject({ center: [7.4, 48.1], zoom: 14 });
    expect(mocks.maps[1].options).not.toHaveProperty("bounds");
    expect(within(activePlace(container)).getByRole("heading")).toHaveTextContent("Café de la Poste");
  });

  it("five cards near the screen at once hold two live maps at most, and a card that lost its map keeps its poster", async () => {
    const client = new QueryClient();
    const view = render(
      <QueryClientProvider client={client}>
        {[1, 2, 3, 4, 5].map((n) => <ChatMapCard key={n} map={places} poster={poster(n)} data={dataFor()} />)}
      </QueryClientProvider>,
    );
    // The chat is scrolled down through its five maps, one after another: each comes onto the screen as the one before it leaves it.
    const cards = view.container.querySelectorAll(".chat-map");
    for (let n = 1; n <= 5; n += 1) {
      await near(true, cards[n - 1]);
      await waitFor(() => expect(mocks.maps).toHaveLength(n));
      if (n > 1) await sight(false, cards[n - 2]);
      expect(mocks.maps.filter((live) => !live.removed).length).toBeLessThanOrEqual(2);
      expect(mocks.maps[n - 1].removed, "the map the reader is looking at is never the one given up").toBe(false);
    }
    await waitFor(() => expect(mocks.maps.filter((live) => !live.removed)).toHaveLength(2));
    expect(liveMapCount()).toBe(2);
    expect(view.container.querySelectorAll(".chat-map")).toHaveLength(5);
    expect(view.container.querySelectorAll(".chat-map-poster").length).toBe(5);
  });
});

describe("AC-21: the map being looked at is never the one given up", () => {
  const three = () => {
    const view = render(
      <QueryClientProvider client={new QueryClient()}>
        {[1, 2, 3].map((n) => <ChatMapCard key={n} map={places} poster={poster(n)} data={dataFor()} />)}
      </QueryClientProvider>,
    );
    return { view, cards: [...view.container.querySelectorAll(".chat-map")] };
  };

  it("three maps in a row: the third coming within a screen takes the map of the one below the fold, not the one on the screen; scrolling down gives each its map back", async () => {
    const { cards } = three();
    await near(true, cards[0]); // on the screen
    await waitFor(() => expect(mocks.maps).toHaveLength(1));
    await band(true, cards[1]); // below the fold, within a screen
    await waitFor(() => expect(mocks.maps).toHaveLength(2));
    await band(true, cards[2]);
    await waitFor(() => expect(mocks.maps).toHaveLength(3));
    expect(mocks.maps[0].removed, "the map on the screen stays").toBe(false);
    expect(mocks.maps[1].removed, "the one below the fold, nearest to the oldest not on the screen, goes").toBe(true);
    expect(liveMapCount()).toBe(2);
    // The reader scrolls one screen: the second card is now the one on the screen, the first one above it.
    await sight(false, cards[0]);
    await sight(true, cards[1]);
    await waitFor(() => expect(mocks.maps).toHaveLength(4));
    expect(mocks.maps[3].removed, "the card that came onto the screen has its map").toBe(false);
    expect(mocks.maps.filter((live) => !live.removed)).toHaveLength(2);
    expect(liveMapCount()).toBe(2);
  });

  it("an equal copy of the places (a poll hands the card a new object) does not tear the live map down", async () => {
    const copy = () => ({ places: places.places.map((place) => ({ ...place })) });
    const client = new QueryClient();
    const view = render(<QueryClientProvider client={client}><ChatMapCard map={copy()} poster={poster()} data={dataFor()} /></QueryClientProvider>);
    await near(true);
    await waitFor(() => expect(mocks.maps).toHaveLength(1));
    view.rerender(<QueryClientProvider client={client}><ChatMapCard map={copy()} poster={poster()} data={dataFor()} /></QueryClientProvider>);
    expect(mocks.maps).toHaveLength(1);
    expect(mocks.maps[0].remove).not.toHaveBeenCalled();
  });
});

describe("AC-22: when the live map is not available", () => {
  it("WebGL missing: the poster stays, the strip and the arrows still change the place, and 'Open in Maps' opens the whole route", async () => {
    mocks.throwOnCreate = true;
    const { container } = renderCard();
    await near(true);
    const link = await screen.findByRole("link", { name: "Open in Maps" });
    expect(link).toHaveAttribute("href", expect.stringContaining("https://www.google.com/maps/dir/?api=1&origin=48.079400%2C7.355800&destination=48.077000%2C7.360000"));
    expect(link).toHaveAttribute("href", expect.stringContaining("waypoints=48.080100%2C7.359000"));
    expect(mocks.maps).toHaveLength(0);
    expect(container.querySelector(".chat-map-poster")).toBeInTheDocument();
    sizeStrip(strip(container));
    fireEvent.click(screen.getByRole("button", { name: "Next place" }));
    expect(within(activePlace(container)).getByRole("heading")).toHaveTextContent("Café de la Poste");
    expect(screen.getByRole("button", { name: "Zoom in" })).toBeDisabled();
  });

  it("no style within 8 seconds: the map is let go, the poster stays and the link appears", async () => {
    const timers = captureTimers();
    const { container } = renderCard();
    await near(true);
    await waitFor(() => expect(mocks.maps).toHaveLength(1));
    expect(screen.queryByRole("link", { name: "Open in Maps" })).toBeNull();
    act(() => timers.fire(MAP_LOAD_MS));
    expect(screen.getByRole("link", { name: "Open in Maps" })).toBeInTheDocument();
    expect(mocks.maps[0].remove).toHaveBeenCalled();
    expect(container.querySelector(".chat-map-poster")).toBeInTheDocument();
  });

  it("a style that does load in time is not failed by the timer, and a tile error after it is no failure", async () => {
    const timers = captureTimers();
    renderCard();
    const live = await goLive();
    act(() => { live.fire("error", { sourceId: "raster" }); timers.fire(MAP_LOAD_MS); });
    expect(screen.queryByRole("link", { name: "Open in Maps" })).toBeNull();
    expect(live.remove).not.toHaveBeenCalled();
  });
});

describe("AC-25: without gestures, and for a screen reader", () => {
  it("every action is a button or a key; a pin has a name; a change of place is announced politely", async () => {
    const { container } = renderCard();
    const live = await goLive();
    sizeStrip(strip(container));
    expect(pinOf(1).getAttribute("aria-label")).toBe("2, Café de la Poste");
    for (const name of ["Zoom in", "Zoom out", "Fit all places", "Previous place", "Next place"]) expect(screen.getByRole("button", { name })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    fireEvent.click(screen.getByRole("button", { name: "Zoom out" }));
    expect(live.zoomIn).toHaveBeenCalledOnce();
    expect(live.zoomOut).toHaveBeenCalledOnce();
    const status = container.querySelector(".chat-sr[role=status]")!;
    expect(status).toHaveAttribute("aria-live", "polite");
    expect(status).toHaveTextContent("");
    fireEvent.click(screen.getByRole("button", { name: "Next place" }));
    expect(status).toHaveTextContent("2 / 3, Café de la Poste");
    expect(strip(container)).toHaveAttribute("tabindex", "0");
    expect(strip(container)).toHaveAttribute("aria-label", "Places");
  });

  it("places other than the shown one cannot be reached by keyboard or screen reader (inert) while the strip is on another", async () => {
    const { container } = renderCard();
    await goLive();
    const slides = container.querySelectorAll(".chat-map-place");
    expect(slides[0]).not.toHaveAttribute("inert");
    expect(slides[1]).toHaveAttribute("inert");
    expect(slides[2]).toHaveAttribute("inert");
  });
});

describe("AC-26: reduced motion", () => {
  it("the map jumps instead of flying, the zoom buttons do not animate, and the strip snaps without animation", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduce"), media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
    const { container } = renderCard();
    const live = await goLive();
    sizeStrip(strip(container));
    fireEvent.click(screen.getByRole("button", { name: "Next place" }));
    expect(live.jumpTo).toHaveBeenCalledWith({ center: [7.359, 48.0801] });
    expect(live.easeTo).not.toHaveBeenCalled();
    expect(strip(container).scrollTo).toHaveBeenCalledWith(expect.objectContaining({ behavior: "auto" }));
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(live.zoomIn).toHaveBeenCalledWith({ animate: false });
    fireEvent.click(screen.getByRole("button", { name: "Fit all places" }));
    expect(live.fitBounds).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ animate: false }));
  });

  it("without the preference the map flies and the strip scrolls smoothly", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
    const { container } = renderCard();
    const live = await goLive();
    sizeStrip(strip(container));
    fireEvent.click(screen.getByRole("button", { name: "Next place" }));
    expect(live.easeTo).toHaveBeenCalledWith(expect.objectContaining({ duration: 500 }));
    expect(strip(container).scrollTo).toHaveBeenCalledWith(expect.objectContaining({ behavior: "smooth" }));
  });
});

describe("the pins are anchored to the map, not floating over it", () => {
  it("MapLibre's marker element is a bare holder; the look (scale, transition) belongs to the button inside it", async () => {
    renderCard();
    await goLive();
    for (const marker of mocks.markers) {
      const holder = marker.element as HTMLElement;
      expect(holder.tagName).toBe("DIV");
      expect(holder).toHaveClass("chat-map-pinholder");
      expect(holder.children).toHaveLength(1);
      expect(holder.firstElementChild).toHaveClass("chat-map-pin");
    }
  });

  it("no rule in the stylesheet gives the marker holder a transition or a transform (it would trail the map while dragging)", async () => {
    const { readFileSync } = await import("node:fs");
    const css = readFileSync(`${process.cwd()}/src/styles.css`, "utf8");
    const rules = [...css.matchAll(/([^{}]*chat-map-pinholder[^{}]*)\{([^}]*)\}/g)];
    expect(rules.length).toBeGreaterThan(0);
    for (const [, , body] of rules) expect(body).not.toMatch(/transition|transform/);
  });
});
