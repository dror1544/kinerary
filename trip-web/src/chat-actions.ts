// The blocks of a companion message and what each action may do (docs/specs/sprint-9/x-web-group-chat.md, slice S8; AC-28..AC-31).
//
// The companion writes id-only tokens; the site lifts them into `blocks` (shared/chat-blocks.js, server/trip-chat.js). This file is
// the browser's half and it trusts none of it:
//
//   - `readBlock` re-validates every block with the site's own address rules (deep-link.ts `isValidDeepLink`), so an id that
//     could not be written into an address is not a block, whatever a response carried.
//   - The action registry is CLOSED (`ACTIONS`). An action it does not list, aimed at a target it does not allow, resolves to
//     nothing. Nothing here reads a URL, a phone number, a scheme or markup from a message: a link is built from the VIEWER's own
//     data (the itinerary, the bookings and the config the page already holds), through the helpers that already guard each kind
//     (`navUrlFor`, `safeExternalUrl`, `safeFileUrl`), and a `tel:` link is built from a stored phone and no other string.
//   - A block whose target the viewer's data does not contain resolves to nothing (AC-30), and so does an action that has nothing
//     to act with: `ride` without a stored address, `call` without a stored phone (AC-31).
//
// Pure: no DOM, no React, so it can be tested against fixtures.
import { runtimeUrl, type Booking, type ItineraryDay, type ItineraryItem, type TripConfig } from "./api";
import { isValidDeepLink, type DeepLink } from "./deep-link";
import { safeExternalUrl } from "./external-url";
import { addressFromLocationUrl, coordinatesFromLocationUrl, hasGoChip, navUrlFor, type NavApp, type NavItem } from "./nav-links";

type Lang = "he" | "en";
const copy = (lang: Lang, en: string, he: string) => (lang === "he" ? he : en);

export const MAX_BLOCKS = 8;

export type TargetType = "day" | "item" | "booking" | "place";
export type ChatAction = "navigate" | "ride" | "call" | "open_booking" | "open_confirmation" | "show_day";

/** `at`: the offset (UTF-16 units) in the message's text where the token stood. Optional, and only ever a hint for where to draw the block. */
export type ChatBlock =
  | { type: TargetType; id: string; at?: number }
  | { type: "action"; action: ChatAction; id: string; target: { type: TargetType; id: string }; at?: number };

/** The closed registry: each action and the kinds of target it may be aimed at (the same table as shared/chat-blocks.js). */
export const ACTIONS: Readonly<Record<ChatAction, readonly TargetType[]>> = Object.freeze({
  navigate: ["item", "booking", "place"],
  ride: ["item", "booking"],
  call: ["item", "booking"],
  open_booking: ["booking", "item"],
  open_confirmation: ["booking", "item"],
  show_day: ["day", "item"],
});

const TARGET_TYPES: readonly string[] = ["day", "item", "booking", "place"];
const own = (table: object, key: unknown): key is string => typeof key === "string" && Object.prototype.hasOwnProperty.call(table, key);

/**
 * The text a `place` id stands for: percent-encoded name and address of a place the trip does not store, decoded strictly, 2 to 90
 * characters, no control, format or bidi characters and no markup (the same test as shared/chat-blocks.js `placeText`).
 */
const encodePlace = (text: string) => encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
export function placeText(id: string): string | null {
  if (!/^[A-Za-z0-9%._~-]{1,200}$/.test(id)) return null;
  let text: string;
  try { text = decodeURIComponent(id); } catch { return null; }
  if (/[\p{C}\p{Zl}\p{Zp}<>]/u.test(text)) return null;
  text = text.replace(/\s+/g, " ").trim();
  const length = [...text].length;
  return length >= 2 && length <= 90 ? text : null;
}

/** The address of a target, or null when its id is not one the site's addresses accept. */
export function linkOf(target: { type: string; id: string }): DeepLink | null {
  let link: DeepLink;
  switch (target.type) {
    case "day": link = { kind: "day", date: target.id }; break;
    case "item": link = { kind: "item", uid: target.id }; break;
    case "booking": link = { kind: "booking", id: /^[1-9]\d{0,8}$/.test(target.id) ? Number(target.id) : 0 }; break;
    default: return null;
  }
  return isValidDeepLink(link) ? link : null;
}

