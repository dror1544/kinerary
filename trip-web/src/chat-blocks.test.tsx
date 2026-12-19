/**
 * The companion's cards and action buttons in the chat (docs/specs/sprint-9/x-web-group-chat.md, slice S8): AC-28..AC-31 as the
 * browser draws them, and the fold of the dock to a small bar on a phone. The whole App against a fetch stand-in for the site's
 * routes (the chat's, and the itinerary, bookings and config the cards are built from).
 */
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config as baseConfig, dayItems, item, renderTrip, stubTripFetch, todayContext, useJsdomBasics } from "./test/video-fixtures";

vi.mock("./event-stream", () => ({ startEventStream: () => () => {} }));

const T0 = Date.parse("2026-12-03T09:00:00Z");
type Row = Record<string, unknown>;
function row(seq: number, author: string | null, text: string, extra: Row = {}): Row {
  return {
    seq, change_seq: seq, author_kind: author === "companion" ? "companion" : "member", author: author === "companion" ? "Victor" : author,
    text, blocks: null, addressed: 1, relay_state: "local", created_at: new Date(T0 + seq * 60_000).toISOString(), ...extra,
  };
}
const act_ = (action: string, type: string, id: string) => ({ type: "action", action, id, target: { type, id } });

const cfg = () => ({
  ...baseConfig({ web_chat: true, web_chat_dictation: true }),
  phases: [{ id: "colmar", title: { en: "Colmar", he: "קולמר" }, dates: { start: "2026-12-02", end: "2026-12-06" }, accommodation: { name: "Hotel Le Marechal", phone: "+33 3 89 41 60 32" } }],
});
const items = () => [
  ...dayItems(),
  item({ item_uid: "walk", text_en: "Old town walk", time: "15:00", time_sort: 900, location_url: "https://www.google.com/maps/search/?api=1&query=48.0794,7.3585" }),
  item({ item_uid: "checkin", text_en: "Check in", time: "14:00", time_sort: 840, item_type: "hotel" }),
  item({ item_uid: "lunch", text_en: "Lunch", time: "12:30", time_sort: 750, item_type: "meal" }),
  item({ item_uid: "next_day", text_en: "Day trip", date: "2026-12-04", time: "09:00", time_sort: 540 }),
];
const bookings = [{ id: 4, type: "attraction", name: "Winery tour booking", date_from: "2026-12-03", date_to: "2026-12-03", conf_file: "winery.pdf", location_url: "https://maps.example/winery-booking" }];

function serve(rows: Row[]) {
  const all = stubTripFetch(() => ({ config: cfg(), today: todayContext(items()), items: items(), bookings }));
  const base = all.getMockImplementation()!;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://trip.test");
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (url.pathname === "/api/events") return new Response(null, { status: 404 });
    if (url.pathname === "/api/chat/messages" && (init?.method ?? "GET") === "GET") return json({ messages: rows, has_more: false, cursor: rows.length, unread: 0 });
    if (url.pathname === "/api/chat/changes") return json({ changes: [], has_more: false, cursor: rows.length, unread: 0 });
    if (url.pathname === "/api/chat/read") return json({ ok: true, unread: 0 });
    return base(input);
  }));
}

const phone = (matchesDesktop: boolean) => vi.stubGlobal("matchMedia", (query: string) => ({
  matches: matchesDesktop && query.includes("min-width: 881px"), media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false,
}));

beforeEach(() => { useJsdomBasics(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); window.location.hash = ""; });

