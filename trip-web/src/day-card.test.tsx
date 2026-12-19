/**
 * The Today day card and its Go chips (AC-7, AC-8, AC-9 as the page renders them; the link rules
 * themselves are pinned in nav-links.test.ts).
 */
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config, dayItems, item, LABELLED_DAY, renderTrip, stubTripFetch, TODAY, todayContext, useJsdomBasics } from "./test/video-fixtures";
import type { ItineraryDay, ItineraryItem, TodayContext } from "./api";

beforeEach(() => { useJsdomBasics(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); window.location.hash = ""; });

function serve({ items = dayItems(), today, days }: { items?: ItineraryItem[]; today?: TodayContext; days?: ItineraryDay[] } = {}) {
  stubTripFetch(() => ({ config: config({}), today: today ?? todayContext(items), items, days }));
}
const card = async () => (await screen.findByRole("region", { name: /Thursday|Friday|Wednesday/ }));
const rows = (root: HTMLElement) => within(root).getAllByRole("listitem");

describe("AC-7: one card for the whole day", () => {
  it("is titled \"<weekday> · <day label>\" and lists exactly the day's items in served order, with time and title", async () => {
    serve();
    renderTrip();
    const day = await card();
    expect(within(day).getByRole("heading", { name: "Thursday · Wine Route" })).toBeInTheDocument();
    const list = rows(day);
    expect(list).toHaveLength(4);
    const texts = list.map((row) => row.querySelector(".day-row-title")?.textContent);
    expect(texts).toEqual(["Breakfast at the hotel", "Winery tour", "Free evening", "Dinner at the Winstub"]);
    expect(list.map((row) => row.querySelector(".day-row-time")?.textContent?.replace(/\s+/g, " ").trim().replace(/^20:00 /, ""))).toEqual(["08:30", "11:00", "Evening", "19:00"]);
  });

  it("the `next` item carries the Next marker, and the separate \"Up next\" card is gone", async () => {
    serve();
    const { container } = renderTrip();
    const day = await card();
    const next = rows(day).filter((row) => row.classList.contains("is-next"));
    expect(next).toHaveLength(1);
    expect(within(next[0]!).getByText("Next")).toBeInTheDocument();
    expect(next[0]!.querySelector(".day-row-title")?.textContent).toBe("Winery tour");
    expect(screen.queryByText("Up next")).toBeNull();
    expect(container.querySelector(".upcoming-activity")).toBeNull();
  });

  it("tapping a row title opens it in Plan, as the old Up next title did", async () => {
    serve();
    renderTrip();
    const day = await card();
    fireEvent.click(within(day).getByRole("button", { name: "Winery tour" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Colmar · Plan" })).toBeInTheDocument();
    expect(window.location.hash).toBe("#/plan/item/winery"); // the item's own address (x-web-group-chat S2), no longer the bare #journey
  });

  it("the other Today panels remain: the trip clock (now the board above the card, see today-cards.test.tsx), the weather, trip anchors", async () => {
    serve();
    renderTrip();
    await card();
    expect(document.querySelector(".clock-panel")).not.toBeNull();
    await waitFor(() => expect(document.querySelector(".weather-panel")).not.toBeNull()); // this trip has no flights: weather alone
    expect(screen.getByRole("heading", { name: "Trip anchors" })).toBeInTheDocument(); // replaced the Readiness band, see trip-anchors.test.tsx
  });
});

describe("AC-8: a day with no label, no items, or not started", () => {
  it("falls back to the phase title when the day has no label", async () => {
    serve({ days: [{ phase_id: "colmar", date: TODAY }] });
    renderTrip();
    expect(await screen.findByRole("heading", { name: "Thursday · Colmar" })).toBeInTheDocument();
  });

  it("a trip day with nothing planned says so and links to Plan", async () => {
    serve({ items: [], today: todayContext([], { current: null, next: null }) });
    renderTrip();
    const day = await card();
    expect(within(day).getByText(/Nothing is planned for this day yet/)).toBeInTheDocument();
    expect(within(day).queryAllByRole("listitem")).toHaveLength(0);
    expect(within(day).getByRole("link", { name: "Open the plan" })).toHaveAttribute("href", "#journey");
  });

  it("before the trip: the first trip day, with \"Starts in N days\"", async () => {
    const first = [item({ item_uid: "arrive", text_en: "Arrive in Frankfurt", text_he: "נחיתה", date: "2026-12-02", time: "10:00", time_sort: 600 })];
    const today = todayContext([], { today: "2026-11-27", phase: "pre_trip", countdown_days: 5, first_date: "2026-12-02", current: null, next: first[0]! });
    serve({ items: first, today, days: [{ phase_id: "colmar", date: "2026-12-02", label_en: "Wed 12/2 — Arrival" }] });
    renderTrip();
    const day = await screen.findByRole("region", { name: "Wednesday · Arrival" });
    expect(within(day).getByText("Starts in 5 days")).toBeInTheDocument();
    expect(rows(day).map((row) => row.querySelector(".day-row-title")?.textContent)).toEqual(["Arrive in Frankfurt"]);
  });

  it("after the trip there is no day card and the page is what it is today", async () => {
    const today = todayContext([], { today: "2026-12-09", phase: "post_trip", countdown_days: -7, current: null, next: null });
    serve({ today });
    const { container } = renderTrip();
    expect(await screen.findByRole("heading", { name: "No upcoming activities scheduled." })).toBeInTheDocument();
    expect(container.querySelector(".day-card")).toBeNull();
  });
});

describe("AC-9: the Go chip", () => {
  const goFor = async (title: string) => {
    const day = await card();
    const row = rows(day).find((entry) => entry.querySelector(".day-row-title")?.textContent === title)!;
    return within(row).queryByRole("link", { name: new RegExp(`^Go to ${title}`) });
  };

  it("opens the item's own link, else its booking's; an item that stores no place (a bare caption) gets no chip", async () => {
    serve();
    renderTrip();
    const breakfast = await goFor("Breakfast at the hotel");
    expect(breakfast).toHaveAttribute("href", "https://maps.example/hotel");
    expect(breakfast).toHaveAttribute("target", "_blank");
    expect(breakfast?.getAttribute("rel")).toContain("noreferrer");
    expect(await goFor("Winery tour")).toHaveAttribute("href", "https://maps.example/winery-booking");
    expect(await goFor("Dinner at the Winstub")).toBeNull(); // a meal with only a title: no search is made up from it
  });

  it("an item whose only stored link is a Waze one still has a chip under Google Maps, opening that Waze link (Today row and Plan row)", async () => {
    const items = [item({ item_uid: "w", text_en: "Waze only", time: "09:00", time_sort: 540, waze_url: "https://waze.com/ul?ll=48.1,7.4&navigate=yes" })];
    serve({ items });
    const today = renderTrip();
    await card();
    expect(await goFor("Waze only")).toHaveAttribute("href", "https://waze.com/ul?ll=48.1,7.4&navigate=yes");
    today.unmount();
    renderTrip({ hash: "journey" });
    const row = (await screen.findByRole("heading", { name: "Waze only" })).closest("article") as HTMLElement;
    expect(within(row).getByRole("link", { name: "Go to Waze only" })).toHaveAttribute("href", "https://waze.com/ul?ll=48.1,7.4&navigate=yes");
  });

  it("whenever the go bar is drawn it holds a chip: no empty bar on a Plan row", async () => {
    const items = [...dayItems(), item({ item_uid: "w", text_en: "Waze only", time: "09:00", time_sort: 540, waze_url: "https://waze.com/ul?q=w" })];
    serve({ items });
    renderTrip({ hash: "journey" });
    await screen.findByRole("heading", { name: "Waze only" });
    const bars = Array.from(document.querySelectorAll(".item-go-bar"));
    expect(bars.length).toBeGreaterThan(0);
    for (const bar of bars) expect(bar.querySelector("a.go-chip")).not.toBeNull();
  });

  it("free_time, task and note get no Go chip", async () => {
    const extra = [
      item({ item_uid: "task", text_en: "Print the tickets", item_type: "task", time: "07:00", time_sort: 420 }),
      item({ item_uid: "note", text_en: "Bring a jacket", item_type: "note", time: null }),
    ];
    serve({ items: [...extra, ...dayItems()] });
    renderTrip();
    const day = await card();
    for (const title of ["Print the tickets", "Bring a jacket", "Free evening"]) {
      const row = rows(day).find((entry) => entry.querySelector(".day-row-title")?.textContent === title)!;
      expect(row, title).toBeTruthy();
      expect(within(row).queryByRole("link", { name: /Go to/ }), title).toBeNull();
    }
    expect(within(day).getAllByRole("link", { name: /^Go to/ })).toHaveLength(2); // breakfast and the winery: the only items that store a place
  });

  it("free_time, task and note get no Go chip even when they carry a stored link", async () => {
    const extra = ["free_time", "task", "note"].map((type, index) => item({ item_uid: `x${index}`, text_en: `Not a place ${type}`, item_type: type, time: "07:00", time_sort: 420 + index, location_url: "https://maps.example/not-a-place" }));
    serve({ items: [...extra, ...dayItems()] });
    renderTrip();
    const day = await card();
    for (const type of ["free_time", "task", "note"]) {
      const row = rows(day).find((entry) => entry.querySelector(".day-row-title")?.textContent === `Not a place ${type}`)!;
      expect(row, type).toBeTruthy();
      expect(within(row).queryByRole("link", { name: /Go to/ }), type).toBeNull();
    }
  });

  it("the chevron and the expanded Waze option are gone: no row has a \"More options\" button or a Waze link", async () => {
    serve();
    renderTrip();
    const day = await card();
    expect(within(day).queryByRole("button", { name: /More options/ })).toBeNull();
    expect(within(day).queryByRole("link", { name: "Waze" })).toBeNull();
    expect(day.querySelector(".detail-toggle, .day-row-waze")).toBeNull();
  });

  it("an unsafe stored link is never put in an href: the item has no destination, so no chip", async () => {
    serve({ items: [item({ item_uid: "bad", text_en: "Odd stop", time: "09:00", time_sort: 540, location_url: "javascript:alert(1)" })] });
    renderTrip();
    await card();
    expect(await goFor("Odd stop")).toBeNull();
    expect(document.querySelector("a[href^='javascript:']")).toBeNull();
  });

  it("Hebrew: the chip reads ניווט", async () => {
    localStorage.setItem("tripLang", "he");
    serve();
    renderTrip();
    const day = await screen.findByRole("region", { name: /יום חמישי/ });
    expect(within(day).getAllByText("ניווט").length).toBeGreaterThan(0);
    expect(within(day).getByRole("heading", { name: "יום חמישי · דרך היין" })).toBeInTheDocument();
    expect(LABELLED_DAY.label_he).toContain("דרך היין");
  });
});

describe("the Plan row shares the same Go helper", () => {
  it("shows the same link on the Plan tab, with no Waze option in the row's detail; a row with no stored place has no chip", async () => {
    serve();
    renderTrip({ hash: "journey" });
    const winery = (await screen.findByRole("heading", { name: "Winery tour" })).closest("article") as HTMLElement;
    expect(within(winery).getByRole("link", { name: "Go to Winery tour" })).toHaveAttribute("href", "https://maps.example/winery-booking");
    expect(within(winery).queryByRole("link", { name: "Waze" })).toBeNull();
    expect(within(winery).queryByRole("button", { name: "Details" })).toBeNull();
    const dinner = (await screen.findByRole("heading", { name: "Dinner at the Winstub" })).closest("article") as HTMLElement;
    expect(within(dinner).queryByRole("link", { name: /Go to/ })).toBeNull();
    expect(dinner.querySelector(".go-chip, .item-go-bar")).toBeNull();
  });
});

describe("the trip's navigation app (Google Maps | Waze) decides where every Go chip goes", () => {
  const withNav = (navApp: string, items: ItineraryItem[] = dayItems()) =>
    stubTripFetch(() => ({ config: config({}), today: todayContext(items), items, settings: { nav_app: navApp } }));
  const googleOnly = item({ item_uid: "g", text_en: "Hilltop viewpoint", time: "09:00", time_sort: 540, location_url: "https://www.google.com/maps/place/Hilltop/@48.1,7.4,17z" });
  const addressOnly = item({ item_uid: "a", text_en: "Wine shop", time: "10:00", time_sort: 600, location_url: "https://www.google.com/maps/search/?api=1&query=Rue%20du%20Vin%2012%20Colmar" });
  const linkOnly = item({ item_uid: "l", text_en: "Old mill", time: "10:30", time_sort: 630, location_url: "https://maps.example/old-mill" });
  const bookingOnly = item({ item_uid: "b", text_en: "Museum visit", time: "11:30", time_sort: 690, booking: { id: 7, type: "attraction", name: "Museum", location_url: "https://www.google.com/maps/@48.2,7.5,17z" } });
  const bare = item({ item_uid: "n", text_en: "Lunch and a walk", time: "12:30", time_sort: 750, item_type: "meal" });
  const all = [googleOnly, addressOnly, linkOnly, bookingOnly, bare, ...dayItems()];
  const href = (day: HTMLElement, title: string) => within(day).queryByRole("link", { name: `Go to ${title}` })?.getAttribute("href") ?? null;

  it("a site that says nothing about it (or says something unknown) is Google Maps, and opens only what is stored", async () => {
    withNav("apple", all);
    renderTrip();
    const day = await card();
    expect(href(day, "Hilltop viewpoint")).toBe("https://www.google.com/maps/place/Hilltop/@48.1,7.4,17z");
    expect(href(day, "Museum visit")).toBe("https://www.google.com/maps/@48.2,7.5,17z");
    expect(href(day, "Winery tour")).toBe("https://maps.example/winery-booking");
    expect(href(day, "Lunch and a walk")).toBeNull();
    expect(href(day, "Dinner at the Winstub")).toBeNull();
  });

  it("set to Waze (Today row): the item's waze_url, else the Google link's coordinates, address or the link itself; nothing for a bare caption", async () => {
    withNav("waze", all);
    renderTrip();
    const day = await card();
    await waitFor(() => expect(href(day, "Winery tour")).toBe("https://waze.com/ul?q=winery"));
    expect(href(day, "Hilltop viewpoint")).toBe("https://waze.com/ul?ll=48.1,7.4&navigate=yes");
    expect(href(day, "Wine shop")).toBe("https://waze.com/ul?q=Rue%20du%20Vin%2012%20Colmar&navigate=yes");
    expect(href(day, "Old mill")).toBe("https://maps.example/old-mill");
    expect(href(day, "Museum visit")).toBe("https://waze.com/ul?ll=48.2,7.5&navigate=yes");
    expect(within(day).getByRole("link", { name: "Go to Winery tour" })).toHaveAttribute("target", "_blank");
    expect(href(day, "Lunch and a walk")).toBeNull();
    expect(href(day, "Dinner at the Winstub")).toBeNull();
  });

  it("set to Waze: the Plan row's Go chip follows it too, and a bare caption has none", async () => {
    withNav("waze", all);
    renderTrip({ hash: "journey" });
    const hilltop = (await screen.findByRole("heading", { name: "Hilltop viewpoint" })).closest("article") as HTMLElement;
    await waitFor(() => expect(within(hilltop).getByRole("link", { name: "Go to Hilltop viewpoint" })).toHaveAttribute("href", "https://waze.com/ul?ll=48.1,7.4&navigate=yes"));
    const dinner = (await screen.findByRole("heading", { name: "Dinner at the Winstub" })).closest("article") as HTMLElement;
    expect(within(dinner).queryByRole("link", { name: /Go to/ })).toBeNull();
  });

  it("an unsafe waze_url is never used: with no other stored place there is no chip", async () => {
    const items = [item({ item_uid: "bad", text_en: "Odd stop", time: "09:00", time_sort: 540, waze_url: "javascript:alert(1)" })];
    withNav("waze", items);
    renderTrip();
    const day = await card();
    expect(href(day, "Odd stop")).toBeNull();
    expect(document.querySelector("a[href^='javascript:']")).toBeNull();
  });
});