function readTarget(raw: unknown): { type: TargetType; id: string } | null {
  if (!raw || typeof raw !== "object") return null;
  const { type, id } = raw as Record<string, unknown>;
  if (typeof type !== "string" || !TARGET_TYPES.includes(type) || typeof id !== "string") return null;
  if (type === "place") return placeText(id) ? { type: "place", id } : null;
  return linkOf({ type, id }) ? { type: type as TargetType, id } : null;
}

/** A usable `at`: a safe integer, zero or more (the same test as shared/chat-blocks.js). Where it falls in the text is `placeBlocks`'s to check. */
const validAt = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** One block as the server sends it, or null: anything outside the closed registry is not drawn. A bad `at` is left off; the block stays. */
export function readBlock(raw: unknown): ChatBlock | null {
  if (!raw || typeof raw !== "object") return null;
  const block = raw as Record<string, unknown>;
  const at = validAt(block.at) ? { at: block.at } : {};
  if (block.type === "action") {
    const target = readTarget(block.target);
    if (!target || !own(ACTIONS, block.action) || !ACTIONS[block.action as ChatAction].includes(target.type)) return null;
    return { type: "action", action: block.action as ChatAction, id: target.id, target, ...at };
  }
  const target = readTarget(block);
  return target && target.type !== "place" ? { type: target.type, id: target.id, ...at } : null; // a place is only ever the target of an action
}

/** What makes two blocks the same block: everything but where in the text each stood. */
const identity = (block: ChatBlock): string => JSON.stringify({ ...block, at: undefined });

/** The blocks of a companion row, at most MAX_BLOCKS, each once (the first position wins). A row that is not the companion's has none (a member cannot make a card). */
export function readBlocks(raw: unknown, authorKind: string): ChatBlock[] {
  if (authorKind !== "companion" || !Array.isArray(raw)) return [];
  const out: ChatBlock[] = [];
  for (const entry of raw) {
    const block = readBlock(entry);
    if (block && !out.some((other) => identity(other) === identity(block))) out.push(block);
    if (out.length >= MAX_BLOCKS) break;
  }
  return out;
}

