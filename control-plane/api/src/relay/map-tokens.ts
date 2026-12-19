/**
 * The companion's map token, `[[map:map_<24 hex>]]`: the id `render_map` (companion-mcp.ts) returned for a picture it stored. The token
 * is never shown to anyone. On the trip's web chat the relay takes it out of the text and posts the stored picture as its own message
 * (web/outbound.ts); on Telegram and WhatsApp it is removed (connector.ts `withSiteLinks`) until those channels can carry the picture.
 *
 * The picture is looked up by (id, trip) and nothing else: a token naming another trip's map, a map that failed or is past its days,
 * and a made-up id all read as no picture. Nothing about a map ever comes from the text but its id.
 *
 * The places behind the pins (#879) are read the same way, by (id, trip) and the same guards, and posted with the picture: the trip's
 * site checks them again and serves them to the members of that trip's chat only.
 */
import type { MapPlace } from "../map-snapshot.js";

import { trimTrailingBlanks } from "./line-patterns.js";

/** The ids `render_map` makes. Markdown-escaped brackets or underscore (`\[\[map:map\_…\]\]`) are the same token: escaped, it must still never reach a chat as text. */
const MAP_TOKEN = /\\?\[\\?\[map:map\\?_([0-9a-f]{24})\\?\]\\?\]/g;
/** A token still being written at the end of a streamed message: it is removed until it is whole. */
const PARTIAL_AT_END = /\[(?:\[(?:m(?:a(?:p(?::(?:m(?:a(?:p(?:\\?(?:_[0-9a-f]{0,23})?)?)?)?)?)?)?)?)?)?$/;
/** At most this many pictures for one message: a reply that names more is a mistake, not a gallery. */
export const MAP_PICTURES_PER_MESSAGE = 2;

export type MapTokens = { text: string; ids: string[] };

/** `text` without its map tokens (and the blank lines they leave), and the ids it named, first seen first, at most two. */
export function extractMapTokens(text: string): MapTokens {
  if (!text.includes("[")) return { text, ids: [] };
  const ids: string[] = [];
  let out = text.replace(MAP_TOKEN, (_whole, hex: string) => {
    const id = `map_${hex}`;
    if (!ids.includes(id) && ids.length < MAP_PICTURES_PER_MESSAGE) ids.push(id);
    return "";
  });
  out = out.replace(PARTIAL_AT_END, (partial) => (partial.length >= 2 ? "" : partial));
  if (out === text) return { text, ids };
  // The blanks before each line break come off line by line: `/[ \t]+\n/g` was tried from every blank of a long run and scanned to its end each
  // time (5.4 s at 60 000 spaces, #893). The last line has no break after it and keeps its blanks, as the pattern left them.
  const lines = out.split("\n");
  const tidy = lines.map((line, i) => (i < lines.length - 1 ? trimTrailingBlanks(line) : line)).join("\n");
  return { text: tidy.replace(/\n{3,}/g, "\n\n").trim(), ids };
}

export interface MapStore {
  query<R = unknown>(sql: string, values: unknown[]): Promise<{ rows: R[] }>;
}

/** The stored picture of map `id`, only when it is this trip's, rendered, and not past its days. Anything else, or an error, is null. */
export async function storedMapPng(db: MapStore, tripId: string, id: string): Promise<Buffer | null> {
  if (!/^map_[0-9a-f]{24}$/.test(id)) return null;
  try {
    const result = await db.query<{ png: Buffer | null }>(
      "SELECT png FROM control_plane.map_snapshots WHERE id = $1 AND trip_id = $2 AND status = 'ok' AND png IS NOT NULL AND expires_at > now()",
      [id, tripId],
    );
    const png = result.rows[0]?.png;
    return Buffer.isBuffer(png) && png.length > 0 ? png : null;
  } catch {
    return null;
  }
}

/** The caps the site holds (`cleanMap` in server/trip-chat.js); a place over one of them is dropped here, not sent to be refused there. */
const PLACE_LIMITS = { places: 8, name: 90, address: 160 };
const text = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && [...v].length <= max && !/[\p{Cc}<>\u202A-\u202E\u2066-\u2069]/u.test(v);

/** The places of a stored map, rebuilt to the contract (only its keys), or null when anything is not as the producer made it. */
export function cleanStoredPlaces(raw: unknown): MapPlace[] | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > PLACE_LIMITS.places) return null;
  const out: MapPlace[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const p = item as Record<string, unknown>;
    if (typeof p.n !== "number" || !Number.isInteger(p.n) || p.n < 1 || p.n > PLACE_LIMITS.places) return null;
    if (!text(p.name, PLACE_LIMITS.name)) return null;
    if (typeof p.lat !== "number" || typeof p.lng !== "number" || !Number.isFinite(p.lat) || !Number.isFinite(p.lng) || Math.abs(p.lat) > 90 || Math.abs(p.lng) > 180) return null;
    if (p.address !== undefined && !text(p.address, PLACE_LIMITS.address)) return null;
    out.push({ n: p.n, name: p.name, ...(p.address !== undefined ? { address: p.address as string } : {}), lat: p.lat, lng: p.lng });
  }
  return out;
}

/** The stored places of map `id`, only when it is this trip's, rendered, and not past its days (the guards of `storedMapPng`). Anything else, or an error, is null: the picture then goes alone. */
export async function storedMapPlaces(db: MapStore, tripId: string, id: string): Promise<MapPlace[] | null> {
  if (!/^map_[0-9a-f]{24}$/.test(id)) return null;
  try {
    const result = await db.query<{ places: unknown }>(
      "SELECT places FROM control_plane.map_snapshots WHERE id = $1 AND trip_id = $2 AND status = 'ok' AND png IS NOT NULL AND expires_at > now()",
      [id, tripId],
    );
    return cleanStoredPlaces(result.rows[0]?.places);
  } catch {
    return null;
  }
}