const dock = () => screen.getByRole("dialog", { name: /Trip chat|צ'אט הטיול/ });
async function openDock() {
  fireEvent.click(await screen.findByRole("button", { name: /^(Trip chat|צ'אט הטיול)/ }));
  return dock();
}
const companionMsg = () => dock().querySelector("#chat-msg-2") as HTMLElement;

const COMPANION = row(2, "companion", "Dinner and a walk, all set.", {
  blocks: [
    { type: "item", id: "walk" }, { type: "booking", id: "4" }, { type: "day", id: "2026-12-03" },
    act_("navigate", "item", "walk"), act_("ride", "item", "walk"), act_("call", "item", "checkin"), act_("open_confirmation", "booking", "4"),
    act_("show_day", "day", "2026-12-04"),
  ],
});

describe("AC-28/AC-30/AC-31: cards and actions from the viewer's own data", () => {
  it("draws an item card with its Plan row and Go chip, a booking row, a day card, and the action buttons the data supports", async () => {
    serve([row(1, "bat", "What is happening today?"), COMPANION]);
    renderTrip();
    await openDock();
    const msg = await waitFor(() => { const m = companionMsg(); expect(m.querySelector('[data-block="item"]')).not.toBeNull(); return m; });
    const card = msg.querySelector('[data-block="item"]') as HTMLElement;
    expect(within(card).getByText("Old town walk")).toBeInTheDocument();
    expect(card.querySelector(".day-row .go-chip")).not.toBeNull(); // the Plan page's own row, Go chip included
    expect(within(card).getByRole("link", { name: "Open in the plan ›" })).toHaveAttribute("href", "#/plan/item/walk");
    const booking = msg.querySelector('[data-block="booking"]') as HTMLElement;
    expect(within(booking).getByText("Winery tour booking")).toBeInTheDocument();
    expect(within(booking).getByRole("link", { name: "Open booking ›" })).toHaveAttribute("href", "#/bookings/4");
    const day = msg.querySelector('[data-block="day"]') as HTMLElement;
    expect(within(day).getByText("Thursday")).toBeInTheDocument();
    expect(day.querySelectorAll(".day-row").length).toBe(6); // the day's rows, capped
    expect(within(day).getByText("+1 more in the plan")).toBeInTheDocument();
    expect(within(day).getByRole("link", { name: "Open Thursday in the plan ›" })).toHaveAttribute("href", "#/plan/2026-12-03");

    const acts = msg.querySelector(".chat-acts") as HTMLElement;
    const names = within(acts).getAllByRole("link").map((a) => a.textContent);
    expect(names).toEqual(expect.arrayContaining(["Navigate", "Ride", "Call", "Show the day"]));
    expect(within(acts).getByRole("button", { name: "Confirmation" })).toBeInTheDocument();
    expect(within(acts).getByRole("link", { name: "Ride" }).getAttribute("href")).toMatch(/^https:\/\/m\.uber\.com\/ul\/\?action=setPickup&pickup=my_location&dropoff%5Blatitude%5D=48\.0794&/);
    expect(within(acts).getByRole("link", { name: "Call" })).toHaveAttribute("href", "tel:+33389416032");
    expect(within(acts).getByRole("link", { name: "Navigate" })).toHaveAttribute("href", expect.stringMatching(/^https:\/\/www\.google\.com\/maps\//));
    expect(within(acts).getByRole("link", { name: "Show the day" })).toHaveAttribute("href", "#/plan/2026-12-04");
    expect(within(acts).getByRole("link", { name: "Navigate" })).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("AC-31: ride and call are absent for an item without a stored address or phone", async () => {
    serve([row(2, "companion", "Dinner.", { blocks: [{ type: "item", id: "dinner" }, act_("navigate", "item", "dinner"), act_("ride", "item", "dinner"), act_("call", "item", "dinner")] })]);
    renderTrip();
    await openDock();
    const msg = await waitFor(() => { const m = companionMsg(); expect(m.querySelector(".chat-card")).not.toBeNull(); return m; }); // the dinner card is drawn
    expect(within(msg).queryAllByRole("link").map((a) => a.textContent)).toEqual(expect.not.arrayContaining(["Ride", "Call"]));
    // the dinner stores no place (only a caption), so Navigate is absent too: no search is made up from "Dinner at the Winstub"
    expect(within(msg).queryByRole("link", { name: "Navigate" })).toBeNull();
    expect(msg.querySelector(".chat-acts")).toBeNull(); // no action button at all: the item stores no place and no phone
  });

  it("AC-30: a block whose id the viewer cannot read renders nothing, not an empty card, not a button", async () => {
    serve([row(2, "companion", "Look at this.", { blocks: [
      { type: "item", id: "someone_elses_item" }, { type: "booking", id: "999" }, { type: "day", id: "2027-05-05" },
      act_("navigate", "item", "someone_elses_item"), act_("open_booking", "booking", "999"), act_("show_day", "day", "2027-05-05"), act_("open_confirmation", "booking", "999"),
    ] })]);
    renderTrip();
    await openDock();
    await screen.findByText("Look at this.");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
    expect(companionMsg().querySelector(".chat-blocks")).toBeNull();
    expect(companionMsg().querySelector(".chat-card, .chat-acts, .chat-pill-action")).toBeNull();
  });

  it("a member's row never draws blocks, even if a response carried them (a member cannot make a card)", async () => {
    serve([row(2, "bat", "tricky", { blocks: [{ type: "item", id: "walk" }, act_("navigate", "item", "walk")] })]);
    renderTrip();
    await openDock();
    await screen.findByText("tricky");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
    expect(dock().querySelector(".chat-blocks")).toBeNull();
  });

  it("a message of nothing but blocks draws its cards and no empty text line", async () => {
    serve([row(2, "companion", "", { blocks: [{ type: "item", id: "walk" }] })]);
    renderTrip();
    await openDock();
    const msg = await waitFor(() => { const m = companionMsg(); expect(m.querySelector('[data-block="item"]')).not.toBeNull(); return m; });
    expect(msg.querySelector(".chat-text")).toBeNull();
  });
});

// Each place's links directly under that place's text, in the one bubble (owner's ask, 2026-12-06). The text of the two places is
// invented; `at` is where the token stood in the cleaned text (shared/chat-blocks.js parseBlocks).
describe("a message that recommends two places draws each place's links under its own text", () => {
  const TWO = "Old town walk is lovely at this hour.\n\nBreakfast at the hotel is generous.";
  const firstEnd = TWO.indexOf("\n\n");
  const placed = (extra: Row = {}) => row(2, "companion", TWO, {
    blocks: [
      { type: "item", id: "walk", at: firstEnd }, { ...act_("navigate", "item", "walk"), at: firstEnd + 1 },
      { type: "item", id: "breakfast", at: TWO.length }, { ...act_("navigate", "item", "breakfast"), at: TWO.length },
    ],
    ...extra,
  });
  /** The bubble's own children, as a short outline: a paragraph (its text) or a group of blocks (its card ids, then its buttons). */
  const outline = (msg: HTMLElement) => [...(msg.querySelector(".chat-bubble") as HTMLElement).children]
    .filter((el) => el.matches(".chat-text, .chat-blocks"))
    .map((el) => (el.matches(".chat-text") ? `text:${el.textContent}` : `blocks:${el.querySelectorAll('[data-block="item"]').length}card+${el.querySelectorAll(".chat-acts li").length}button`));

  it("the first place's card and Navigate sit between the two paragraphs; the second's follow the last; one bubble", async () => {
    serve([row(1, "bat", "Where to?"), placed()]);
    renderTrip();
    await openDock();
    const msg = await waitFor(() => { const m = companionMsg(); expect(m.querySelectorAll('[data-block="item"]').length).toBe(2); return m; });
    expect(outline(msg)).toEqual([
      "text:Old town walk is lovely at this hour.", "blocks:1card+1button",
      "text:Breakfast at the hotel is generous.", "blocks:1card+1button",
    ]);
    expect(msg.querySelectorAll(".chat-bubble").length).toBe(1);
    const groups = msg.querySelectorAll(".chat-blocks");
    expect(within(groups[0] as HTMLElement).getByText("Old town walk")).toBeInTheDocument();
    expect(within(groups[0] as HTMLElement).getByRole("link", { name: "Navigate" })).toHaveAttribute("href", expect.stringMatching(/^https:\/\/www\.google\.com\/maps\//));
    expect(within(groups[1] as HTMLElement).getByText("Breakfast at the hotel", { selector: ".day-row *" })).toBeInTheDocument();
    expect(within(groups[1] as HTMLElement).getByRole("link", { name: "Navigate" })).toBeInTheDocument();
    // The text is still only text: nothing in a paragraph is an element but the page's own address links.
    for (const p of msg.querySelectorAll(".chat-text")) expect(p.children.length).toBe(0);
  });

  it("a card comes before its own buttons, and blocks at one position keep their order", async () => {
    serve([placed()]);
    renderTrip();
    await openDock();
    const msg = await waitFor(() => { const m = companionMsg(); expect(m.querySelectorAll('[data-block="item"]').length).toBe(2); return m; });
    const first = msg.querySelectorAll(".chat-blocks")[0] as HTMLElement;
    expect([...first.children].map((el) => el.className)).toEqual(["chat-card", "chat-acts"]);
  });

  it("one place: the text, then its blocks, as it has always been", async () => {
    const one = row(2, "companion", "Old town walk is lovely at this hour.", { blocks: [{ type: "item", id: "walk", at: 37 }, { ...act_("navigate", "item", "walk"), at: 37 }] });
    serve([one]);
    renderTrip();
    await openDock();
    const msg = await waitFor(() => { const m = companionMsg(); expect(m.querySelector('[data-block="item"]')).not.toBeNull(); return m; });
    expect(outline(msg)).toEqual(["text:Old town walk is lovely at this hour.", "blocks:1card+1button"]);
  });

  it("two blocks, one position in the middle of the text: still drawn after the text, as before", async () => {
    const text = "A walk, then breakfast, in one line.";
    serve([row(2, "companion", text, { blocks: [{ type: "item", id: "walk", at: 6 }, { type: "item", id: "breakfast", at: 21 }] })]);
    renderTrip();
    await openDock();
    const msg = await waitFor(() => { const m = companionMsg(); expect(m.querySelectorAll('[data-block="item"]').length).toBe(2); return m; });
    expect(outline(msg)).toEqual([`text:${text}`, "blocks:2card+0button"]);
  });

  it("an old row (no `at`) and a row whose `at` is bad draw every block after the whole text, exactly as before", async () => {
    const blocks = [{ type: "item", id: "walk" }, { ...act_("navigate", "item", "walk") }, { type: "item", id: "breakfast" }, { ...act_("navigate", "item", "breakfast") }];
    for (const variant of [blocks, blocks.map((b) => ({ ...b, at: -4 })), blocks.map((b) => ({ ...b, at: "7" })), blocks.map((b) => ({ ...b, at: TWO.length + 50 }))]) {
      cleanup();
      serve([row(2, "companion", TWO, { blocks: variant })]);
      renderTrip();
      await openDock();
      const msg = await waitFor(() => { const m = companionMsg(); expect(m.querySelectorAll('[data-block="item"]').length).toBe(2); return m; });
      expect(outline(msg)).toEqual([`text:${TWO}`, "blocks:2card+2button"]);
    }
  });

  it("a block at a bad position among placed ones is drawn last, after the text; none is lost", async () => {
    serve([row(2, "companion", TWO, { blocks: [{ type: "item", id: "walk", at: firstEnd }, { type: "item", id: "breakfast", at: TWO.length }, { ...act_("navigate", "item", "walk"), at: -1 }] })]);
    renderTrip();
    await openDock();
    const msg = await waitFor(() => { const m = companionMsg(); expect(m.querySelectorAll('[data-block="item"]').length).toBe(2); return m; });
    expect(outline(msg)).toEqual(["text:Old town walk is lovely at this hour.", "blocks:1card+0button", "text:Breakfast at the hotel is generous.", "blocks:1card+0button", "blocks:0card+1button"]);
  });

  it("a member's row with the same blocks and positions still draws none", async () => {
    serve([row(2, "bat", TWO, { blocks: placed().blocks })]);
    renderTrip();
    await openDock();
    await screen.findByText(/Old town walk is lovely/);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
    expect(dock().querySelector(".chat-blocks")).toBeNull();
    expect(dock().querySelectorAll(".chat-text").length).toBeGreaterThan(0);
  });

  it("Hebrew: every paragraph takes the message's one direction, so a Latin place name does not flip its own paragraph", async () => {
    localStorage.setItem("tripLang", "he");
    const he = "מקום ראשון הוא מקסים.\n\nBreakfast at the hotel היא ארוחה טובה.";
    const cut = he.indexOf("\n\n");
    serve([row(2, "companion", he, { blocks: [{ type: "item", id: "walk", at: cut }, { type: "item", id: "breakfast", at: he.length }] })]);
    renderTrip();
    await openDock();
    const msg = await waitFor(() => { const m = companionMsg(); expect(m.querySelectorAll('[data-block="item"]').length).toBe(2); return m; });
    const paragraphs = [...msg.querySelectorAll(".chat-text")];
    expect(paragraphs.length).toBe(2);
    expect(paragraphs.map((p) => p.getAttribute("dir"))).toEqual(["rtl", "rtl"]);
    expect(outline(msg).map((o) => o.split(":")[0])).toEqual(["text", "blocks", "text", "blocks"]);
  });

  it("a Latin message in a Hebrew page keeps its own left-to-right direction on every paragraph", async () => {
    localStorage.setItem("tripLang", "he");
    serve([placed()]);
    renderTrip();
    await openDock();
    const msg = await waitFor(() => { const m = companionMsg(); expect(m.querySelectorAll('[data-block="item"]').length).toBe(2); return m; });
    expect([...msg.querySelectorAll(".chat-text")].map((p) => p.getAttribute("dir"))).toEqual(["ltr", "ltr"]);
  });
});

describe("AC-29: nothing from a message's text reaches an href or the DOM as markup", () => {
  it("tokens, URLs, phone numbers and HTML written into the text are text; every link in the dock is one the site built", async () => {
    const hostile = "Call +1 555 123 4567 or https://evil.test/x <img src=x onerror=alert(1)> [[item:<script>alert(1)</script>]] [[item:javascript:alert(1)]] [[action:call tel:+15551234567]] <a href=\"javascript:alert(1)\">x</a>";
    serve([row(2, "companion", hostile, { blocks: [
      { type: "item", id: "<script>alert(1)</script>" }, { type: "item", id: "javascript:alert(1)" }, act_("call", "item", "tel:+15551234567"),
      { type: "link", id: "https://evil.test" }, { type: "item", id: "walk" }, act_("navigate", "item", "walk"),
    ] })]);
    renderTrip();
    await openDock();
    await waitFor(() => expect(companionMsg().querySelector('[data-block="item"]')).not.toBeNull());
    const text = companionMsg().querySelector(".chat-text") as HTMLElement;
    expect(text.textContent).toBe(hostile); // drawn verbatim, as text
    // The one exception (owner, 2026-12-04): an http(s) address written in the text is a link whose text IS that address, so the
    // reader sees exactly where it goes. Nothing else in the text becomes an element.
    const textLinks = [...text.querySelectorAll("a[href]")];
    expect(textLinks.map((a) => a.getAttribute("href"))).toEqual(["https://evil.test/x"]);
    for (const a of textLinks) expect(a.textContent).toBe(a.getAttribute("href"));
    expect([...text.children].every((c) => c.classList.contains("chat-link-wrap"))).toBe(true);
    expect(dock().querySelector("script, img, iframe, object, embed")).toBeNull();
    // Every OTHER link and button target in the message is a hash address of the site, an https map/ride link built from the plan, or tel:.
    for (const a of companionMsg().querySelectorAll("a[href]:not(.chat-link)")) {
      const href = a.getAttribute("href")!;
      expect(href, href).toMatch(/^(#\/(plan|bookings)\/|https:\/\/(www\.google\.com\/maps\/|waze\.com\/|m\.uber\.com\/ul\/)|tel:\+?\d+$)/);
      expect(href).not.toMatch(/evil|javascript|alert|script|<|>|"/);
    }
    // Only the one valid card and its one valid action were drawn.
    expect(companionMsg().querySelectorAll(".chat-card").length).toBe(1);
    expect(companionMsg().querySelectorAll(".chat-acts li").length).toBe(1);
  });
});

describe("the dock folds to a small bar on a phone, and stays open on desktop", () => {
  it("a phone: tapping 'Open in the plan' opens the place, folds the sheet to the bar; the bar brings the same message back by state", async () => {
    phone(false);
    serve([row(1, "bat", "What is happening today?"), COMPANION]);
    renderTrip();
    await openDock();
    await waitFor(() => expect(companionMsg().querySelector('[data-block="item"]')).not.toBeNull());
    const thread = dock().querySelector(".chat-thread") as HTMLElement;
    thread.scrollTop = 123;
    fireEvent.click(within(companionMsg().querySelector('[data-block="item"]') as HTMLElement).getByRole("link", { name: "Open in the plan ›" }));

    await waitFor(() => expect(window.location.hash).toBe("#/plan/item/walk"));
    const panel = document.querySelector(".chat-panel") as HTMLElement;
    expect(panel).toHaveClass("is-folded");
    expect(panel).toHaveAttribute("aria-hidden", "true");
    expect(document.querySelector(".chat-dim")).toBeNull();
    // The thread is the same element, still mounted, with its scroll.
    expect(panel.querySelector(".chat-thread")).toBe(thread);
    expect(thread.scrollTop).toBe(123);
    const bar = document.querySelector(".chat-pill") as HTMLElement;
    expect(within(bar).getByText("Dinner and a walk, all set.")).toBeInTheDocument();
    expect(within(bar).getByText("Back to chat")).toBeInTheDocument();
    // The place is open behind it, marked.
    await waitFor(() => expect(document.querySelector(".timeline-item-wrap.is-focused")).not.toBeNull());

    const scrolled = Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>;
    scrolled.mockClear();
    fireEvent.click(within(bar).getByRole("button", { name: /Back to chat/ }));
    expect(document.querySelector(".chat-pill")).toBeNull();
    expect(document.querySelector(".chat-panel")).not.toHaveClass("is-folded");
    await waitFor(() => expect(scrolled.mock.contexts.some((el) => (el as HTMLElement | undefined)?.id === "chat-msg-2")).toBe(true));
    // Reopening wrote no chat address: the page keeps the place it was on.
    expect(window.location.hash).toBe("#/plan/item/walk");
  });

  it("a phone: folding the sheet to the bar stops a dictation in progress and keeps what was heard (the microphone never runs under a hidden composer)", async () => {
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const sessions: any[] = [];
    class Recognition {
      onresult: ((event: any) => void) | null = null; onend: (() => void) | null = null; onerror: ((event: any) => void) | null = null;
      start = vi.fn(() => { sessions.push(this); }); abort = vi.fn(); stop = vi.fn(() => { this.onend?.(); });
    }
    (window as any).SpeechRecognition = Recognition;
    try {
      phone(false);
      serve([row(1, "bat", "What is happening today?"), COMPANION]);
      renderTrip();
      await openDock();
      await waitFor(() => expect(companionMsg().querySelector('[data-block="item"]')).not.toBeNull());
      fireEvent.click(within(dock()).getByRole("button", { name: "Dictate a message" }));
      act(() => sessions[0].onresult?.({ results: [Object.assign([{ transcript: "running late" }], { isFinal: true })], resultIndex: 0 }));
      fireEvent.click(within(companionMsg().querySelector('[data-block="item"]') as HTMLElement).getByRole("link", { name: "Open in the plan ›" }));
      await waitFor(() => expect(document.querySelector(".chat-panel")).toHaveClass("is-folded"));
      expect(sessions[0].stop).toHaveBeenCalled();
      expect(sessions).toHaveLength(1);
      expect(document.querySelector<HTMLTextAreaElement>("textarea.chat-input")).toHaveValue("running late");
    } finally { delete (window as any).SpeechRecognition; }
  });

  it("a phone: a place action (Show the day) folds it too, and the bar's × closes the chat", async () => {
    phone(false);
    serve([COMPANION].map((r) => ({ ...r, seq: 2 })));
    renderTrip();
    await openDock();
    const acts = await waitFor(() => { const a = companionMsg().querySelector(".chat-acts") as HTMLElement; expect(a).not.toBeNull(); return a; });
    fireEvent.click(within(acts).getByRole("link", { name: "Show the day" }));
    await waitFor(() => expect(document.querySelector(".chat-pill")).not.toBeNull());
    fireEvent.click(within(document.querySelector(".chat-pill") as HTMLElement).getByRole("button", { name: "Close chat" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.querySelector(".chat-pill")).toBeNull();
  });

  it("desktop: the dock stays open and unfolded; the page changes beside it and the row is marked", async () => {
    phone(true);
    serve([COMPANION]);
    renderTrip();
    await openDock();
    await waitFor(() => expect(companionMsg().querySelector('[data-block="item"]')).not.toBeNull());
    fireEvent.click(within(companionMsg().querySelector('[data-block="item"]') as HTMLElement).getByRole("link", { name: "Open in the plan ›" }));
    await waitFor(() => expect(window.location.hash).toBe("#/plan/item/walk"));
    await waitFor(() => expect(document.querySelector(".timeline-item-wrap.is-focused")).not.toBeNull());
    expect(document.querySelector(".chat-panel")).not.toHaveClass("is-folded");
    expect(document.querySelector(".chat-pill")).toBeNull();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("a booking card opens the Bookings page at that booking, and a second tap on the same card still works", async () => {
    phone(true);
    serve([COMPANION]);
    renderTrip();
    await openDock();
    await waitFor(() => expect(companionMsg().querySelector('[data-block="booking"]')).not.toBeNull());
    const link = () => within(companionMsg().querySelector('[data-block="booking"]') as HTMLElement).getByRole("link", { name: "Open booking ›" });
    fireEvent.click(link());
    await waitFor(() => expect(document.getElementById("booking-4")).not.toBeNull());
    await waitFor(() => expect(document.getElementById("booking-4")).toHaveClass("is-focused"));
    // Leave to another tab, come back through the same card (the address is the same one it was).
    window.location.hash = "#today";
    await waitFor(() => expect(document.getElementById("booking-4")).toBeNull());
    fireEvent.click(link());
    await waitFor(() => expect(document.getElementById("booking-4")).not.toBeNull());
  });
});

describe("AC-13: Hebrew", () => {
  it("the cards speak Hebrew and keep their own direction", async () => {
    localStorage.setItem("tripLang", "he");
    serve([COMPANION]);
    renderTrip();
    await openDock();
    await waitFor(() => expect(companionMsg().querySelector('[data-block="item"]')).not.toBeNull());
    expect(document.documentElement.dir).toBe("rtl");
    expect(within(companionMsg()).getByRole("link", { name: "פתיחה בתוכנית ›" })).toBeInTheDocument();
    expect(within(companionMsg()).getByRole("link", { name: "התקשרות" })).toHaveAttribute("href", "tel:+33389416032");
    expect(companionMsg().querySelector('[data-block="booking"] b')).toHaveAttribute("dir", "auto");
    // The weekday name already says "day" in Hebrew ("יום חמישי"): the link does not say it twice.
    const dayLink = within(companionMsg().querySelector('[data-block="day"]') as HTMLElement).getByRole("link", { name: /^פתיחת .* בתוכנית ›$/ });
    expect(dayLink.textContent).toBe("פתיחת יום חמישי בתוכנית ›");
    expect(dayLink.textContent).not.toMatch(/יום יום/);
  });
});
