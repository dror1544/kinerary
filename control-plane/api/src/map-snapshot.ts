/**
 * Map snapshot: a picture of a short route, for a companion to put in a chat.
 *
 * Given up to eight place names (and, when the asker shared one, their position) this finds each place on OpenStreetMap,
 * chains them nearest-first, fetches only the map tiles the picture needs, draws the route and numbered pins on them and
 * returns a PNG, with links that open the same route in a navigation app.
 *
 * WHAT LEAVES THIS PROCESS, AND WHAT NEVER DOES.
 *  - To the geocoder: the place text, or for a comma-separated name that is not found, up to three parts of it (the first and last
 *    segment; the text without its first segment), and nothing else (no trip, no viewer, no position). The text has passed
 *    `validPlaceText` first, and so has each part; text that fails is refused, not sent. Text that is plainly "lat, lng" is not
 *    sent at all: it is the place's position already.
 *  - To the tile server: tile numbers, for the tiles the picture covers, and no more than twelve of them.
 *  - The asker's position is used here, locally, to order and to draw. It is never put in a request to either server.
 *  - Every request names the app in its User-Agent (OpenStreetMap's policy) and nothing about this deployment.
 *
 * NEVER THROWS across its public entry points (`geocode`, `renderMap`): a place that cannot be found is reported in
 * `missing`, a tile that cannot be fetched is drawn as a grey square, and anything else is an `{ ok: false, error }`.
 * The network, the clock and the sleep are injected, so a test never touches either server.
 *
 * No new dependency: the PNG reader and writer are here (node:zlib only), because a package for a picture this small is
 * a bigger risk than 150 lines of well-tested decoding.
 */
import { deflateSync, inflateSync } from "node:zlib";

/* ------------------------------------------------------------------ constants */

export const MAP_WIDTH = 600;
export const MAP_HEIGHT = 400;
export const MAX_STOPS = 8;
export const MAX_TILES = 12;
/** More geocodes than this waiting across ALL trips and a new render is refused (BUSY) instead of joining the line. */
export const MAX_PENDING_GEOCODES = 16;
/** A whole render gives up after this long, whatever it is waiting on. */
export const RENDER_DEADLINE_MS = 45_000;
/** What is drawn and fitted for the asker is their position rounded to this grid (0.01 degree, about 1.1 km): the picture is posted into a chat. */
export const ORIGIN_GRID_DEG = 0.01;
export const TILE_SIZE = 256;
const MIN_ZOOM = 3;
const MAX_ZOOM = 18;
const SINGLE_PLACE_ZOOM = 16;
const PAD = 56; // px kept clear around the outermost point, so a pin is never cut by the edge
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const GEOCODE_CACHE_MAX = 200;
const TILE_CACHE_MAX = 300;
const GEOCODE_INTERVAL_MS = 1000;
const GEOCODE_TIMEOUT_MS = 4000;
const TILE_TIMEOUT_MS = 3000;
const MAX_GEOCODE_BYTES = 64 * 1024;
const MAX_TILE_BYTES = 512 * 1024;
const TILE_CONCURRENCY = 2;
const MAX_DECODE_SIDE = 512;
const DEFAULT_USER_AGENT = "kinerary-relay/1.0";
const NOMINATIM = "https://nominatim.openstreetmap.org/search";
const TILE_HOST = "https://tile.openstreetmap.org";

const PINK: Rgb = [0xd1, 0x35, 0x6b];
const BLUE: Rgb = [0x1a, 0x66, 0xd6];
const WHITE: Rgb = [255, 255, 255];
const GREY_TILE: Rgb = [0xe6, 0xe6, 0xe6];

type Rgb = readonly [number, number, number];

export type Mode = "walk" | "drive";
export type LatLng = { lat: number; lng: number };
/** `approximate`: the place named was not found, only the area after its first comma (a pin on the neighbourhood, not on the place). */
export type GeoPlace = LatLng & { label?: string; approximate?: true };

/* ----------------------------------------------------------------- the seams */

export type FetchLike = (url: string, init: { headers: Record<string, string>; redirect: "manual"; signal: AbortSignal }) => Promise<Response>;

type CacheEntry<T> = { value: T; at: number };

/** A bounded, expiring map of successes. Oldest-inserted goes first when it is full. */
class TtlCache<T> {
  private readonly entries = new Map<string, CacheEntry<T>>();
  constructor(private readonly max: number, private readonly ttlMs: number) {}
  get(key: string, now: number): T | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    if (now - hit.at >= this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    return hit.value;
  }
  set(key: string, value: T, now: number): void {
    this.entries.delete(key);
    this.entries.set(key, { value, at: now });
    while (this.entries.size > this.max) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }
  get size(): number {
    return this.entries.size;
  }
}

export type MapDeps = {
  fetch: FetchLike;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  userAgent: string;
  geocodeTimeoutMs: number;
  tileTimeoutMs: number;
  /** Process-wide state: one request queue and two caches per instance. Build one with `createMapDeps`. */
  state: {
    geocodeCache: TtlCache<GeoPlace>;
    tileCache: TtlCache<Buffer>;
    queueTail: Promise<unknown>;
    lastGeocodeAt: number | null;
    /** Geocodes waiting in or running through the shared queue. A render that would join a full queue is refused (BUSY). */
    pending: number;
  };
};

