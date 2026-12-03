// What a photo says about itself, and where it was taken (owner's report 2026-12-03: a photo taken in Strasbourg was filed as Colmar).
//
//  readPhotoMeta(bytes)    the file's SHA-256 (so the same image is never saved twice) and, from a JPEG's own EXIF block, the GPS point and
//                          the local day and time it was taken. Nothing else is read, kept or returned: no camera, no owner name.
//  createPlaceLookup(...)  a city name for a point, from OpenStreetMap's public reverse service. Only a point rounded to about a kilometre
//                          leaves the site (no photo, no name, no trip), the answer is the city's name and nothing more, calls are queued one
//                          a second (the service's rule), an answer is remembered, and any failure is just "no name": a photo is never
//                          held up or refused for it.
//
// Pure functions and an injected `fetch`: nothing here touches the database, the file system or the clock but through its arguments.
'use strict';
const crypto = require('crypto');
const textRules = require('./text-rules');

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

// ── EXIF ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
// A JPEG is a list of segments; the EXIF block is an APP1 segment that starts with "Exif\0\0" and holds a small TIFF file: a header, then
// directories of 12-byte entries. Every read below is bounds-checked, and any surprise gives "no metadata", never an exception.
const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };

function tiffReader(tiff) {
  const little = tiff.toString('latin1', 0, 2) === 'II';
  if (!little && tiff.toString('latin1', 0, 2) !== 'MM') return null;
  const inside = (offset, length) => Number.isInteger(offset) && offset >= 0 && offset + length <= tiff.length;
  const u16 = (offset) => (inside(offset, 2) ? (little ? tiff.readUInt16LE(offset) : tiff.readUInt16BE(offset)) : null);
  const u32 = (offset) => (inside(offset, 4) ? (little ? tiff.readUInt32LE(offset) : tiff.readUInt32BE(offset)) : null);
  if (u16(2) !== 42) return null;
  return { u16, u32, inside, tiff };
}

/** The entries of one directory: tag -> { type, count, at } where `at` is where the value's bytes start. */
function directory(r, offset) {
  const out = new Map();
  const count = r.u16(offset);
  if (count === null || count > 512) return out;
  for (let i = 0; i < count; i += 1) {
    const entry = offset + 2 + i * 12;
    const tag = r.u16(entry);
    const type = r.u16(entry + 2);
    const n = r.u32(entry + 4);
    if (tag === null || type === null || n === null || !TYPE_SIZE[type]) continue;
    const size = TYPE_SIZE[type] * n;
    const at = size <= 4 ? entry + 8 : r.u32(entry + 8);
    if (at === null || !r.inside(at, size)) continue;
    out.set(tag, { type, count: n, at });
  }
  return out;
}

const asciiOf = (r, e) => r.tiff.toString('latin1', e.at, e.at + e.count).replace(/\0.*$/s, '').trim();
function rationals(r, e, how) {
  const out = [];
  for (let i = 0; i < how; i += 1) {
    const num = r.u32(e.at + i * 8);
    const den = r.u32(e.at + i * 8 + 4);
    if (num === null || !den) return null;
    out.push(num / den);
  }
  return out;
}
function degrees(r, value, ref, positive, negative) {
  if (!value || value.type !== 5 || value.count < 3 || !ref || ref.type !== 2) return null;
  const parts = rationals(r, value, 3);
  const side = asciiOf(r, ref).toUpperCase();
  if (!parts || ![positive, negative].includes(side)) return null;
  const decimal = parts[0] + parts[1] / 60 + parts[2] / 3600;
  return side === negative ? -decimal : decimal;
}

function exifOf(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return {};
  let offset = 2;
  while (offset + 4 <= bytes.length && bytes[offset] === 0xff) {
    const marker = bytes[offset + 1];
    if (marker === 0xda || marker === 0xd9) break; // the picture itself begins: no EXIF after this
    const length = bytes.readUInt16BE(offset + 2);
    if (length < 2) break;
    if (marker === 0xe1 && bytes.toString('latin1', offset + 4, offset + 10) === 'Exif\0\0') {
      return fromTiff(bytes.subarray(offset + 10, offset + 2 + length));
    }
    offset += 2 + length;
  }
  return {};
}

