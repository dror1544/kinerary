/**
 * Deep links as the whole App reads them (docs/specs/sprint-9/x-web-group-chat.md, S2: AC-2 to AC-5). The address
 * grammar itself is pinned in deep-link.test.ts; this file is about what the page does with one.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import { tokenStore } from "./api";
import { config, dayItems, item, renderTrip, stubTripFetch, todayContext, useJsdomBasics } from "./test/video-fixtures";

beforeEach(() => { useJsdomBasics(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); window.location.hash = ""; });

const BOOKINGS = [
  { id: 4, phase: "colmar", type: "car", name: "Rental car, Europcar", date_from: "2026-12-02", date_to: "2026-12-06" },
  { id: 7, phase: "colmar", type: "attraction", name: "Unterlinden Museum", date_from: "2026-12-04" },
];

function items() {
  return [
    ...dayItems(),
    item({ item_uid: "museum", text_en: "Museum visit", date: "2026-12-04", time: "10:00", time_sort: 600 }),
    item({ item_uid: "idea", text_en: "Somebody's idea", date: null as unknown as string }),
  ];
}

function serve(features?: Record<string, boolean>, todayExtra = {}) {
  const all = items();
  return stubTripFetch(() => ({ config: config(features), today: todayContext(all, todayExtra), items: all, bookings: BOOKINGS }));
}

const heading = (name: string) => screen.findByRole("heading", { level: 1, name: `Colmar · ${name}` });
const activeDay = (container: HTMLElement) => container.querySelector(".plan-day.active")?.textContent ?? "";
const scrolledTo = (el: Element | null) => vi.mocked(Element.prototype.scrollIntoView).mock.contexts.filter((context) => context === el).length;

describe("AC-2: each address opens the place it names", () => {
  it("#/plan/<date> opens the Plan on that day", async () => {
    serve();
    const { container } = renderTrip({ hash: "#/plan/2026-12-04" });
    await heading("Plan");
    await waitFor(() => expect(activeDay(container)).toContain("4"));
    expect(await screen.findByText("Museum visit")).toBeInTheDocument();
    expect(screen.queryByText("Winery tour")).toBeNull();
  });

  it("#/plan/<date> opens a day nobody has planned yet, if the phase covers it", async () => {
    serve();
    const { container } = renderTrip({ hash: "#/plan/2026-12-05" });
    await heading("Plan");
    await waitFor(() => expect(activeDay(container)).toContain("5"));
  });

  it("#/plan/item/<uid> opens the item's day, scrolls the item into view and marks it", async () => {
    serve();
    const { container } = renderTrip({ hash: "#/plan/item/museum" });
    await heading("Plan");
    await waitFor(() => expect(container.querySelector("#itinerary-item-museum")).toHaveClass("is-focused"));
    expect(activeDay(container)).toContain("4");
    await waitFor(() => expect(scrolledTo(container.querySelector("#itinerary-item-museum"))).toBe(1));
    expect(container.querySelectorAll(".timeline-item-wrap.is-focused")).toHaveLength(1);
  });

  it("an item on no day is found and marked too", async () => {
    serve();
    const { container } = renderTrip({ hash: "#/plan/item/idea" });
    await heading("Plan");
    await waitFor(() => expect(container.querySelector("#itinerary-item-idea")).toHaveClass("is-focused"));
    expect(scrolledTo(container.querySelector("#itinerary-item-idea"))).toBe(1);
  });

  it("#/bookings/<id> opens Bookings with that booking marked", async () => {
    serve();
    const { container } = renderTrip({ hash: "#/bookings/7" });
    await heading("Bookings");
    await waitFor(() => expect(container.querySelector("#booking-7")).toHaveClass("is-focused"));
    expect(container.querySelector("#booking-4")).not.toHaveClass("is-focused");
  });

  it("#/chat and #/chat/m/<id> open the default tab (the chat is a later slice), and carry the address only when web_chat is on", async () => {
    serve();
    const off = renderTrip({ hash: "#/chat/m/12" });
    await heading("Today");
    expect(off.container.querySelector("[data-chat-link]")).toBeNull();
    cleanup();

    serve({ web_chat: true });
    const on = renderTrip({ hash: "#/chat/m/12" });
    await heading("Today");
    await waitFor(() => expect(on.container.querySelector("[data-chat-link]")?.getAttribute("data-chat-link")).toBe("12"));
    cleanup();

    serve({ web_chat: true });
    const bare = renderTrip({ hash: "#/chat" });
    await heading("Today");
    await waitFor(() => expect(bare.container.querySelector("[data-chat-link]")?.getAttribute("data-chat-link")).toBe(""));
  });

  it("an address followed while the page is open (a hash change) opens its place too", async () => {
    serve();
    const { container } = renderTrip();
    await heading("Today");
    act(() => { window.location.hash = "#/plan/item/dinner"; });
    await heading("Plan");
    await waitFor(() => expect(container.querySelector("#itinerary-item-dinner")).toHaveClass("is-focused"));
    act(() => { window.location.hash = "#/bookings/4"; });
    await heading("Bookings");
    await waitFor(() => expect(container.querySelector("#booking-4")).toHaveClass("is-focused"));
    expect(container.querySelector(".timeline-item-wrap.is-focused")).toBeNull();
  });

  it("a day link beats the clock: today arriving after the itinerary does not take the page back to today", async () => {
    const all = items();
    const inner = stubTripFetch(() => ({ config: config(), today: todayContext(all), items: all, bookings: BOOKINGS }));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.stubGlobal("fetch", (input: RequestInfo | URL) => String(input).includes("/api/today") ? gate.then(() => inner(input)) : inner(input));
    const { container } = renderTrip({ hash: "#/plan/2026-12-04" });
    await heading("Plan");
    await waitFor(() => expect(activeDay(container)).toContain("4"));
    await act(async () => { release(); await gate; });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(activeDay(container)).toContain("4");
  });
});

describe("opens from inside the page write the same addresses, and apply the place once", () => {
  it("tapping a Today row writes #/plan/item/<uid>; the item is scrolled to once, not again by the hash change", async () => {
    serve();
    const { container } = renderTrip();
    const day = await screen.findByRole("region", { name: /Thursday/ });
    fireEvent.click(within(day).getByRole("button", { name: "Winery tour" }));
    expect(window.location.hash).toBe("#/plan/item/winery");
    await waitFor(() => expect(container.querySelector("#itinerary-item-winery")).toHaveClass("is-focused"));
    await waitFor(() => expect(scrolledTo(container.querySelector("#itinerary-item-winery"))).toBe(1));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
    expect(scrolledTo(container.querySelector("#itinerary-item-winery"))).toBe(1);
  });
});

describe("AC-3: the older addresses behave as before", () => {
  it.each([["#journey", "Plan"], ["#bookings", "Bookings"], ["#companion", "Trip conversation"], ["#today", "Today"], ["#account", "Account"]])("%s", async (hash, page) => {
    serve();
    renderTrip({ hash });
    await heading(page);
    expect(window.location.hash).toBe(hash);
  });

  it("#journey carries no mark, and #bookings no focused booking", async () => {
    serve();
    const plan = renderTrip({ hash: "#journey" });
    await heading("Plan");
    expect(plan.container.querySelector(".is-focused")).toBeNull();
    cleanup();
    const bookings = renderTrip({ hash: "#bookings" });
    await heading("Bookings");
    await screen.findByText("Unterlinden Museum");
    expect(bookings.container.querySelector(".is-focused")).toBeNull();
  });

  it("#enroll=<token> still opens the enrolment page, not the trip", async () => {
    serve();
    const { container } = renderTrip({ hash: "#enroll=abc123" });
    await waitFor(() => expect(container.querySelector(".video-layout")).toBeNull());
    expect(container.querySelector("main")).not.toBeNull();
  });

  it("a hash change to an old address still switches the page", async () => {
    serve();
    renderTrip({ hash: "#/plan/2026-12-04" });
    await heading("Plan");
    act(() => { window.location.hash = "#bookings"; });
    await heading("Bookings");
    act(() => { window.location.hash = "#today"; });
    await heading("Today");
  });
});

describe("AC-4: a link opened while signed out opens its place after sign-in", () => {
  function renderApp() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(<QueryClientProvider client={client}><App /></QueryClientProvider>);
  }

  it("the sign-in screen keeps the address, and the signed-in page (the sign-in reloads it) opens the place", async () => {
    serve();
    tokenStore.clear();
    window.location.hash = "#/plan/item/museum";
    const signedOut = renderApp();
    expect(await screen.findByRole("region", { name: "Sign in" })).toBeInTheDocument();
    expect(window.location.hash).toBe("#/plan/item/museum");
    expect(signedOut.container.querySelector(".video-layout")).toBeNull();
    cleanup(); // what `window.location.reload()` does after a successful login

    tokenStore.set("test-token");
    const signedIn = renderApp();
    await heading("Plan");
    await waitFor(() => expect(signedIn.container.querySelector("#itinerary-item-museum")).toHaveClass("is-focused"));
    expect(window.location.hash).toBe("#/plan/item/museum");
  });

  it("a booking address too", async () => {
    serve();
    tokenStore.clear();
    window.location.hash = "#/bookings/7";
    renderApp();
    expect(await screen.findByRole("region", { name: "Sign in" })).toBeInTheDocument();
    expect(window.location.hash).toBe("#/bookings/7");
    cleanup();
    tokenStore.set("test-token");
    const signedIn = renderApp();
    await heading("Bookings");
    await waitFor(() => expect(signedIn.container.querySelector("#booking-7")).toHaveClass("is-focused"));
  });
});

describe("AC-5: a malformed or unknown address opens the default tab and throws nothing", () => {
  const malformed = [
    "#/", "#/nowhere", "#/plan", "#/plan/", "#/plan/2026-13-45", "#/plan/2026-02-30", "#/plan/item/", "#/plan/item/a.b", "#/plan/item/%E0%A4%A",
    "#/plan/item/" + "x".repeat(65), "#/bookings", "#/bookings/0", "#/bookings/abc", "#/bookings/1234567890", "#/chat/m/zero", "#/chat/x",
  ];

  it.each(malformed)("on load: %s", async (hash) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    serve();
    const { container } = renderTrip({ hash });
    await heading("Today");
    expect(container.querySelector(".is-focused")).toBeNull();
    expect(errors).not.toHaveBeenCalled();
  });

  it("on a hash change, from wherever the page was", async () => {
    serve();
    renderTrip({ hash: "#bookings" });
    await heading("Bookings");
    act(() => { window.location.hash = "#/plan/2026-13-45"; });
    await heading("Today");
    act(() => { window.location.hash = "#journey"; });
    await heading("Plan");
    act(() => { window.location.hash = "#/bookings/0"; });
    await heading("Today");
  });

  it("a well-formed address for something this trip does not have opens that page with nothing marked", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    serve();
    const missingItem = renderTrip({ hash: "#/plan/item/not_here" });
    await heading("Plan");
    await screen.findByText("Winery tour"); // the Plan's own first day, as if no address had been given
    expect(missingItem.container.querySelector(".is-focused")).toBeNull();
    cleanup();

    const missingDay = renderTrip({ hash: "#/plan/2031-06-01" });
    await heading("Plan");
    await screen.findByText("Winery tour");
    expect(missingDay.container.querySelector(".is-focused")).toBeNull();
    cleanup();

    const missingBooking = renderTrip({ hash: "#/bookings/999" });
    await heading("Bookings");
    await screen.findByText("Unterlinden Museum");
    expect(missingBooking.container.querySelector(".is-focused")).toBeNull();
    expect(errors).not.toHaveBeenCalled();
  });
});