export function createMapDeps(overrides: Partial<Omit<MapDeps, "state">> = {}): MapDeps {
  return {
    fetch: overrides.fetch ?? ((url, init) => fetch(url, init)),
    now: overrides.now ?? (() => Date.now()),
    sleep: overrides.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    userAgent: overrides.userAgent ?? (process.env.MAP_SNAPSHOT_USER_AGENT?.trim() || DEFAULT_USER_AGENT),
    geocodeTimeoutMs: overrides.geocodeTimeoutMs ?? GEOCODE_TIMEOUT_MS,
    tileTimeoutMs: overrides.tileTimeoutMs ?? TILE_TIMEOUT_MS,
    state: {
      geocodeCache: new TtlCache<GeoPlace>(GEOCODE_CACHE_MAX, CACHE_TTL_MS),
      tileCache: new TtlCache<Buffer>(TILE_CACHE_MAX, CACHE_TTL_MS),
      queueTail: Promise.resolve(),
      lastGeocodeAt: null,
      pending: 0,
    },
  };
}

let defaultDeps: MapDeps | null = null;
/** The one instance the running process shares: every MCP session must see the same queue and caches. */
export function sharedMapDeps(): MapDeps {
  defaultDeps ??= createMapDeps();
  return defaultDeps;
}

/* -------------------------------------------------------------- place text */

/**
 * The text rule of shared/chat-blocks.js `placeText`, applied to the text itself rather than to a percent-encoded id (whose
 * 200-character cap would refuse a long Hebrew name that the 90-character rule accepts). Same order: a control, format,
 * line- or paragraph-separator character or `<` `>` refuses the text (so a tab or a newline is refused, not collapsed);
 * only then is whitespace collapsed; 2..90 code points. Returns the cleaned text, or null.
 */
export function validPlaceText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (/[\p{C}\p{Zl}\p{Zp}<>]/u.test(value)) return null;
  const text = value.replace(/\s+/g, " ").trim();
  const length = [...text].length;
  return length >= 2 && length <= 90 ? text : null;
}

/* ---------------------------------------------------------------- bounded IO */

