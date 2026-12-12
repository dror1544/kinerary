// What the map card matches to the viewer's own plan (docs/specs/sprint-10/879-chat-interactive-map.md, section 5; AC-10).
import { describe, expect, it } from "vitest";
import type { ChatMapPlace } from "./api";
import { distanceMeters, familyRating, matchItem, normalizeName, shortPlaceLine } from "./chat-map-places";
import { item } from "./test/video-fixtures";

const place = (name: string, lat = 48.0801, lng = 7.359): ChatMapPlace => ({ n: 1, name, lat, lng });
const at = (lat: number, lng: number) => `https://www.google.com/maps/@${lat},${lng},17z`;

describe("matchItem: by name and by position, never by name alone across a country", () => {
  const cafe = item({ item_uid: "cafe", text_en: "Coffee at Café de la Poste", item_type: "meal", location_url: at(48.0801, 7.3591) });

  it("matches a plan item whose title holds the place's name, ignoring case, accents and punctuation, near it", () => {
    expect(matchItem(place("CAFE de la poste!"), { items: [cafe] })?.item_uid).toBe("cafe");
  });

  it("does not match the same name 400 km away", () => {
    expect(matchItem(place("Café de la Poste", 45.76, 4.83), { items: [cafe] })).toBeNull();
  });

  it("matches the same spot under a different name only when it is within 40 m", () => {
    const stop = item({ item_uid: "stop", text_en: "Lunch stop", item_type: "meal", location_url: at(48.0801, 7.359) });
    expect(matchItem(place("Winstub Brenner"), { items: [stop] })?.item_uid).toBe("stop");
    expect(matchItem(place("Winstub Brenner", 48.0811, 7.359), { items: [stop] })).toBeNull();
  });

  it("matches an item that stores no position by its name alone, and never a free-time or task row", () => {
    const bare = item({ item_uid: "bare", text_en: "Visit Maison Pfister", item_type: "activity" });
    expect(matchItem(place("Maison Pfister"), { items: [bare] })?.item_uid).toBe("bare");
    const free = item({ item_uid: "free", text_en: "Maison Pfister", item_type: "free_time" });
    expect(matchItem(place("Maison Pfister"), { items: [free] })).toBeNull();
  });

  it("a short name is not a substring of everything", () => {
    const other = item({ item_uid: "o", text_en: "Walk to the old town", item_type: "activity" });
    expect(matchItem(place("Old"), { items: [other] })).toBeNull();
    expect(matchItem(place(""), { items: [other] })).toBeNull();
  });

  it("prefers the closer of two items that carry the name", () => {
    const far = item({ item_uid: "far", text_en: "Café de la Poste", item_type: "meal", location_url: at(48.0901, 7.359) });
    expect(matchItem(place("Café de la Poste"), { items: [far, cafe] })?.item_uid).toBe("cafe");
  });
});

describe("familyRating", () => {
  it("is the average of the stars members gave to one decimal and how many gave one; nothing when nobody has", () => {
    expect(familyRating("v", { v: { a: 5, b: 4, c: 4 } })).toEqual({ average: 4.3, count: 3 });
    expect(familyRating("v", { v: {} })).toBeNull();
    expect(familyRating("v", {})).toBeNull();
    expect(familyRating(undefined, { v: { a: 5 } })).toBeNull();
    expect(familyRating("v", undefined)).toBeNull();
  });

  it("ignores a value that is not a rating", () => {
    expect(familyRating("v", { v: { a: 5, b: 0, c: 9, d: "x" as unknown as number } })).toEqual({ average: 5, count: 1 });
  });
});

describe("helpers", () => {
  it("normalizeName and distanceMeters", () => {
    expect(normalizeName("  Café  de-la Poste! ")).toBe("cafe de la poste");
    expect(Math.round(distanceMeters({ lat: 48, lng: 7 }, { lat: 48.001, lng: 7 }))).toBe(111);
  });
});

describe("shortPlaceLine: the caption says where, in a few words", () => {
  it("drops the repeated name, house numbers, the postcode and the country, and keeps up to three parts", () => {
    expect(shortPlaceLine("Wat Arun", "Wat Arun, 158, Thanon Wang Doem, Bangkok Yai, Bangkok, 10600, Thailand")).toBe("Thanon Wang Doem, Bangkok Yai, Bangkok");
    expect(shortPlaceLine("Petite Venise", "Petite Venise, Colmar, Haut-Rhin, Grand Est, France")).toBe("Colmar, Haut-Rhin, Grand Est");
  });
  it("keeps a two-part label whole, and says nothing when there is no label or nothing left", () => {
    expect(shortPlaceLine("Colmar", "Colmar, France")).toBe("France");
    expect(shortPlaceLine("A", undefined)).toBe("");
    expect(shortPlaceLine("A", "12, 68000")).toBe("");
  });
});
