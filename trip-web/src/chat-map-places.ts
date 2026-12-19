// What the map card knows about each place beyond the payload (docs/specs/sprint-10/879-chat-interactive-map.md, section 5).
//
// The payload gives a name, an address and a position. Everything else comes from the VIEWER's own data, matched in the browser: a place
// that is a plan item of this trip gets "In the plan" and the plan's own words, and the family's rating of its venue. The relay never
// copies trip data into a message. Pure: no DOM, no React.
import type { ChatMapPlace } from "./api";
import { itemName, type ChatData } from "./chat-actions";
import { coordinatesFromLocationUrl } from "./nav-links";
import { venueForItem } from "./activity-rsvp";

export type PlaceDetails = {
  /** The plan item this place is, when the trip's plan holds it. */
  itemUid?: string;
  /** The plan item's own text in the viewer's language, and when. */
  planText?: string;
  planWhen?: { date?: string; time?: string };
  /** The family's rating of the venue: the average of what members gave, and how many gave one. */
  rating?: { average: number; count: number };
  venueId?: string;
};

export type Ratings = Record<string, Record<string, number>> | undefined;

/** Metres between two points (haversine). */
export function distanceMeters(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = (degrees: number) => (degrees * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** A name for comparing: lower case, no accents, no punctuation, one space between words. */
export function normalizeName(value: string | null | undefined): string {
  return (value || "").normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** Two names are the same place when one holds the other (4 characters at least) or they are equal. */
function sameName(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 4 && ` ${long} `.includes(` ${short} `);
}

const NOT_A_PLACE = new Set(["free_time", "task", "note"]);
const NEAR_METERS = 40; // the same spot, whatever it is called
const NEAR_NAMED_METERS = 2000; // the same name, within the town

/** The plan item this place is, by name and by position; null when nothing in the plan is it. A name alone matches only an item with no position. */
export function matchItem(place: ChatMapPlace, data: Pick<ChatData, "items">) {
  const name = normalizeName(place.name);
  let best: { item: ChatData["items"][number]; score: number } | null = null;
  for (const item of data.items) {
    if (NOT_A_PLACE.has(item.item_type || "")) continue;
    const at = coordinatesFromLocationUrl(item.location_url || item.waze_url || item.booking?.location_url || item.booking?.place?.maps_url);
    const meters = at ? distanceMeters(place, at) : null;
    const named = [item.text_en, item.text_he, item.booking?.name].some((title) => sameName(name, normalizeName(title)));
    let score = 0;
    if (named && (meters === null || meters <= NEAR_NAMED_METERS)) score = meters === null ? 2 : 3 - Math.min(1, meters / NEAR_NAMED_METERS) * 0.9;
    else if (meters !== null && meters <= NEAR_METERS) score = 1;
    if (score > (best?.score ?? 0)) best = { item, score };
  }
  return best?.item ?? null;
}

/** The family's rating of a venue: the average of the members' stars, to one decimal, and how many gave one. Null when nobody has. */
export function familyRating(venueId: string | undefined, ratings: Ratings): { average: number; count: number } | null {
  if (!venueId || !ratings) return null;
  const given = Object.values(ratings[venueId] ?? {}).filter((value) => typeof value === "number" && value >= 1 && value <= 5);
  if (!given.length) return null;
  return { average: Math.round((given.reduce((sum, value) => sum + value, 0) / given.length) * 10) / 10, count: given.length };
}

/** Everything the viewer's own data adds to one place. Empty when it knows nothing: nothing is invented. */
export function detailsFor(place: ChatMapPlace, data: ChatData, ratings: Ratings): PlaceDetails {
  const item = matchItem(place, data);
  const out: PlaceDetails = {};
  if (item) {
    out.itemUid = item.item_uid;
    const text = itemName(item, data.lang).trim();
    if (text) out.planText = text;
    if (item.date || item.time) out.planWhen = { ...(item.date ? { date: item.date } : {}), ...(item.time ? { time: item.time } : {}) };
  }
  const venue = item ? venueForItem(item, data.config) : undefined;
  if (venue?.id) {
    out.venueId = venue.id;
    const rating = familyRating(venue.id, ratings);
    if (rating) out.rating = rating;
  }
  return out;
}

/**
 * The line under a place's name: where it is, in a few words. The geocoder's label is a full postal chain
 * ("Wat Arun, 158, Thanon Wang Doem, Bangkok Yai, Bangkok, 10600, Thailand"), too long for a card and mostly noise. Keep the first
 * parts that name a place: drop the part that repeats the name, anything that is mostly digits (house numbers, postcodes), and the
 * country at the end, then take up to three.
 */
export function shortPlaceLine(name: string, address: string | undefined): string {
  if (!address) return "";
  const parts = address.split(",").map((part) => part.trim()).filter(Boolean);
  const mine = normalizeName(name);
  const kept = parts.filter((part, index) => {
    if (normalizeName(part) === mine) return false;
    if ((part.match(/\d/g) ?? []).length * 2 >= part.length) return false;
    return !(index === parts.length - 1 && parts.length > 2);
  });
  return kept.slice(0, 3).join(", ");
}