/** Runs `work` against a deadline that covers the body read too. The timer is always cleared. */
async function withDeadline<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("timeout"));
    }, ms);
  });
  try {
    return await Promise.race([work(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Reads a body up to `max` bytes; more than that is an error, and the rest is never read. */
async function readBounded(response: Response, max: number): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) throw new Error("too large");
  const body = response.body;
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw new Error("too large");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

/** One GET, no redirects, 200 only, bounded body and time. Returns null on anything else. */
async function getBytes(url: string, deps: MapDeps, accept: string, timeoutMs: number, maxBytes: number): Promise<Buffer | null> {
  try {
    return await withDeadline(timeoutMs, async (signal) => {
      const response = await deps.fetch(url, {
        headers: { "User-Agent": deps.userAgent, Accept: accept },
        redirect: "manual",
        signal,
      });
      if (response.status !== 200) {
        // A redirect (3xx under `manual`) or any error is a refusal; the body is not read.
        await response.body?.cancel().catch(() => {});
        return null;
      }
      return await readBounded(response, maxBytes);
    });
  } catch {
    return null;
  }
}

/* ----------------------------------------------------------------- geocoding */

const geocodeKey = (place: string) => place.toLocaleLowerCase("en-US");

/** `9.7568959, 99.9664853`: two decimal numbers, in range, nothing else. Integers are not taken for coordinates ("10, 20" is looked up). */
const COORDINATES = /^([+-]?\d{1,3}\.\d+)\s*,\s*([+-]?\d{1,3}\.\d+)$/;
const PRECISE_NUMBER = /\d\.\d{3,}/;
export function parseCoordinates(text: string): LatLng | null {
  const m = COORDINATES.exec(text.trim());
  if (!m) return null;
  const lat = Number(m[1]);
  const lng = Number(m[2]);
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null;
}

/**
 * The queries for one place, in order, at most three. A name with commas ("Fisherman's Restaurant and Bar, Baan Tai, Koh Phangan")
 * is often too specific for OpenStreetMap, so after the full text: (b) its first and last segment (the place, in its town), then
 * (c) the text without its first segment (the area: `approximate`). A name without a comma has the one query. Each text is checked
 * with `validPlaceText` and none is asked twice.
 */
function geocodeCandidates(text: string): Array<{ q: string; approximate: boolean }> {
  const out: Array<{ q: string; approximate: boolean }> = [{ q: text, approximate: false }];
  const segments = text.split(",").map((part) => part.trim()).filter((part) => part.length > 0);
  if (segments.length < 2) return out;
  const add = (candidate: string, approximate: boolean) => {
    const q = validPlaceText(candidate);
    if (q && !out.some((o) => geocodeKey(o.q) === geocodeKey(q))) out.push({ q, approximate });
  };
  add(`${segments[0]}, ${segments[segments.length - 1]}`, false);
  add(segments.slice(1).join(", "), true);
  return out.slice(0, 3);
}

/**
 * Finds a place on OpenStreetMap. One request per second, process-wide; successes cached for a day, under the text as given.
 * Plain "lat, lng" text is returned as it is, with no request. A name that the geocoder answers "nothing" for is tried again with
 * less of it (`geocodeCandidates`): each try is its own turn in the line and counts in `pending`; a failure (timeout, error status,
 * unreadable answer) ends the search, because a pin invented from a failed request is worse than no pin. Never throws: any failure
 * (a refused text, a timeout, a redirect, an error status, no result, a malformed answer) is null and is not cached.
 */
export async function geocode(place: string, deps: MapDeps): Promise<GeoPlace | null> {
  try {
    const text = validPlaceText(place);
    if (!text) return null;
    const coordinates = parseCoordinates(text);
    if (coordinates) return coordinates;
    // F-929-1: a precise number (three or more decimals, about 100 m) is a coordinate, never words to look up: neither the text nor any part
    // of it (geocodeCandidates) is sent. The place is "missing" and the companion is told to pass the pair alone.
    if (PRECISE_NUMBER.test(text)) return null;
    const key = geocodeKey(text);
    const cached = deps.state.geocodeCache.get(key, deps.now());
    if (cached) return cached;

    const candidates = geocodeCandidates(text);
    for (const [index, candidate] of candidates.entries()) {
      // The first try is the render's own admission (checked by the caller); a later one joins a line that is already full only if it fits.
      if (index > 0 && deps.state.pending >= MAX_PENDING_GEOCODES) return null;
      const found = await queued(deps, async () => {
        // A second caller may have found it while this one waited its turn.
        const again = deps.state.geocodeCache.get(key, deps.now());
        if (again) return { value: again, requested: false, clean: true };
        const url = `${NOMINATIM}?${new URLSearchParams({ format: "jsonv2", limit: "1", q: candidate.q }).toString()}`;
        const body = await getBytes(url, deps, "application/json", deps.geocodeTimeoutMs, MAX_GEOCODE_BYTES);
        const parsed = body ? parseGeocode(body) : null;
        return { value: parsed, requested: true, clean: body !== null && isEmptyAnswer(body) };
      });
      if (found?.value) {
        const value: GeoPlace = candidate.approximate && !found.value.approximate ? { ...found.value, approximate: true } : found.value;
        deps.state.geocodeCache.set(key, value, deps.now());
        return value;
      }
      if (!found || !found.clean) return null;
    }
    return null;
  } catch {
    return null;
  }
}

/** True for a 200 answer that is an empty JSON list: the geocoder looked and found nothing (as against not answering). */
function isEmptyAnswer(body: Buffer): boolean {
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    return Array.isArray(parsed) && parsed.length === 0;
  } catch {
    return false;
  }
}

/** Runs `job` after every earlier job, and at least a second after the last request was made. */
function queued<T extends { requested: boolean }>(deps: MapDeps, job: () => Promise<T>): Promise<T | null> {
  deps.state.pending += 1;
  const run = deps.state.queueTail.then(async () => {
    const last = deps.state.lastGeocodeAt;
    if (last !== null) {
      const wait = last + GEOCODE_INTERVAL_MS - deps.now();
      if (wait > 0) await deps.sleep(wait);
    }
    // The clock is read before the request, so the second counts from when it was asked, even if it then times out.
    const started = deps.now();
    try {
      const result = await job();
      if (result.requested) deps.state.lastGeocodeAt = started;
      return result;
    } finally {
      deps.state.pending -= 1;
    }
  });
  deps.state.queueTail = run.catch(() => undefined);
  return run.catch(() => null);
}

function parseGeocode(body: Buffer): GeoPlace | null {
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    const first = parsed[0] as { lat?: unknown; lon?: unknown; display_name?: unknown } | null;
    if (!first || typeof first !== "object") return null;
    const lat = Number(first.lat);
    const lng = Number(first.lon);
    if (typeof first.lat !== "string" && typeof first.lat !== "number") return null;
    if (typeof first.lon !== "string" && typeof first.lon !== "number") return null;
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
    const label = typeof first.display_name === "string" ? first.display_name.replace(/\s+/g, " ").trim().slice(0, 120) : "";
    return label ? { lat, lng, label } : { lat, lng };
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ ordering */

const EARTH_KM = 6371.0088;
const rad = (deg: number) => (deg * Math.PI) / 180;

/** Great-circle distance in kilometres. */
export function haversineKm(a: LatLng, b: LatLng): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

export type Stop = LatLng & { name: string; address?: string; approximate?: true };
export type OrderedStop = Stop & { n: number; km: number };

/**
 * Nearest-neighbour chain by straight-line distance. From `origin` when given (to the closest stop, then from there to the
 * closest remaining); without one, from the first stop given. A tie goes to the earlier input. `mode` is carried for the
 * navigation link only: the order is the same on foot and by car. 1..8 stops; anything else throws a RangeError.
 * `km` is the leg that ends at the stop (0 for the first stop when there is no origin).
 */
export function orderStops(stops: readonly Stop[], origin: LatLng | undefined, _mode: Mode): OrderedStop[] {
  if (stops.length < 1 || stops.length > MAX_STOPS) throw new RangeError(`orderStops takes 1..${MAX_STOPS} stops, got ${stops.length}`);
  const remaining = stops.map((stop, index) => ({ stop, index }));
  const out: OrderedStop[] = [];
  let from: LatLng | undefined = origin;
  if (!from) {
    const first = remaining.shift()!;
    out.push({ ...first.stop, n: 1, km: 0 });
    from = first.stop;
  }
  while (remaining.length > 0) {
    let best = 0;
    let bestKm = Infinity;
    for (let i = 0; i < remaining.length; i += 1) {
      const km = haversineKm(from, remaining[i]!.stop);
      if (km < bestKm) {
        bestKm = km;
        best = i;
      }
    }
    const [next] = remaining.splice(best, 1);
    out.push({ ...next!.stop, n: out.length + 1, km: bestKm });
    from = next!.stop;
  }
  return out;
}

/* --------------------------------------------------------------- navigation */

/** encodeURIComponent, plus the five characters it leaves alone that a chat or a URL parser may treat specially. */
export function strictEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export type NavLinks = { googleRoute: string; googleFirst: string; waze: string };

/**
 * Links that open the route in a navigation app, built from the place TEXT. The route link never carries the asker's position
 * (it is posted into a chat): the app starts from wherever the person tapping it is.
 */
export function buildNavLinks(ordered: readonly { name: string }[], origin: LatLng | undefined, mode: Mode): NavLinks {
  const names = ordered.map((stop) => stop.name);
  const first = names[0] ?? "";
  const last = names[names.length - 1] ?? "";
  const parts = [
    "api=1",
    // The asker's shared position is NOT put in the link: the link is posted into a chat (possibly a group), so it would hand their
    // exact position to everyone in it. Without `origin` the app starts from whoever taps the link.
    `destination=${strictEncode(last)}`,
    ...(names.length > 1 ? [`waypoints=${names.slice(0, -1).map(strictEncode).join("|")}`] : []),
    `travelmode=${mode === "drive" ? "driving" : "walking"}`,
  ];
  return {
    googleRoute: `https://www.google.com/maps/dir/?${parts.join("&")}`,
    googleFirst: `https://www.google.com/maps/search/?api=1&query=${strictEncode(first)}`,
    waze: `https://waze.com/ul?q=${strictEncode(first)}&navigate=yes`,
  };
}

/* ----------------------------------------------------------------------- PNG */

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(...parts: Buffer[]): number {
  let c = 0xffffffff;
  for (const part of parts) for (const byte of part) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(head.subarray(4), data), 0);
  return Buffer.concat([head, data, tail]);
}

export type Rgba = { width: number; height: number; data: Uint8Array };

/** Encodes 8-bit RGBA as a PNG: colour type 2 (RGB) when every pixel is opaque, 6 otherwise. Sub filter, zlib level 6. */
export function encodePng(image: Rgba): Buffer {
  const { width, height, data } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || data.length !== width * height * 4) {
    throw new RangeError("encodePng: the pixel buffer does not match the size");
  }
  let opaque = true;
  for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) { opaque = false; break; }
  const channels = opaque ? 3 : 4;
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (stride + 1);
    raw[row] = 1; // Sub: each byte minus the one a pixel to its left
    for (let x = 0; x < width; x += 1) {
      for (let c = 0; c < channels; c += 1) {
        const value = data[(y * width + x) * 4 + c]!;
        const left = x === 0 ? 0 : data[(y * width + x - 1) * 4 + c]!;
        raw[row + 1 + x * channels + c] = (value - left) & 0xff;
      }
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = opaque ? 2 : 6;
  return Buffer.concat([PNG_SIGNATURE, chunk("IHDR", header), chunk("IDAT", deflateSync(raw, { level: 6 })), chunk("IEND", Buffer.alloc(0))]);
}

const SAMPLES: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/**
 * Decodes a non-interlaced PNG of at most `maxSide` (default 512) pixels a side: 8-bit colour types 0, 2, 4 and 6, and palette (type 3) at 1, 2, 4 or 8
 * bits. Anything else, or anything malformed, throws; the caller treats that as a tile that did not arrive. Memory is bounded
 * by the size check before inflating, and the inflate itself has a hard output limit.
 */
export function decodePng(input: Buffer, maxSide = MAX_DECODE_SIDE): Rgba {
  if (input.length < PNG_SIGNATURE.length + 25 || !input.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error("not a PNG");
  let pos = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let colorType = -1;
  let palette: Buffer | null = null;
  let alphaTable: Buffer | null = null;
  const idat: Buffer[] = [];
  let sawHeader = false;
  let sawEnd = false;
  while (pos + 12 <= input.length && !sawEnd) {
    const length = input.readUInt32BE(pos);
    const type = input.toString("ascii", pos + 4, pos + 8);
    const start = pos + 8;
    if (length > input.length - start - 4) throw new Error("truncated chunk");
    const data = input.subarray(start, start + length);
    if (type === "IHDR") {
      if (length !== 13 || sawHeader) throw new Error("bad IHDR");
      sawHeader = true;
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      depth = data[8]!;
      colorType = data[9]!;
      if (data[10] !== 0 || data[11] !== 0) throw new Error("unknown compression or filter method");
      if (data[12] !== 0) throw new Error("interlaced PNG");
      if (width < 1 || height < 1 || width > maxSide || height > maxSide) throw new Error("PNG too large");
      if (!(colorType in SAMPLES)) throw new Error("unsupported colour type");
      if (colorType === 3 ? ![1, 2, 4, 8].includes(depth) : depth !== 8) throw new Error("unsupported bit depth");
    } else if (!sawHeader) {
      throw new Error("IHDR must come first");
    } else if (type === "PLTE") {
      if (length === 0 || length % 3 !== 0 || length > 768) throw new Error("bad PLTE");
      palette = Buffer.from(data);
    } else if (type === "tRNS") {
      alphaTable = Buffer.from(data);
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      sawEnd = true;
    }
    pos = start + length + 4;
  }
  if (!sawHeader || !sawEnd || idat.length === 0) throw new Error("incomplete PNG");
  if (colorType === 3 && !palette) throw new Error("palette missing");

  const spp = SAMPLES[colorType]!;
  const bitsPerPixel = spp * depth;
  const stride = Math.ceil((width * bitsPerPixel) / 8);
  const bpp = Math.max(1, bitsPerPixel >> 3);
  const expected = (stride + 1) * height;
  const raw = inflateSync(Buffer.concat(idat), { maxOutputLength: expected });
  if (raw.length !== expected) throw new Error("wrong amount of pixel data");

  // Undo the per-row filters in place.
  for (let y = 0; y < height; y += 1) {
    const row = y * (stride + 1);
    const filter = raw[row]!;
    if (filter > 4) throw new Error("bad filter type");
    for (let i = 0; i < stride; i += 1) {
      const at = row + 1 + i;
      const a = i >= bpp ? raw[at - bpp]! : 0;
      const b = y > 0 ? raw[at - (stride + 1)]! : 0;
      const c = y > 0 && i >= bpp ? raw[at - (stride + 1) - bpp]! : 0;
      let add = 0;
      if (filter === 1) add = a;
      else if (filter === 2) add = b;
      else if (filter === 3) add = (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      raw[at] = (raw[at]! + add) & 0xff;
    }
  }

  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const row = y * (stride + 1) + 1;
    for (let x = 0; x < width; x += 1) {
      const o = (y * width + x) * 4;
      if (colorType === 3) {
        const bit = x * depth;
        const byte = raw[row + (bit >> 3)]!;
        const index = depth === 8 ? byte : (byte >> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
        if (index * 3 + 2 >= palette!.length) throw new Error("palette index out of range");
        out[o] = palette![index * 3]!;
        out[o + 1] = palette![index * 3 + 1]!;
        out[o + 2] = palette![index * 3 + 2]!;
        out[o + 3] = alphaTable && index < alphaTable.length ? alphaTable[index]! : 255;
      } else if (colorType === 0) {
        const g = raw[row + x]!;
        out[o] = out[o + 1] = out[o + 2] = g;
        out[o + 3] = 255;
      } else if (colorType === 4) {
        const g = raw[row + x * 2]!;
        out[o] = out[o + 1] = out[o + 2] = g;
        out[o + 3] = raw[row + x * 2 + 1]!;
      } else if (colorType === 2) {
        out[o] = raw[row + x * 3]!;
        out[o + 1] = raw[row + x * 3 + 1]!;
        out[o + 2] = raw[row + x * 3 + 2]!;
        out[o + 3] = 255;
      } else {
        out[o] = raw[row + x * 4]!;
        out[o + 1] = raw[row + x * 4 + 1]!;
        out[o + 2] = raw[row + x * 4 + 2]!;
        out[o + 3] = raw[row + x * 4 + 3]!;
      }
    }
  }
  return { width, height, data: out };
}

/* ------------------------------------------------------------- web mercator */

const MAX_LAT = 85.05112878;

/** World pixel position of a point at a zoom (256-px tiles, origin top-left). */
export function worldPixel(point: LatLng, zoom: number): { x: number; y: number } {
  const size = TILE_SIZE * 2 ** zoom;
  const lat = Math.max(-MAX_LAT, Math.min(MAX_LAT, point.lat));
  const sin = Math.sin(rad(lat));
  return {
    x: ((point.lng + 180) / 360) * size,
    y: (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * size,
  };
}

export type Viewport = { zoom: number; left: number; top: number; tiles: Array<{ x: number; y: number }> };

/**
 * The zoom at which every point fits in the picture with a margin, and the tiles that picture needs. One place: zoom 16.
 * null when the points are too far apart to fit even at the lowest zoom (the caller refuses rather than draw pins off the
 * edge). Tiles are exactly those that intersect the viewport, in reading order: never one more.
 */
export function chooseViewport(points: readonly LatLng[]): Viewport | null {
  if (points.length === 0) return null;
  let zoom = -1;
  for (let z = MAX_ZOOM; z >= MIN_ZOOM; z -= 1) {
    const px = points.map((p) => worldPixel(p, z));
    const xs = px.map((p) => p.x);
    const ys = px.map((p) => p.y);
    const spanX = Math.max(...xs) - Math.min(...xs);
    const spanY = Math.max(...ys) - Math.min(...ys);
    if (spanX === 0 && spanY === 0) {
      zoom = SINGLE_PLACE_ZOOM;
      break;
    }
    if (spanX <= MAP_WIDTH - 2 * PAD && spanY <= MAP_HEIGHT - 2 * PAD) {
      zoom = z;
      break;
    }
  }
  if (zoom < 0) return null;
  const px = points.map((p) => worldPixel(p, zoom));
  const xs = px.map((p) => p.x);
  const ys = px.map((p) => p.y);
  const world = TILE_SIZE * 2 ** zoom;
  const centreX = (Math.min(...xs) + Math.max(...xs)) / 2;
  const centreY = (Math.min(...ys) + Math.max(...ys)) / 2;
  const left = Math.round(Math.max(0, Math.min(world - MAP_WIDTH, centreX - MAP_WIDTH / 2)));
  const top = Math.round(Math.max(0, Math.min(world - MAP_HEIGHT, centreY - MAP_HEIGHT / 2)));
  const tiles: Array<{ x: number; y: number }> = [];
  for (let y = Math.floor(top / TILE_SIZE); y <= Math.floor((top + MAP_HEIGHT - 1) / TILE_SIZE); y += 1) {
    for (let x = Math.floor(left / TILE_SIZE); x <= Math.floor((left + MAP_WIDTH - 1) / TILE_SIZE); x += 1) tiles.push({ x, y });
  }
  if (tiles.length > MAX_TILES) return null; // cannot happen at 600x400 with 256-px tiles; a guard against a changed constant
  return { zoom, left, top, tiles };
}

/** Fetches the tiles of a viewport, two at a time, from the cache first. A tile that fails is null. Never throws. */
async function fetchTiles(view: Viewport, deps: MapDeps): Promise<Array<Rgba | null>> {
  const results: Array<Rgba | null> = new Array(view.tiles.length).fill(null);
  const limit = 2 ** view.zoom;
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next;
      next += 1;
      if (i >= view.tiles.length) return;
      const { x, y } = view.tiles[i]!;
      if (x < 0 || y < 0 || x >= limit || y >= limit) continue; // off the edge of the world: nothing to ask for
      const key = `${view.zoom}/${x}/${y}`;
      const cached = deps.state.tileCache.get(key, deps.now());
      const bytes = cached ?? (await getBytes(`${TILE_HOST}/${key}.png`, deps, "image/png", deps.tileTimeoutMs, MAX_TILE_BYTES));
      if (!bytes) continue;
      try {
        const decoded = decodePng(bytes);
        if (decoded.width !== TILE_SIZE || decoded.height !== TILE_SIZE) throw new Error("not a 256 tile");
        if (!cached) deps.state.tileCache.set(key, bytes, deps.now()); // only a tile that decodes is kept
        results[i] = decoded;
      } catch {
        results[i] = null;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(TILE_CONCURRENCY, view.tiles.length) }, worker));
  return results;
}

/* ------------------------------------------------------------------ drawing */

class Canvas {
  readonly data = new Uint8Array(MAP_WIDTH * MAP_HEIGHT * 4);
  constructor() {
    for (let i = 3; i < this.data.length; i += 4) this.data[i] = 255;
  }
  /** Blends a colour over a pixel at `alpha` 0..1; outside the picture is ignored. */
  blend(x: number, y: number, color: Rgb, alpha: number): void {
    if (x < 0 || y < 0 || x >= MAP_WIDTH || y >= MAP_HEIGHT || alpha <= 0) return;
    const o = (y * MAP_WIDTH + x) * 4;
    const a = Math.min(1, alpha);
    for (let c = 0; c < 3; c += 1) this.data[o + c] = Math.round(this.data[o + c]! * (1 - a) + color[c]! * a);
  }
  fill(x0: number, y0: number, w: number, h: number, color: Rgb, alpha = 1): void {
    for (let y = y0; y < y0 + h; y += 1) for (let x = x0; x < x0 + w; x += 1) this.blend(x, y, color, alpha);
  }
  /** A filled disc with a one-pixel soft edge. */
  disc(cx: number, cy: number, r: number, color: Rgb): void {
    for (let y = Math.floor(cy - r - 1); y <= Math.ceil(cy + r + 1); y += 1) {
      for (let x = Math.floor(cx - r - 1); x <= Math.ceil(cx + r + 1); x += 1) {
        const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
        this.blend(x, y, color, r + 0.5 - d);
      }
    }
  }
  /** A thick segment (a capsule) with a soft edge. */
  capsule(ax: number, ay: number, bx: number, by: number, width: number, color: Rgb): void {
    const r = width / 2;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    for (let y = Math.floor(Math.min(ay, by) - r - 1); y <= Math.ceil(Math.max(ay, by) + r + 1); y += 1) {
      for (let x = Math.floor(Math.min(ax, bx) - r - 1); x <= Math.ceil(Math.max(ax, bx) + r + 1); x += 1) {
        const px = x + 0.5;
        const py = y + 0.5;
        const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
        const d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
        this.blend(x, y, color, r + 0.5 - d);
      }
    }
  }
  /** A dashed polyline: `dash` px drawn, `gap` px skipped, the pattern running on across corners. */
  dashed(points: ReadonlyArray<{ x: number; y: number }>, width: number, color: Rgb, dash = 11, gap = 8): void {
    let phase = 0; // distance into the current dash-or-gap period
    for (let i = 0; i + 1 < points.length; i += 1) {
      const a = points[i]!;
      const b = points[i + 1]!;
      const length = Math.hypot(b.x - a.x, b.y - a.y);
      let walked = 0;
      while (walked < length) {
        const inDash = phase < dash;
        const room = (inDash ? dash : dash + gap) - phase;
        const step = Math.min(room, length - walked);
        if (inDash) {
          const t0 = walked / length;
          const t1 = (walked + step) / length;
          this.capsule(a.x + (b.x - a.x) * t0, a.y + (b.y - a.y) * t0, a.x + (b.x - a.x) * t1, a.y + (b.y - a.y) * t1, width, color);
        }
        walked += step;
        phase += step;
        if (phase >= dash + gap) phase = 0;
      }
    }
  }
  glyphs(text: string, x: number, y: number, scale: number, color: Rgb): void {
    let cursor = x;
    for (const ch of text) {
      const glyph = GLYPHS[ch];
      if (!glyph) continue;
      for (let row = 0; row < glyph.rows.length; row += 1) {
        const line = glyph.rows[row]!;
        for (let col = 0; col < line.length; col += 1) {
          if (line[col] === "#") this.fill(cursor + col * scale, y + (glyph.top + row) * scale, scale, scale, color);
        }
      }
      cursor += (glyph.rows[0]?.length ?? 3) * scale + scale;
    }
  }
}

/** A tiny bitmap font: only the digits 1..8 for pins and the letters of the attribution line. `top` is the first row used (of 9). */
type Glyph = { top: number; rows: string[] };
const GLYPHS: Record<string, Glyph> = {
  " ": { top: 0, rows: ["..."] },
  "1": { top: 0, rows: ["..#..", ".##..", "..#..", "..#..", "..#..", "..#..", ".###."] },
  "2": { top: 0, rows: [".###.", "#...#", "....#", "...#.", "..#..", ".#...", "#####"] },
  "3": { top: 0, rows: [".###.", "#...#", "....#", "..##.", "....#", "#...#", ".###."] },
  "4": { top: 0, rows: ["...#.", "..##.", ".#.#.", "#..#.", "#####", "...#.", "...#."] },
  "5": { top: 0, rows: ["#####", "#....", "####.", "....#", "....#", "#...#", ".###."] },
  "6": { top: 0, rows: ["..##.", ".#...", "#....", "####.", "#...#", "#...#", ".###."] },
  "7": { top: 0, rows: ["#####", "....#", "...#.", "..#..", ".#...", ".#...", ".#..."] },
  "8": { top: 0, rows: [".###.", "#...#", "#...#", ".###.", "#...#", "#...#", ".###."] },
  "©": { top: 0, rows: ["..###..", ".#...#.", "#.##..#", "#.#...#", "#.##..#", ".#...#.", "..###.."] },
  O: { top: 0, rows: [".###.", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."] },
  S: { top: 0, rows: [".###.", "#...#", "#....", ".###.", "....#", "#...#", ".###."] },
  M: { top: 0, rows: ["#...#", "##.##", "#.#.#", "#...#", "#...#", "#...#", "#...#"] },
  p: { top: 2, rows: ["#.##.", "##..#", "#...#", "#...#", "####.", "#....", "#...."] },
  e: { top: 2, rows: [".###.", "#...#", "#####", "#....", ".###."] },
  n: { top: 2, rows: ["#.##.", "##..#", "#...#", "#...#", "#...#"] },
  t: { top: 1, rows: [".#...", "####.", ".#...", ".#...", ".#..#", "..##."] },
  r: { top: 2, rows: ["#.##.", "##..#", "#....", "#....", "#...."] },
  a: { top: 2, rows: [".###.", "....#", ".####", "#...#", ".####"] },
  c: { top: 2, rows: [".###.", "#...#", "#....", "#...#", ".###."] },
  i: { top: 0, rows: ["..#..", ".....", ".##..", "..#..", "..#..", "..#..", ".###."] },
  b: { top: 0, rows: ["#....", "#....", "####.", "#...#", "#...#", "#...#", "####."] },
  u: { top: 2, rows: ["#...#", "#...#", "#...#", "#..##", ".##.#"] },
  o: { top: 2, rows: [".###.", "#...#", "#...#", "#...#", ".###."] },
  s: { top: 2, rows: [".####", "#....", ".###.", "....#", "####."] },
};

function glyphWidth(text: string, scale: number): number {
  let width = 0;
  for (const ch of text) width += ((GLYPHS[ch]?.rows[0]?.length ?? 0) + 1) * scale;
  return width - scale;
}

export const ATTRIBUTION = "© OpenStreetMap contributors";

function compose(view: Viewport, tiles: ReadonlyArray<Rgba | null>, origin: LatLng | undefined, ordered: readonly OrderedStop[]): { rgba: Rgba; tilesFailed: number } {
  const canvas = new Canvas();
  let tilesFailed = 0;
  view.tiles.forEach((tile, i) => {
    const image = tiles[i];
    const dx = tile.x * TILE_SIZE - view.left;
    const dy = tile.y * TILE_SIZE - view.top;
    if (!image) {
      tilesFailed += 1;
      canvas.fill(Math.max(0, dx), Math.max(0, dy), TILE_SIZE, TILE_SIZE, GREY_TILE);
      return;
    }
    for (let y = 0; y < TILE_SIZE; y += 1) {
      const cy = dy + y;
      if (cy < 0 || cy >= MAP_HEIGHT) continue;
      for (let x = 0; x < TILE_SIZE; x += 1) {
        const cx = dx + x;
        if (cx < 0 || cx >= MAP_WIDTH) continue;
        const s = (y * TILE_SIZE + x) * 4;
        const o = (cy * MAP_WIDTH + cx) * 4;
        const alpha = image.data[s + 3]! / 255; // tiles are opaque in practice; laid over white in case one is not
        for (let c = 0; c < 3; c += 1) canvas.data[o + c] = Math.round(image.data[s + c]! * alpha + 255 * (1 - alpha));
      }
    }
  });

  const screen = (p: LatLng) => {
    const w = worldPixel(p, view.zoom);
    return { x: w.x - view.left, y: w.y - view.top };
  };
  const route = [...(origin ? [screen(origin)] : []), ...ordered.map(screen)];
  if (route.length > 1) canvas.dashed(route, 3.5, PINK);
  if (origin) {
    const o = screen(origin);
    canvas.disc(o.x, o.y, 9, WHITE);
    canvas.disc(o.x, o.y, 6.5, BLUE);
  }
  ordered.forEach((stop, i) => {
    const p = screen(stop);
    canvas.disc(p.x, p.y, 14, WHITE);
    canvas.disc(p.x, p.y, 11.5, PINK);
    const digit = String(i + 1);
    canvas.glyphs(digit, Math.round(p.x - (5 * 2) / 2), Math.round(p.y - (7 * 2) / 2), 2, WHITE);
  });

  // Attribution, bottom right, on a semi-transparent white bar.
  const scale = 2;
  const textWidth = glyphWidth(ATTRIBUTION, scale);
  const barHeight = 22;
  canvas.fill(MAP_WIDTH - textWidth - 10, MAP_HEIGHT - barHeight, textWidth + 10, barHeight, WHITE, 0.78);
  canvas.glyphs(ATTRIBUTION, MAP_WIDTH - textWidth - 5, MAP_HEIGHT - barHeight + 2, scale, [0x33, 0x33, 0x33]);

  return { rgba: { width: MAP_WIDTH, height: MAP_HEIGHT, data: canvas.data }, tilesFailed };
}

/* ---------------------------------------------------------------- the whole */

export type MapRequest = { places: readonly string[]; origin?: LatLng; mode: Mode };

export type MapError = "INVALID_REQUEST" | "TOO_MANY" | "INVALID_PLACE" | "NO_PLACES_FOUND" | "TOO_FAR_APART" | "RENDER_FAILED" | "BUSY";

/** One pin's place as the chat card shows it. The caps are the site's (`cleanMap` in server/trip-chat.js): a render is never refused there for length. */
export type MapPlace = { n: number; name: string; address?: string; lat: number; lng: number };
export const MAP_ADDRESS_MAX = 160;
/** The text with each unpaired surrogate (the geocoder cuts its label at 120 UTF-16 units) made U+FFFD: a store may refuse such a string. */
const wellFormed = (text: string) => text.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "\ufffd");
const round6 = (v: number) => Math.round(v * 1e6) / 1e6;

export type MapResult =
  | {
      ok: true;
      png: Buffer;
      /** `approximate`: only the area of the name was found. Present only when true; never in `places`, which is the site's shape. */
      order: Array<{ n: number; name: string; km: number; approximate?: true }>;
      /** The places behind the pins, for the trip chat's interactive card (#879). Never the asker's position, never a distance. */
      places: MapPlace[];
      links: NavLinks;
      missing: string[];
      tilesFailed: number;
    }
  | { ok: false; error: MapError };

const validOrigin = (p: LatLng | undefined) =>
  p === undefined || (Number.isFinite(p.lat) && Number.isFinite(p.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180);

/**
 * Every refusal that needs no network: the count, the mode, the origin, each place's text. Returns the cleaned, de-duplicated
 * names (the same place twice is one pin) or the error. `renderMap` starts here, and a caller that wants to refuse before
 * spending anything else (a rate limit) calls it first.
 */
export function checkMapRequest(request: MapRequest): { ok: true; names: string[] } | { ok: false; error: MapError } {
  try {
    if (!Array.isArray(request.places) || request.places.length < 1) return { ok: false, error: "INVALID_REQUEST" };
    if (request.places.length > MAX_STOPS) return { ok: false, error: "TOO_MANY" };
    if (request.mode !== "walk" && request.mode !== "drive") return { ok: false, error: "INVALID_REQUEST" };
    if (!validOrigin(request.origin)) return { ok: false, error: "INVALID_REQUEST" };
    const names: string[] = [];
    for (const place of request.places) {
      const text = validPlaceText(place);
      if (!text) return { ok: false, error: "INVALID_PLACE" };
      if (!names.some((n) => geocodeKey(n) === geocodeKey(text))) names.push(text);
    }
    return { ok: true, names };
  } catch {
    return { ok: false, error: "INVALID_REQUEST" };
  }
}

/** Validates, finds, orders, fetches tiles, draws and encodes. Never throws. Nothing is sent anywhere until the input is clean. */
export async function renderMap(request: MapRequest, deps: MapDeps = sharedMapDeps()): Promise<MapResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<MapResult>((resolve) => { timer = setTimeout(() => resolve({ ok: false, error: "RENDER_FAILED" }), RENDER_DEADLINE_MS); });
  try {
    return await Promise.race([renderMapNow(request, deps), deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const snapToGrid = (p: LatLng): LatLng => ({
  lat: Math.round(p.lat / ORIGIN_GRID_DEG) * ORIGIN_GRID_DEG,
  lng: Math.round(p.lng / ORIGIN_GRID_DEG) * ORIGIN_GRID_DEG,
});

async function renderMapNow(request: MapRequest, deps: MapDeps): Promise<MapResult> {
  try {
    const checked = checkMapRequest(request);
    if (!checked.ok) return checked;
    const { names } = checked;

    if (deps.state.pending + names.length > MAX_PENDING_GEOCODES) return { ok: false, error: "BUSY" };

    const found: Stop[] = [];
    const missing: string[] = [];
    for (const name of names) {
      const hit = await geocode(name, deps);
      if (hit) found.push({ name, lat: hit.lat, lng: hit.lng, ...(hit.approximate ? { approximate: true as const } : {}), ...(hit.label && !/[\p{Cc}<>\u202A-\u202E\u2066-\u2069]/u.test(hit.label) ? { address: [...wellFormed(hit.label)].slice(0, MAP_ADDRESS_MAX).join("") } : {}) });
      else missing.push(name);
    }
    if (found.length === 0) return { ok: false, error: "NO_PLACES_FOUND" };

    const origin = request.origin ? { lat: request.origin.lat, lng: request.origin.lng } : undefined;
    // The true position decides the ORDER and nothing else. What is drawn, and which tiles are asked for, uses it rounded to about
    // 1 km: the picture is stored and posted into a chat, and the tile numbers go to a third party.
    const ordered = orderStops(found, origin, request.mode);
    const shown = origin ? snapToGrid(origin) : undefined;
    const view = chooseViewport([...(shown ? [shown] : []), ...ordered]);
    if (!view) return { ok: false, error: "TOO_FAR_APART" };

    const tiles = await fetchTiles(view, deps);
    const { rgba, tilesFailed } = compose(view, tiles, shown, ordered);
    return {
      ok: true,
      png: encodePng(rgba),
      // The first leg from the asker is given to the nearest half kilometre: an exact distance to a known place helps locate them.
      order: ordered.map((s) => ({ n: s.n, name: s.name, km: origin && s.n === 1 ? Math.round(s.km * 2) / 2 : Math.round(s.km * 10) / 10, ...(s.approximate ? { approximate: true as const } : {}) })),
      // What the pins mean, from the geocoder alone: the label it gave is the address. The asker's position and the legs are not in it.
      places: ordered.map((s) => ({ n: s.n, name: s.name, ...(s.address ? { address: s.address } : {}), lat: round6(s.lat), lng: round6(s.lng) })),
      links: buildNavLinks(ordered, origin, request.mode),
      missing,
      tilesFailed,
    };
  } catch {
    return { ok: false, error: "RENDER_FAILED" };
  }
}
