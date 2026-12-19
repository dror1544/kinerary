// The one Go / Waze link builder (video Release 1A, docs/specs/sprint-9/x-video-r1-site-look.md).
//
// The Today row, the Plan row, "Up next" and the chat's Navigate button ask here, so a place is navigated the
// same way wherever it is shown. The trip's navigation app (Google Maps or Waze) decides which of the two the
// Go chip opens, see `navUrlFor`.
//
// A link is built ONLY from a destination the trip itself stores: the item's `location_url` / `waze_url`, or its
// booking's `location_url` / place `waze_url`. An item's title and its phase's name are never a destination
// ("Lunch and a walk" + "Colmar" is not a place), so an item that stores none has no Go link at all
// (`hasDestination`, `hasGoChip`) rather than one that opens a search on its caption.
//
// Every URL passes `safeExternalUrl` (http and https only); a stored link is never trusted as written.
import { safeExternalUrl } from "./external-url";

// What a link needs from a plan item. Structural, so the Today row, a Plan row and a test
// fixture all qualify without importing the full item type.
export type NavItem = {
  item_type?: string | null;
  location_url?: string | null;
  waze_url?: string | null;
  booking?: { location_url?: string | null; place?: { waze_url?: string | null } | null } | null;
};

// Not a place: "Free evening" is not a destination, whatever it may carry.
const NOT_A_PLACE = new Set(["free_time", "task", "note"]);

/** The stored Google Maps link: the item's own, else its booking's. Null when neither is a usable http(s) link. */
function storedMapsLink(item: NavItem): string | null {
  return safeExternalUrl(item.location_url) || safeExternalUrl(item.booking?.location_url) || null;
}

/** True when the trip itself stores somewhere to go: a usable maps or Waze link on the item or on its booking. */
export function hasDestination(item: NavItem): boolean {
  return Boolean(storedMapsLink(item) || wazeUrlFor(item));
}

/** The Go chip exists for an item that is a place and stores a destination. Nothing is ever searched for in its place. */
export function hasGoChip(item: NavItem): boolean {
  return !NOT_A_PLACE.has(item.item_type || "") && hasDestination(item);
}

/** Google Maps: the item's stored link, else its booking's. Null when the trip stores none. */
export function mapUrlFor(item: NavItem): string | null {
  return storedMapsLink(item);
}

/** Waze, only when the item (or its booking's place) carries a Waze link of its own. */
export function wazeUrlFor(item: NavItem): string | null {
  return safeExternalUrl(item.waze_url) || safeExternalUrl(item.booking?.place?.waze_url) || null;
}

/** The trip's navigation app (`/api/settings` → `nav_app`). Anything unrecognised is Google Maps. */
export type NavApp = "google" | "waze";
export const normalizeNavApp = (value: unknown): NavApp => (value === "waze" ? "waze" : "google");

/**
 * The one Go target: the organizer's chosen app, or null when the item stores no destination (so it is non-null exactly
 * when `hasDestination`). Google opens the stored link, else the item's Waze link when that is all it stores. Waze opens the item's own Waze link; else, from the stored Google link, its coordinates (`ll=`), else its
 * explicit `query=` address (`q=`), else the stored Google link itself. Never a title, never a phase name.
 */
export function navUrlFor(item: NavItem, app: NavApp): string | null {
  // Google: the stored Google link; an item that stores only a Waze link opens that rather than nothing (it has a destination).
  if (app !== "waze") return mapUrlFor(item) || wazeUrlFor(item);
  const waze = wazeUrlFor(item);
  if (waze) return waze;
  const stored = storedMapsLink(item);
  if (!stored) return null;
  const coordinates = coordinatesFromLocationUrl(stored);
  if (coordinates) return safeExternalUrl(`https://waze.com/ul?ll=${coordinates.lat},${coordinates.lng}&navigate=yes`) || stored;
  const address = addressFromLocationUrl(stored);
  if (address) return safeExternalUrl(`https://waze.com/ul?q=${encodeURIComponent(address)}&navigate=yes`) || stored;
  return stored;
}

// ── What a stored map link says about WHERE (the chat's `ride` action; docs/specs/sprint-9/x-web-group-chat.md S8, AC-31) ──────
// A ride needs a destination the trip itself stores: coordinates in a link, or the explicit text of a link's `query=`. The
// title of a plan item is NOT an address, and nothing here ever reads a string a message carried.

function validCoordinates(lat: number, lng: number) {
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
}

/** `/@lat,lng` in the path, or `ll=` / `q=` / `query=` holding exactly "lat,lng". The one reading every screen uses. */
export function coordinatesFromLocationUrl(locationUrl: string | null | undefined) {
  if (!locationUrl) return null;
  try {
    const url = new URL(locationUrl);
    const fromPath = url.pathname.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
    const candidate = fromPath?.slice(1) || (url.searchParams.get("ll") || url.searchParams.get("q") || url.searchParams.get("query") || "").match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/)?.slice(1);
    if (!candidate) return null;
    const [lat, lng] = candidate.map(Number);
    return validCoordinates(lat!, lng!) ? { lat: lat!, lng: lng! } : null;
  } catch {
    return null;
  }
}

/** The text of a stored link's `query=` (or `q=`): a place the organizer or a booking named, bounded and without control characters. */
export function addressFromLocationUrl(locationUrl: string | null | undefined): string | null {
  const safe = safeExternalUrl(locationUrl);
  if (!safe) return null;
  try {
    const url = new URL(safe);
    // eslint-disable-next-line no-control-regex
    const raw = (url.searchParams.get("query") || url.searchParams.get("q") || "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
    if (!raw || raw.length > 200) return null;
    return coordinatesFromLocationUrl(safe) ? null : raw;
  } catch {
    return null;
  }
}