function fromTiff(tiff) {
  const r = tiffReader(tiff);
  if (!r) return {};
  const first = r.u32(4);
  if (first === null) return {};
  const ifd0 = directory(r, first);
  const out = {};
  const exifPointer = ifd0.get(0x8769);
  if (exifPointer) {
    const exif = directory(r, r.u32(exifPointer.at));
    const taken = exif.get(0x9003) || exif.get(0x9004);
    if (taken && taken.type === 2) {
      const m = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(asciiOf(r, taken));
      if (m && Number(m[2]) >= 1 && Number(m[2]) <= 12 && Number(m[3]) >= 1 && Number(m[3]) <= 31) {
        out.takenDay = `${m[1]}-${m[2]}-${m[3]}`;
        out.takenAt = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`; // the camera's own clock: no zone is claimed
      }
    }
  }
  const gpsPointer = ifd0.get(0x8825);
  if (gpsPointer) {
    const gps = directory(r, r.u32(gpsPointer.at));
    const lat = degrees(r, gps.get(2), gps.get(1), 'N', 'S');
    const lng = degrees(r, gps.get(4), gps.get(3), 'E', 'W');
    // (0, 0) is what a camera writes when it had no fix, and an out-of-range number is a corrupt file: neither is a place.
    if (lat !== null && lng !== null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0)) {
      out.lat = Math.round(lat * 1e5) / 1e5;
      out.lng = Math.round(lng * 1e5) / 1e5;
    }
  }
  return out;
}

function readPhotoMeta(bytes) {
  let exif = {};
  try { exif = exifOf(bytes); } catch { exif = {}; }
  return { sha256: sha256(bytes), ...exif };
}

// ── The city's name ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
const CITY_KEYS = ['city', 'town', 'village', 'municipality', 'suburb', 'county'];
const roundForLookup = (n) => Math.round(n * 100) / 100; // two decimals: about a kilometre

/**
 * `lookup(lat, lng)` -> a name or null. `baseUrl` defaults to OpenStreetMap's public service; `enabled: false` makes it always null (and
 * `fetch` is never called). The client name is generic on purpose: no deployment, trip or person is named to the service.
 */
function createPlaceLookup({ fetchImpl = globalThis.fetch, baseUrl = 'https://nominatim.openstreetmap.org', enabled = true, language = 'en', minGapMs = 1100, timeoutMs = 4000, now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  const remembered = new Map();
  let chain = Promise.resolve();
  let last = 0;
  const url = (lat, lng) => `${String(baseUrl).replace(/\/$/, '')}/reverse?format=jsonv2&zoom=10&addressdetails=1&accept-language=${encodeURIComponent(language)}&lat=${lat}&lon=${lng}`;

  async function ask(lat, lng) {
    const wait = last + minGapMs - now();
    if (wait > 0) await sleep(wait);
    last = now();
    const response = await fetchImpl(url(lat, lng), {
      headers: { 'user-agent': 'kinerary-trip-site/1.0', accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const body = await response.json();
    const address = body && typeof body === 'object' ? body.address : null;
    if (!address || typeof address !== 'object') return null;
    for (const key of CITY_KEYS) {
      const value = address[key];
      if (typeof value === 'string' && value.trim()) return textRules.cleanText(value.replace(/[<>]/g, ''), { kind: 'line', max: 80 });
    }
    return null;
  }

  return function lookup(lat, lng) {
    if (!enabled || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return Promise.resolve(null);
    const rLat = roundForLookup(lat);
    const rLng = roundForLookup(lng);
    const key = `${rLat},${rLng}`;
    if (remembered.has(key)) return Promise.resolve(remembered.get(key));
    const job = chain.then(() => ask(rLat, rLng)).catch(() => null).then((name) => {
      // Only an answer is remembered: a failure may be a minute's trouble and is asked again for the next photo.
      if (name) remembered.set(key, name);
      return name;
    });
    chain = job.then(() => undefined, () => undefined);
    return job;
  };
}

// A JPEG without its EXIF and XMP blocks: no position, no camera, no clock. Anything that is not a readable JPEG comes back as it was
// (`stripped: false`), so the caller knows the file may still carry a position.
function stripJpegLocation(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return { bytes, stripped: false };
  const parts = [bytes.subarray(0, 2)];
  let at = 2;
  while (at + 2 <= bytes.length) {
    if (bytes[at] !== 0xff) return { bytes, stripped: false };
    const marker = bytes[at + 1];
    if (marker === 0xff) { at += 1; continue; }
    if (marker === 0xda || marker === 0xd9) { parts.push(bytes.subarray(at)); return { bytes: Buffer.concat(parts), stripped: true }; }
    if (at + 4 > bytes.length) return { bytes, stripped: false };
    const length = bytes.readUInt16BE(at + 2);
    if (length < 2 || at + 2 + length > bytes.length) return { bytes, stripped: false };
    const head = bytes.subarray(at + 4, at + 4 + 29).toString('latin1');
    const dropped = marker === 0xe1 && (head.startsWith('Exif\0') || head.startsWith('http://ns.adobe.com/xap/1.0/'));
    if (!dropped) parts.push(bytes.subarray(at, at + 2 + length));
    at += 2 + length;
  }
  return { bytes, stripped: false };
}

module.exports = { readPhotoMeta, createPlaceLookup, sha256, stripJpegLocation };
