/**
 * chat-actions.ts — the browser's half of the companion's blocks (docs/specs/sprint-9/x-web-group-chat.md, slice S8).
 * AC-28/29 (the closed registry, ids only), AC-30 (an id the viewer cannot read resolves to nothing) and AC-31 (`ride` only with a
 * stored address, `call` only with a stored phone). No DOM: the functions are pure and run against fixtures.
 */
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import type { Booking, ItineraryItem, TripConfig } from "./api";
import { ACTIONS, placeBlocks, readBlock, readBlocks, resolveAction, rideUrl, telUrl, type ChatBlock, type ChatData } from "./chat-actions";
import { hrefFor } from "./deep-link";
import { linkOf } from "./chat-actions";

const shared = createRequire(import.meta.url)("../../shared/chat-blocks.js") as {
  parseBlocks: (text: string) => { text: string; blocks: ChatBlock[] };
  canonicalBlock: (block: unknown) => ChatBlock | null;
  hashFor: (block: unknown) => string | null;
  ACTIONS: Record<string, string[]>;
};

const item = (p: Partial<ItineraryItem> & { item_uid: string }): ItineraryItem => ({
  phase_id: "colmar", date: "2026-12-03", time: "10:00", time_sort: 600, item_type: "activity", text_en: p.item_uid, text_he: `${p.item_uid} he`,
  location_url: null, waze_url: null, booking: null, ...p,
} as ItineraryItem);
const booking = (p: Partial<Booking> & { id: number }): Booking => ({ type: "other", name: `Booking ${p.id}`, ...p } as Booking);

const config = {
  phases: [{ id: "colmar", title: { en: "Colmar", he: "קולמר" }, accommodation: { name: "Hotel Le Marechal", phone: "+33 3 89 41 60 32" } },
    { id: "paris", title: "Paris", accommodation: { name: "No phone" } },
    { id: "odd", title: "Odd", accommodation: { name: "Bad phone", phone: "javascript:alert(1)" } }],
} as unknown as TripConfig;

function data(over: Partial<ChatData> = {}): ChatData {
  return {
    items: [
      item({ item_uid: "coords", location_url: "https://www.google.com/maps/search/?api=1&query=48.0794,7.3585", text_en: "Old town walk" }),
      item({ item_uid: "atpath", location_url: "https://www.google.com/maps/place/Winery/@48.1,7.4,17z" }),
      item({ item_uid: "wazeq", waze_url: "https://waze.com/ul?ll=48.2,7.5&navigate=yes" }),
      item({ item_uid: "addr", location_url: "https://www.google.com/maps/search/?api=1&query=Rue%20du%20Vin%2012%20Colmar" }),
      item({ item_uid: "derived", location_url: "https://www.google.com/maps/search/?api=1&query=Dinner%20at%20the%20Winstub%2C%20Colmar", location_derived: true }),
      item({ item_uid: "derived_waze", location_url: "https://www.google.com/maps/search/?api=1&query=Hotel%20X%2C%20Colmar", waze_url: "https://waze.com/ul?q=Hotel%20X%2C%20Colmar&navigate=yes", location_derived: true }),
      item({ item_uid: "bare", text_en: "Dinner at the Winstub" }),
      item({ item_uid: "hotel1", item_type: "hotel", text_en: "Check in" }),
      item({ item_uid: "hotel_paris", item_type: "hotel", phase_id: "paris" }),
      item({ item_uid: "hotel_odd", item_type: "hotel", phase_id: "odd" }),
      item({ item_uid: "free", item_type: "free_time" }),
      item({ item_uid: "withbooking", booking: { id: 4, type: "attraction", name: "Winery", conf_file: "winery.pdf", location_url: "https://maps.example/winery" } }),
      item({ item_uid: "hotelbooking", booking: { id: 9, type: "hotel", name: "Le Marechal", place: { maps_url: "https://www.google.com/maps/search/?api=1&query=Le%20Marechal%20Colmar", waze_url: "https://waze.com/ul?q=x", derived: true } } }),
    ],
    days: [{ phase_id: "colmar", date: "2026-12-03" }],
    bookings: [
      booking({ id: 4, type: "attraction", conf_file: "winery.pdf", location_url: "https://maps.example/winery" }),
      booking({ id: 5, type: "hotel", phase: "colmar", location_url: "https://www.google.com/maps/@48.07,7.36,17z" }),
      booking({ id: 6, type: "flight" }),
      booking({ id: 7, type: "hotel", phase: "paris" }),
    ],
    config, navApp: "google", lang: "en", ...over,
  };
}