// ── where each block is drawn ───────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Where a token stood (`at`, an offset into `text`) as the place a block is drawn: the end of a line, so a button never lands inside
 * a sentence. A token with text before it on its line belongs to that line; one that began a line belongs to the text above it (the
 * companion is told to write a place's tokens on the line after the place); one with nothing above it belongs to the first line.
 */
function snapOffset(text: string, at: number): number {
  const lineStart = at === 0 ? 0 : text.lastIndexOf("\n", at - 1) + 1;
  const endOfLine = (from: number) => { const nl = text.indexOf("\n", from); return nl < 0 ? text.length : nl; };
  if (/\S/.test(text.slice(lineStart, at))) return endOfLine(at);
  const above = text.slice(0, lineStart).trimEnd().length;
  if (above > 0) return above;
  const first = text.slice(at).search(/\S/);
  return first < 0 ? text.length : endOfLine(at + first);
}

/** The blank lines at either end of a stretch of text taken away, so a cut leaves no empty line at the edge of a paragraph. */
const trimBlankLines = (text: string) => text.replace(/^(?:[ \t]*\n)+/, "").replace(/(?:\n[ \t]*)+$/, "");

export type PlacedSegment = { text: string; blocks: ChatBlock[] };

/**
 * A message's text cut where its blocks belong, each stretch followed by its own blocks (in the order they arrived), and then the
 * blocks that have no usable position (an old row, a bad value, one past the text), which are drawn after the text as they always
 * were. Null when nothing would move: no block has a position, or they all land in one spot (one place, or one line); the message
 * is then drawn text first and every block after it, exactly as before.
 */
export function placeBlocks(text: string, blocks: ChatBlock[]): { segments: PlacedSegment[]; tail: ChatBlock[] } | null {
  const spots = blocks.map((block) => (block.at !== undefined && validAt(block.at) && block.at <= text.length ? snapOffset(text, block.at) : null));
  const cuts = [...new Set(spots.filter((spot): spot is number => spot !== null))].sort((a, b) => a - b);
  if (cuts.length < 2) return null;
  const segments: PlacedSegment[] = [];
  let from = 0;
  for (const cut of cuts) {
    segments.push({ text: trimBlankLines(text.slice(from, cut)), blocks: blocks.filter((_, i) => spots[i] === cut) });
    from = cut;
  }
  const rest = trimBlankLines(text.slice(from));
  if (rest.trim()) segments.push({ text: rest, blocks: [] });
  return { segments, tail: blocks.filter((_, i) => spots[i] === null) };
}

// ── the viewer's own data ───────────────────────────────────────────────────────────────────────────────────────────────────

export type ChatData = {
  items: ItineraryItem[];
  days: ItineraryDay[];
  bookings: Booking[];
  config?: TripConfig;
  navApp: NavApp;
  lang: Lang;
};

export const findItem = (data: ChatData, uid: string) => data.items.find((item) => item.item_uid === uid);
export const findBooking = (data: ChatData, id: string) => data.bookings.find((booking) => String(booking.id) === id);

/** A day the viewer can read: the plan has a day for it, or an item on it. */
export function dayIsReadable(data: ChatData, date: string): boolean {
  return data.days.some((day) => day.date === date) || data.items.some((item) => item.date === date);
}

// ── links to a place the map card shows (docs/specs/sprint-10/879-chat-interactive-map.md) ────────────────────────────────────────
// Built from COORDINATES, never from a string the payload carried: a number is the only thing a place contributes to an address, and
// each is checked to be a real latitude and longitude, printed with a fixed precision.

const coordinate = (value: number) => value.toFixed(6);
const okLatLng = (place: { lat: number; lng: number }) => Number.isFinite(place.lat) && Number.isFinite(place.lng) && Math.abs(place.lat) <= 90 && Math.abs(place.lng) <= 180;

/** Navigate to one place, in the viewer's own navigation app. Null for coordinates that are not a place on Earth. */
export function placeNavUrl(place: { lat: number; lng: number }, app: NavApp): string | null {
  if (!okLatLng(place)) return null;
  const ll = `${coordinate(place.lat)},${coordinate(place.lng)}`;
  return safeExternalUrl(app === "waze"
    ? `https://waze.com/ul?ll=${encodeURIComponent(ll)}&navigate=yes`
    : `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(ll)}`) || null;
}

/** The whole route in the viewer's navigation app: Google Maps takes every stop; Waze has no stops, so it starts at the first place. */
export function routeNavUrl(places: ReadonlyArray<{ lat: number; lng: number }>, app: NavApp): string | null {
  const valid = places.filter(okLatLng);
  if (!valid.length || valid.length !== places.length) return null;
  if (app === "waze" || valid.length === 1) return placeNavUrl(valid[0]!, app);
  const ll = (place: { lat: number; lng: number }) => `${coordinate(place.lat)},${coordinate(place.lng)}`;
  const last = valid[valid.length - 1]!;
  const stops = valid.slice(0, -1);
  const url = new URL("https://www.google.com/maps/dir/");
  url.searchParams.set("api", "1");
  url.searchParams.set("origin", ll(stops[0]!));
  url.searchParams.set("destination", ll(last));
  if (stops.length > 1) url.searchParams.set("waypoints", stops.slice(1).map(ll).join("|"));
  return safeExternalUrl(url.toString()) || null;
}

const bilingual = (value: unknown, lang: Lang): string => {
  if (!value) return "";
  if (typeof value === "string") return value;
  const record = value as Record<string, string | undefined>;
  return record[lang] || record.en || record.he || "";
};

export const itemName = (item: ItineraryItem, lang: Lang) => (lang === "he" ? item.text_he || item.text_en || "" : item.text_en || item.text_he || "");

function phaseOf(data: ChatData, phaseId: string | null | undefined) {
  return phaseId ? data.config?.phases?.find((phase) => phase.id === phaseId) : undefined;
}

// ── the stored address and phone ────────────────────────────────────────────────────────────────────────────────────────────

type Destination = { lat: number; lng: number } | { address: string };

/**
 * Where the trip itself says a target is: coordinates from a stored link (`location_url`, `waze_url`, a booking's `place`), else
 * the text of a stored link's `query=`. A link that was DERIVED from the title at serve time (`location_derived`, `place.derived`)
 * still counts for its coordinates but never for its text, and no title search is ever built from an item (nav-links.ts builds none).
 */
function destinationOf(target: { item?: ItineraryItem; booking?: Booking }): Destination | null {
  const links: Array<{ url: string | null | undefined; derived: boolean }> = [];
  const { item, booking } = target;
  // `location_derived` means the server filled the item's links in at serve time (server/hotel-place.js: a search for the hotel's
  // name when nobody stored a place), and it fills the Waze link in the same breath: both are then derived, for text purposes.
  // A place's Waze link is derived whenever its maps link may be (the server does not say which of the two it searched for).
  if (item) {
    const derived = item.location_derived === true;
    links.push({ url: item.location_url, derived }, { url: item.waze_url, derived });
    if (item.booking) links.push({ url: item.booking.location_url, derived: false }, { url: item.booking.place?.maps_url, derived: item.booking.place?.derived === true },
      { url: item.booking.place?.waze_url, derived: true });
  }
  if (booking) {
    links.push({ url: booking.location_url, derived: false }, { url: booking.place?.maps_url, derived: booking.place?.derived === true },
      { url: booking.place?.waze_url, derived: true });
  }
  for (const { url } of links) {
    const coordinates = coordinatesFromLocationUrl(safeExternalUrl(url));
    if (coordinates) return coordinates;
  }
  for (const { url, derived } of links) {
    if (derived) continue;
    const address = addressFromLocationUrl(url);
    if (address) return { address };
  }
  return null;
}

/**
 * Uber's documented universal link (https://developer.uber.com/docs/riders/ride-requests/tutorials/deep-links/introduction):
 * the app opens with the rider's own position as pickup and this place as the drop-off. Built with URLSearchParams, so every value
 * is encoded; the nickname is the place's name from the trip's own plan.
 */
export function rideUrl(destination: Destination, nickname: string): string {
  const url = new URL("https://m.uber.com/ul/");
  url.searchParams.set("action", "setPickup");
  url.searchParams.set("pickup", "my_location");
  if ("lat" in destination) {
    url.searchParams.set("dropoff[latitude]", String(destination.lat));
    url.searchParams.set("dropoff[longitude]", String(destination.lng));
  } else {
    url.searchParams.set("dropoff[formatted_address]", destination.address);
  }
  if (nickname.trim()) url.searchParams.set("dropoff[nickname]", nickname.trim().slice(0, 80));
  return safeExternalUrl(url.toString());
}

/** A phone as a `tel:` link: digits with an optional leading +, nothing else. Anything that is not a phone is null. */
export function telUrl(phone: unknown): string | null {
  if (typeof phone !== "string") return null;
  const compact = phone.replace(/[\s().\- ‎‏]/g, "");
  return /^\+?\d{5,16}$/.test(compact) ? `tel:${compact}` : null;
}

/**
 * The stored phone of the stay a target maps to: the `accommodation.phone` of the stay's phase, for a hotel item or a hotel
 * booking. A plan item that is not a stay, a flight, an attraction: no phone. No phone is ever taken from a booking's text.
 */
function storedPhone(data: ChatData, target: { item?: ItineraryItem; booking?: Booking }): string | null {
  const { item, booking } = target;
  let phaseId: string | null | undefined;
  if (item && (item.item_type === "hotel" || item.booking?.type === "hotel")) phaseId = item.phase_id;
  else if (booking && booking.type === "hotel") phaseId = booking.phase;
  const phone = phaseOf(data, phaseId)?.accommodation?.phone;
  return telUrl(phone) ? (phone as string) : null;
}

// ── resolving an action against the viewer's data ───────────────────────────────────────────────────────────────────────────

export type ResolvedAction =
  | { kind: "link"; label: string; href: string; external: boolean }
  | { kind: "place"; label: string; link: DeepLink }
  | { kind: "document"; label: string; url: string; filename: string };

const LABELS: Record<ChatAction, [en: string, he: string]> = {
  navigate: ["Navigate", "ניווט"],
  ride: ["Ride", "הסעה"],
  call: ["Call", "התקשרות"],
  open_booking: ["Open booking", "פתיחת ההזמנה"],
  open_confirmation: ["Confirmation", "אישור"],
  show_day: ["Show the day", "הצגת היום"],
};
export const actionLabel = (action: ChatAction, lang: Lang) => copy(lang, ...LABELS[action]);

/** The confirmation file's authenticated address, as the Bookings page builds it. */
function confirmationOf(data: ChatData, target: { item?: ItineraryItem; booking?: Booking }): { url: string; filename: string } | null {
  const file = target.booking?.conf_file || target.item?.booking?.conf_file;
  if (!file) return null;
  return { url: runtimeUrl(`/api/bookings/confirmation/${encodeURIComponent(file)}`), filename: file };
}

/**
 * What an action button does, or null (nothing is drawn). Every URL it returns was built here from the viewer's data or is one of
 * the site's own addresses.
 */
export function resolveAction(block: ChatBlock, data: ChatData): ResolvedAction | null {
  if (block.type !== "action" || !own(ACTIONS, block.action)) return null;
  const { action, target } = block;
  if (!ACTIONS[action].includes(target.type)) return null;
  const label = actionLabel(action, data.lang);

  if (target.type === "place") {
    // A place the companion named that the trip does not store: a search for its text in the viewer's own navigation app.
    const text = action === "navigate" ? placeText(target.id) : null;
    if (!text) return null;
    const href = data.navApp === "waze"
      ? `https://waze.com/ul?q=${encodePlace(text)}&navigate=yes`
      : `https://www.google.com/maps/search/?api=1&query=${encodePlace(text)}`;
    return { kind: "link", label, href, external: true };
  }

  if (target.type === "day") {
    const link = linkOf(target);
    return action === "show_day" && link && dayIsReadable(data, target.id) ? { kind: "place", label, link } : null;
  }

  const item = target.type === "item" ? findItem(data, target.id) : undefined;
  const booking = target.type === "booking" ? findBooking(data, target.id) : undefined;
  if (!item && !booking) return null; // an id the viewer's data does not contain (AC-30)
  const known = { item, booking };

  switch (action) {
    case "navigate": {
      if (item) {
        // An item navigates only to a place the trip stores (hasGoChip): never a search made up from its name or its phase.
        if (!hasGoChip(item)) return null;
        const href = navUrlFor(item, data.navApp);
        return href ? { kind: "link", label, href, external: true } : null;
      }
      // A booking navigates only to a place it stores: its own link or its place's, never a search made up from its name.
      // The first stored link that is usable, so an unusable location_url does not hide a good place link (S8 review).
      const asItem: NavItem = { location_url: safeExternalUrl(booking!.location_url) || safeExternalUrl(booking!.place?.maps_url) || undefined, waze_url: booking!.place?.waze_url };
      if (!safeExternalUrl(asItem.location_url) && !safeExternalUrl(asItem.waze_url)) return null;
      const href = navUrlFor(asItem, data.navApp);
      return href ? { kind: "link", label, href, external: true } : null;
    }
    case "ride": {
      const destination = destinationOf(known);
      if (!destination) return null;
      const href = rideUrl(destination, item ? itemName(item, data.lang) : booking!.name);
      return href ? { kind: "link", label, href, external: true } : null;
    }
    case "call": {
      const phone = storedPhone(data, known);
      const href = phone ? telUrl(phone) : null;
      return href ? { kind: "link", label, href, external: false } : null;
    }
    case "open_booking": {
      const id = booking?.id ?? item?.booking?.id;
      const link = id === undefined ? null : linkOf({ type: "booking", id: String(id) });
      return link ? { kind: "place", label, link } : null;
    }
    case "open_confirmation": {
      const doc = confirmationOf(data, known);
      return doc ? { kind: "document", label, ...doc } : null;
    }
    case "show_day": {
      const date = item?.date;
      const link = date ? linkOf({ type: "day", id: date }) : null;
      return link ? { kind: "place", label, link } : null;
    }
    default:
      return null;
  }
}