const act = (action: string, type: string, id: string): ChatBlock => ({ type: "action", action, id, target: { type, id } } as ChatBlock);

describe("readBlock: the closed registry, re-validated in the browser (AC-28, AC-29)", () => {
  it("takes exactly what the shared registry takes, and refuses what it refuses (the two cannot drift)", () => {
    const tokens = [
      "[[item:itm_8f2c]]", "[[item:a-b_c]]", "[[item:]]", "[[item:a b]]", "[[item:<script>]]", "[[item:javascript:alert(1)]]", `[[item:${"a".repeat(64)}]]`, `[[item:${"a".repeat(65)}]]`,
      "[[day:2026-12-03]]", "[[day:2026-02-30]]", "[[day:2026-12-3]]", "[[day:0000-01-01]]", "[[day:2024-02-29]]", "[[day:2026-02-29]]",
      "[[booking:1]]", "[[booking:123456789]]", "[[booking:1234567890]]", "[[booking:0]]", "[[booking:01]]", "[[booking:1e3]]", "[[booking:-4]]", "[[booking:4.5]]",
      ...Object.entries(ACTIONS).flatMap(([action, types]) => ["day", "item", "booking"].map((type) => `[[action:${action} ${type}:${type === "day" ? "2026-12-03" : type === "item" ? "itm_a" : "17"}]]`)),
      "[[action:format item:a]]", "[[action:call tel:+15551234567]]", "[[action:call item:tel:+1555]]", "[[action:navigate item:a extra]]", "[[action:toString item:a]]",
    ];
    for (const token of tokens) {
      const sharedBlock = shared.parseBlocks(token).blocks[0];
      const local = readBlock(sharedBlock ?? JSON.parse(JSON.stringify({ type: token.slice(2, token.indexOf(":")), id: token.slice(token.indexOf(":") + 1, -2) })));
      expect(Boolean(local) === Boolean(sharedBlock), token).toBe(true);
      if (sharedBlock && local) {
        expect(local).toEqual(sharedBlock);
        const link = linkOf(local.type === "action" ? local.target : local);
        const place = link ? hrefFor(link) : null;
        const sharedHash = shared.hashFor(sharedBlock);
        // The address the relay writes and the address the page reads are the same text, for a plain target.
        expect(place).toBe(sharedHash);
      }
    }
  });

  // `at`: where the token stood. The two registries hold the same accept/reject list for it (tests/chat-blocks.test.js).
  it("`at` is one optional key, read the way the shared registry reads it: a valid one is kept, a bad one leaves the block without it", () => {
    const base = { type: "item", id: "a" };
    const action = { type: "action", action: "navigate", id: "a", target: { type: "item", id: "a" } };
    for (const at of [0, 12, 5e6, undefined, -1, 1.5, "3", NaN, Infinity, 1e99, Number.MAX_SAFE_INTEGER + 2, null, {}, [], true]) {
      for (const block of [base, action]) {
        const sent = { ...block, at, html: "<b>" };
        const local = readBlock(sent);
        expect(local, String(at)).toEqual(shared.canonicalBlock(sent));
        expect(local).not.toBeNull();
        expect(Object.keys(local!)).not.toContain("html");
      }
    }
    expect(readBlock({ ...action, target: { ...action.target, at: 4 } })).toEqual(action);
    expect(readBlock({ type: "item", id: "<b>", at: 3 })).toBeNull();
  });

  it("a block is read once, whatever its `at`; the first position wins", () => {
    expect(readBlocks([{ type: "item", id: "a", at: 2 }, { type: "item", id: "a", at: 9 }], "companion")).toEqual([{ type: "item", id: "a", at: 2 }]);
  });

  it("the action table is the shared one", () => {
    expect(Object.fromEntries(Object.entries(ACTIONS).map(([k, v]) => [k, [...v]]))).toEqual(shared.ACTIONS);
  });

  it("drops a block a response could invent: wrong types, wrong pairings, prototype names, extra shapes", () => {
    for (const bad of [null, "x", 3, [], {}, { type: "item" }, { type: "item", id: 7 }, { type: "item", id: "<b>" }, { type: "link", id: "https://evil.test" },
      { type: "constructor", id: "a" }, { type: "action", action: "call", id: "a", target: { type: "day", id: "2026-12-03" } },
      { type: "action", action: "format", id: "a", target: { type: "item", id: "a" } }, { type: "action", action: "call", id: "a", target: null },
      { type: "action", action: "__proto__", id: "a", target: { type: "item", id: "a" } }]) {
      expect(readBlock(bad)).toBeNull();
    }
  });

  it("only a companion row has blocks", () => {
    const blocks = [{ type: "item", id: "itm_a" }];
    expect(readBlocks(blocks, "companion")).toHaveLength(1);
    expect(readBlocks(blocks, "member")).toEqual([]);
    expect(readBlocks(blocks, "system")).toEqual([]);
  });
});

describe("resolveAction: built from the viewer's own data (AC-29, AC-30, AC-31)", () => {
  it("navigate uses the trip's navigation app for an item with a Go chip, and not for a free evening", () => {
    const google = resolveAction(act("navigate", "item", "coords"), data());
    expect(google).toMatchObject({ kind: "link", external: true });
    expect((google as { href: string }).href).toMatch(/^https:\/\/www\.google\.com\/maps\//);
    const waze = resolveAction(act("navigate", "item", "wazeq"), data({ navApp: "waze" }));
    expect((waze as { href: string }).href).toBe("https://waze.com/ul?ll=48.2,7.5&navigate=yes");
    expect(resolveAction(act("navigate", "item", "free"), data())).toBeNull();
  });

  it("navigate to an item exists only when the trip stores its place: a bare caption gets no button in either app (never a search on its name)", () => {
    for (const navApp of ["google", "waze"] as const) {
      for (const id of ["bare", "hotel1", "hotel_paris"]) expect(resolveAction(act("navigate", "item", id), data({ navApp })), `${id} ${navApp}`).toBeNull();
    }
  });

  it("navigate for Waze builds its target from what is stored: coordinates, an explicit address, the booking's link", () => {
    const hrefOf = (id: string, navApp: "google" | "waze") => (resolveAction(act("navigate", "item", id), data({ navApp })) as { href: string } | null)?.href;
    expect(hrefOf("coords", "waze")).toBe("https://waze.com/ul?ll=48.0794,7.3585&navigate=yes");
    expect(hrefOf("atpath", "waze")).toBe("https://waze.com/ul?ll=48.1,7.4&navigate=yes");
    expect(hrefOf("addr", "waze")).toBe("https://waze.com/ul?q=Rue%20du%20Vin%2012%20Colmar&navigate=yes");
    expect(hrefOf("withbooking", "waze")).toBe("https://maps.example/winery"); // no coordinates, no address: the stored link itself
    expect(hrefOf("withbooking", "google")).toBe("https://maps.example/winery");
  });

  it("navigate to a booking only when the booking stores a place; never a search made up from its name", () => {
    expect(resolveAction(act("navigate", "booking", "4"), data())).toMatchObject({ kind: "link", href: "https://maps.example/winery" });
    expect(resolveAction(act("navigate", "booking", "6"), data())).toBeNull();
  });

  it("navigate to a booking takes its first usable stored link: an unusable location_url does not hide a good place link", () => {
    const d = data({ bookings: [booking({ id: 8, type: "attraction", location_url: "data:text/html,x", place: { maps_url: "https://www.google.com/maps/@48.1,7.4,17z" } } as Booking & { id: number })] });
    const nav = resolveAction(act("navigate", "booking", "8"), d) as { href: string } | null;
    expect(nav?.href).toBe("https://www.google.com/maps/@48.1,7.4,17z");
  });

  it("a stored link with a username or password part is never a button (S8 review, L2)", () => {
    const d = data({ items: [item({ item_uid: "creds", location_url: "https://www.google.com@evil.example/maps/@1,2" })] });
    const nav = resolveAction(act("navigate", "item", "creds"), d) as { href: string } | null;
    expect(nav?.href ?? "").not.toContain("evil.example");
  });

  it("ride shows for coordinates in a stored link, in the path, in a Waze link, and for a stored link's own query text (AC-31)", () => {
    const urlOf = (id: string, type = "item") => (resolveAction(act("ride", type, id), data()) as { href: string } | null)?.href;
    expect(urlOf("coords")).toBe("https://m.uber.com/ul/?action=setPickup&pickup=my_location&dropoff%5Blatitude%5D=48.0794&dropoff%5Blongitude%5D=7.3585&dropoff%5Bnickname%5D=Old+town+walk");
    expect(urlOf("atpath")).toContain("dropoff%5Blatitude%5D=48.1");
    expect(urlOf("wazeq")).toContain("dropoff%5Blongitude%5D=7.5");
    expect(urlOf("addr")).toContain("dropoff%5Bformatted_address%5D=Rue+du+Vin+12+Colmar");
    expect(urlOf("5", "booking")).toContain("dropoff%5Blatitude%5D=48.07");
  });

  it("ride does NOT show without a stored address: a bare item, a link derived from the title, a booking with no place, a free evening", () => {
    for (const id of ["bare", "derived", "derived_waze", "free", "hotelbooking_missing"]) expect(resolveAction(act("ride", "item", id), data())).toBeNull();
    expect(resolveAction(act("ride", "booking", "6"), data())).toBeNull();
    // A derived place link counts for coordinates it carries, never for its search text.
    expect(resolveAction(act("ride", "item", "hotelbooking"), data())).toBeNull();
  });

  it("the ride link is https and carries only the encoded destination and the plan's own name", () => {
    const href = rideUrl({ address: "x&dropoff[latitude]=1\"><script>" }, "Name <b>");
    expect(href.startsWith("https://m.uber.com/ul/?")).toBe(true);
    expect(new URL(href).searchParams.get("dropoff[formatted_address]")).toBe("x&dropoff[latitude]=1\"><script>");
    expect(new URL(href).searchParams.get("dropoff[latitude]")).toBeNull();
    expect(href).not.toMatch(/[<>"]/);
  });

  it("call shows only for a stay that has a stored phone, as tel: with digits only (AC-31)", () => {
    expect(resolveAction(act("call", "item", "hotel1"), data())).toEqual({ kind: "link", label: "Call", href: "tel:+33389416032", external: false });
    expect(resolveAction(act("call", "booking", "5"), data())).toMatchObject({ href: "tel:+33389416032" });
    expect(resolveAction(act("call", "item", "hotelbooking"), data())).toMatchObject({ href: "tel:+33389416032" }); // an item with a hotel booking maps to its phase's stay
    for (const [type, id] of [["item", "hotel_paris"], ["item", "hotel_odd"], ["item", "bare"], ["item", "withbooking"], ["booking", "7"], ["booking", "6"], ["booking", "4"]]) {
      expect(resolveAction(act("call", type, id), data()), `${type}:${id}`).toBeNull();
    }
  });

  it("telUrl takes a stored phone and nothing else", () => {
    expect(telUrl("+1 (555) 123-4567")).toBe("tel:+15551234567");
    expect(telUrl("03.89.41.60.32")).toBe("tel:0389416032");
    for (const bad of ["javascript:alert(1)", "tel:+1555", "+1555 call me", "12", "+", "1".repeat(20), "555;ext=1", "<b>5551234</b>", "", null, undefined, 5555555]) expect(telUrl(bad)).toBeNull();
  });

  it("open_booking and open_confirmation use the viewer's own booking; no confirmation file, no button", () => {
    expect(resolveAction(act("open_booking", "booking", "4"), data())).toMatchObject({ kind: "place", link: { kind: "booking", id: 4 } });
    expect(resolveAction(act("open_booking", "item", "withbooking"), data())).toMatchObject({ kind: "place", link: { kind: "booking", id: 4 } });
    expect(resolveAction(act("open_booking", "item", "bare"), data())).toBeNull();
    expect(resolveAction(act("open_confirmation", "booking", "4"), data())).toEqual({ kind: "document", label: "Confirmation", url: "/api/bookings/confirmation/winery.pdf", filename: "winery.pdf" });
    expect(resolveAction(act("open_confirmation", "item", "withbooking"), data())).toMatchObject({ kind: "document", filename: "winery.pdf" });
    expect(resolveAction(act("open_confirmation", "booking", "6"), data())).toBeNull();
  });

  it("show_day opens the day the viewer can read, or the day of an item", () => {
    expect(resolveAction(act("show_day", "day", "2026-12-03"), data())).toMatchObject({ kind: "place", link: { kind: "day", date: "2026-12-03" } });
    expect(resolveAction(act("show_day", "day", "2026-12-25"), data())).toBeNull();
    expect(resolveAction(act("show_day", "item", "coords"), data())).toMatchObject({ link: { kind: "day", date: "2026-12-03" } });
  });

  it("an id the viewer's data does not contain resolves to nothing, for every action (AC-30)", () => {
    for (const action of Object.keys(ACTIONS)) {
      for (const type of ACTIONS[action as keyof typeof ACTIONS].filter((t) => t !== "place")) { // a place carries its own text, not an id the data holds
        const id = type === "day" ? "2027-01-01" : type === "item" ? "not_in_my_plan" : "999";
        expect(resolveAction(act(action, type, id), data()), `${action} ${type}`).toBeNull();
      }
    }
    expect(resolveAction(act("call", "item", "hotel1"), data({ items: [], bookings: [] }))).toBeNull(); // data not loaded yet
  });

  it("an action the registry does not list resolves to nothing", () => {
    expect(resolveAction({ type: "action", action: "format_disk", id: "coords", target: { type: "item", id: "coords" } } as unknown as ChatBlock, data())).toBeNull();
    expect(resolveAction({ type: "item", id: "coords" }, data())).toBeNull();
  });

  it("Hebrew labels", () => {
    expect(resolveAction(act("navigate", "item", "coords"), data({ lang: "he" }))).toMatchObject({ label: "ניווט" });
    expect(resolveAction(act("call", "item", "hotel1"), data({ lang: "he" }))).toMatchObject({ label: "התקשרות" });
  });
});

describe("navigate to a place the trip does not store", () => {
  const ID = "Carrefour%20Colmar%20Houssen%2C%20ZAC%20du%20Buhlfeld";
  const block = (id: string) => ({ type: "action", action: "navigate", id, target: { type: "place", id } });
  it("opens a search for its text in the viewer's own navigation app", () => {
    const google = resolveAction(readBlock(block(ID))!, data({ navApp: "google" }));
    expect(google).toMatchObject({ kind: "link", external: true, href: `https://www.google.com/maps/search/?api=1&query=${ID}` });
    const waze = resolveAction(readBlock(block(ID))!, data({ navApp: "waze" }));
    expect(waze).toMatchObject({ kind: "link", href: `https://waze.com/ul?q=${ID}&navigate=yes` });
  });
  it("is refused for markup, control characters, other actions, and as a card of its own", () => {
    for (const id of ["%3Cscript%3E", "a%00b", "a%E2%80%AEb", "%E0%A4%A", "x"]) expect(readBlock(block(id))).toBeNull();
    expect(readBlock({ type: "action", action: "ride", id: ID, target: { type: "place", id: ID } })).toBeNull();
    expect(readBlock({ type: "place", id: ID })).toBeNull();
  });
});

describe("placeBlocks: where each block is drawn in its message", () => {
  const card = (id: string, at?: number): ChatBlock => ({ type: "item", id, ...(at === undefined ? {} : { at }) });
  const nav = (id: string, at?: number): ChatBlock => ({ type: "action", action: "navigate", id, target: { type: "item", id }, ...(at === undefined ? {} : { at }) } as ChatBlock);
  const two = "Cafe Lumiere is cosy.\n\nBistro Aurore has fine soup.";

  it("two places: each place's blocks go under its own text, in their order, and the last text keeps its blocks too", () => {
    const placed = placeBlocks(two, [card("a", 22), nav("a", 23), card("b", two.length), nav("b", two.length)]);
    expect(placed).toEqual({
      segments: [{ text: "Cafe Lumiere is cosy.", blocks: [card("a", 22), nav("a", 23)] }, { text: "Bistro Aurore has fine soup.", blocks: [card("b", two.length), nav("b", two.length)] }],
      tail: [],
    });
  });

  it("a position in the middle of a line is moved to the end of that line, so a button never lands inside a sentence", () => {
    const text = "First line has Cafe A in it.\nSecond line has Cafe B in it.";
    const placed = placeBlocks(text, [card("a", 10), card("b", 40)])!;
    expect(placed.segments.map((s) => s.text)).toEqual(["First line has Cafe A in it.", "Second line has Cafe B in it."]);
    expect(placed.segments.map((s) => s.blocks.map((b) => b.id))).toEqual([["a"], ["b"]]);
  });

  it("a token that stood at the start of a line belongs to the text above it; one at the very start belongs to the first line", () => {
    const text = "Alpha spot.\n\nBeta spot.";
    expect(placeBlocks(text, [card("a", 12), card("b", text.length)])!.segments.map((s) => s.text)).toEqual(["Alpha spot.", "Beta spot."]);
    const lead = placeBlocks("Alpha spot.\nBeta spot.", [card("a", 0), card("b", 21)])!;
    expect(lead.segments.map((s) => [s.text, s.blocks.map((b) => b.id)])).toEqual([["Alpha spot.", ["a"]], ["Beta spot.", ["b"]]]);
  });

  it("one place, or every block landing in the same spot, or no `at` at all: nothing is moved (null), as before", () => {
    expect(placeBlocks(two, [card("a", two.length), nav("a", two.length)])).toBeNull();
    expect(placeBlocks("One line only, two cafes.", [card("a", 5), card("b", 8)])).toBeNull(); // both snap to the line's end
    expect(placeBlocks(two, [card("a"), nav("a")])).toBeNull();
    expect(placeBlocks(two, [])).toBeNull();
    expect(placeBlocks("", [card("a", 0), card("b", 0)])).toBeNull();
  });

  it("a block with no usable `at` (old row, bad value, past the text) is drawn after the text, after the placed ones", () => {
    const placed = placeBlocks(two, [card("a", 22), card("b", two.length), card("old"), card("far", 9999)])!;
    expect(placed.segments.map((s) => s.blocks.map((b) => b.id))).toEqual([["a"], ["b"]]);
    expect(placed.tail.map((b) => b.id)).toEqual(["old", "far"]);
  });

  it("offsets that run backwards are still drawn by position; blocks at one position keep the order they came in", () => {
    const placed = placeBlocks(two, [card("late", two.length), card("early", 22), nav("early", 22)])!;
    expect(placed.segments.map((s) => s.blocks.map((b) => b.id))).toEqual([["early", "early"], ["late"]]);
    expect(placed.segments[0].blocks.map((b) => b.type)).toEqual(["item", "action"]);
  });

  it("segment text never starts or ends with the blank lines it was cut at, and no segment is empty of both text and blocks", () => {
    const text = "Alpha spot.\n\n\nBeta spot.\n";
    const placed = placeBlocks(text, [card("a", 12), card("b", 5), card("c", text.length)])!;
    for (const seg of placed.segments) expect(seg.text).toBe(seg.text.replace(/^\s*\n|\n\s*$/g, ""));
    expect(placed.segments.every((s) => s.text !== "" || s.blocks.length > 0)).toBe(true);
  });

  it("every block of the input comes out exactly once", () => {
    const blocks = [card("a", 22), nav("a", 23), card("b", two.length), card("c"), card("d", 9999)];
    const placed = placeBlocks(two, blocks)!;
    expect([...placed.segments.flatMap((s) => s.blocks), ...placed.tail].map((b) => JSON.stringify(b)).sort()).toEqual(blocks.map((b) => JSON.stringify(b)).sort());
  });
});
