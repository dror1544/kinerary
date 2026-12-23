/**
 * map-snapshot: nothing here touches the network. The fetch, the clock and the sleep are fakes; the PNG bytes a "tile
 * server" returns are built in this file, by an encoder that is independent of the one under test (it applies every PNG
 * filter type, the module's own writes only one).
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, test } from "node:test";
import { deflateSync } from "node:zlib";
import {
  ATTRIBUTION,
  MAP_HEIGHT,
  MAP_WIDTH,
  buildNavLinks,
  chooseViewport,
  createMapDeps,
  decodePng,
  encodePng,
  geocode,
  haversineKm,
  orderStops,
  renderMap,
  strictEncode,
  validPlaceText,
  worldPixel,
  type MapDeps,
  type Stop,
} from "../src/map-snapshot.js";

/* ---------------------------------------------------------------- PNG builder */

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (buf: Buffer) => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type: string, data: Buffer) => {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc(body), 8 + data.length);
  return out;
};
const paeth = (a: number, b: number, c: number) => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

type PngSpec = {
  width: number;
  height: number;
  colorType: 0 | 2 | 3 | 4 | 6;
  depth?: number;
  /** Unfiltered scanlines, each `stride` bytes. */
  rows: Buffer[];
  palette?: number[][];
  alphas?: number[];
  interlace?: number;
  filters?: number[]; // per row; default cycles 0..4
};

function buildPng(spec: PngSpec): Buffer {
  const depth = spec.depth ?? 8;
  const spp = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[spec.colorType];
  const bpp = Math.max(1, (spp * depth) >> 3);
  const raw: number[] = [];
  spec.rows.forEach((row, y) => {
    const filter = spec.filters ? spec.filters[y]! : y % 5;
    raw.push(filter);
    const prev = y > 0 ? spec.rows[y - 1]! : Buffer.alloc(row.length);
    for (let i = 0; i < row.length; i += 1) {
      const a = i >= bpp ? row[i - bpp]! : 0;
      const b = prev[i]!;
      const c = i >= bpp ? prev[i - bpp]! : 0;
      const predict = [0, a, b, (a + b) >> 1, paeth(a, b, c)][filter]!;
      raw.push((row[i]! - predict) & 0xff);
    }
  });
  const header = Buffer.alloc(13);
  header.writeUInt32BE(spec.width, 0);
  header.writeUInt32BE(spec.height, 4);
  header[8] = depth;
  header[9] = spec.colorType;
  header[12] = spec.interlace ?? 0;
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header)];
  if (spec.palette) parts.push(chunk("PLTE", Buffer.from(spec.palette.flat())));
  if (spec.alphas) parts.push(chunk("tRNS", Buffer.from(spec.alphas)));
  parts.push(chunk("IDAT", deflateSync(Buffer.from(raw))), chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}

/** A 256x256 palette tile: a light-green field with a darker diagonal, so a decoded tile is recognisable. */
function paletteTile(): Buffer {
  const rows = Array.from({ length: 256 }, (_, y) => Buffer.from(Array.from({ length: 256 }, (_, x) => ((x + y) % 64 < 4 ? 1 : 0))));
  return buildPng({ width: 256, height: 256, colorType: 3, rows, palette: [[0xc8, 0xe6, 0xb4], [0x70, 0x90, 0x60]] });
}

/* --------------------------------------------------------------------- fakes */

type Call = { url: string; headers: Record<string, string>; redirect: string; at: number };

function fakeNetwork(handler: (url: URL, call: Call) => Promise<Response> | Response) {
  const clock = { t: 1_000_000 };
  const calls: Call[] = [];
  let inflight = 0;
  let peak = 0;
  const deps: MapDeps = createMapDeps({
    now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms;
    },
    userAgent: "test-agent/1.0",
    fetch: async (url, init) => {
      const call: Call = { url, headers: init.headers, redirect: init.redirect, at: clock.t };
      calls.push(call);
      inflight += 1;
      peak = Math.max(peak, inflight);
      try {
        await new Promise((resolve) => setImmediate(resolve));
        return await handler(new URL(url), call);
      } finally {
        inflight -= 1;
      }
    },
  });
  return { deps, calls, clock, peak: () => peak };
}

const nominatim = (table: Record<string, [number, number] | null>) => (url: URL) => {
  if (url.host === "nominatim.openstreetmap.org") {
    const hit = table[url.searchParams.get("q") ?? ""];
    return new Response(JSON.stringify(hit ? [{ lat: String(hit[0]), lon: String(hit[1]), display_name: "Somewhere, Somewhere" }] : []), { status: 200 });
  }
  if (url.host === "tile.openstreetmap.org") return new Response(new Uint8Array(paletteTile()), { status: 200 });
  return new Response("no", { status: 404 });
};

const PLACES: Record<string, [number, number]> = {
  Louvre: [48.8606, 2.3376],
  "Eiffel Tower": [48.8584, 2.2945],
  "Notre-Dame": [48.853, 2.3499],
};

/* --------------------------------------------------------------- place text */

describe("validPlaceText: the rule of shared/chat-blocks.js placeText, on the text itself", () => {
  const require = createRequire(import.meta.url);
  const shared = require("../../../shared/chat-blocks.js") as { parseBlocks?: (text: string) => { blocks: Array<{ target?: { id: string } }> } };

  test("accepts names, collapses spaces, counts code points", () => {
    assert.equal(validPlaceText("  Eiffel   Tower "), "Eiffel Tower");
    assert.equal(validPlaceText("מוזיאון הלובר"), "מוזיאון הלובר");
    assert.equal(validPlaceText("אב"), "אב");
    assert.equal(validPlaceText("😀😀"), "😀😀", "two code points is two characters");
    assert.equal(validPlaceText("a".repeat(90))?.length, 90);
  });

  test("refuses too short, too long, controls, format and bidi characters, angle brackets, and non-strings", () => {
    const bad = ["", "a", " a ", "a".repeat(91), "ab\ncd", "ab\tcd", "ab\u0000cd", "ab​cd", "ab‮cd", "ab cd", "ab cd", "a<b>c", "<script>", "ab­cd"];
    for (const value of bad) assert.equal(validPlaceText(value), null, JSON.stringify(value));
    for (const value of [null, undefined, 12, {}, ["ab"]]) assert.equal(validPlaceText(value), null);
  });

  test("agrees with the chat token rule: whatever the token parser refuses as a place, this refuses too", () => {
    // A navigate token for a place is only a block when placeText accepts the percent-encoded text.
    if (!shared.parseBlocks) return assert.fail("shared/chat-blocks.js no longer exports parseBlocks; update this parity test");
    const cases = ["Eiffel Tower", "מוזיאון הלובר", "ab\ncd", "a<b>c", "a", "a".repeat(91), "ab‮cd", "ab\tcd"];
    for (const text of cases) {
      const token = `[[action:navigate place:${encodeURIComponent(text)}]]`;
      const accepted: boolean = shared.parseBlocks(token).blocks.length > 0;
      assert.equal(validPlaceText(text) !== null, accepted, `${JSON.stringify(text)} accepted=${accepted}`);
    }
  });
});

/* ----------------------------------------------------------------- geocoding */

describe("geocode", () => {
  test("asks Nominatim for the place text only, with the app's User-Agent, no redirects, and returns lat/lng/label", async () => {
    const net = fakeNetwork(nominatim({ Louvre: [48.8606, 2.3376] }));
    const hit = await geocode("Louvre", net.deps);
    assert.deepEqual(hit, { lat: 48.8606, lng: 2.3376, label: "Somewhere, Somewhere" });
    assert.equal(net.calls.length, 1);
    const url = new URL(net.calls[0]!.url);
    assert.equal(url.origin + url.pathname, "https://nominatim.openstreetmap.org/search");
    assert.deepEqual([...url.searchParams.keys()].sort(), ["format", "limit", "q"]);
    assert.equal(url.searchParams.get("format"), "jsonv2");
    assert.equal(url.searchParams.get("limit"), "1");
    assert.equal(net.calls[0]!.headers["User-Agent"], "test-agent/1.0");
    assert.equal(net.calls[0]!.redirect, "manual");
  });

  test("the default User-Agent names the app and nothing else; an env var overrides it", () => {
    const saved = process.env.MAP_SNAPSHOT_USER_AGENT;
    try {
      delete process.env.MAP_SNAPSHOT_USER_AGENT;
      assert.equal(createMapDeps().userAgent, "kinerary-relay/1.0");
      process.env.MAP_SNAPSHOT_USER_AGENT = "someapp/2 (ops@example.test)";
      assert.equal(createMapDeps().userAgent, "someapp/2 (ops@example.test)");
    } finally {
      if (saved === undefined) delete process.env.MAP_SNAPSHOT_USER_AGENT;
      else process.env.MAP_SNAPSHOT_USER_AGENT = saved;
    }
  });

  test("F-929-1: text that carries a precise coordinate is never sent, whole or in parts; the bare pair still pins exactly", async () => {
    const net = fakeNetwork(nominatim({}));
    for (const text of [
      "Villa X, 9.7568959, 99.9664853",
      "Villa X (9.7568959, 99.9664853)",
      "Villa X 9.7568959N 99.9664853E",
      "9.7568959, 99.9664853, Villa X",
      "Villa X 9.7568959 99.9664853",
      "Villa X, 9.7568959",
    ]) assert.equal(await geocode(text, net.deps), null, text);
    assert.equal(net.calls.length, 0);
    const exact = await geocode("9.7568959, 99.9664853", net.deps);
    assert.equal(exact?.lat, 9.7568959);
    assert.equal(net.calls.length, 0);
  });

  test("a refused text is never sent", async () => {
    const net = fakeNetwork(nominatim({}));
    for (const text of ["a", "a<b>", "x\ny", "z".repeat(91)]) assert.equal(await geocode(text, net.deps), null);
    assert.equal(net.calls.length, 0);
  });

  test("successes are cached for 24 hours (case-insensitively); the cache expires; failures are not cached", async () => {
    const net = fakeNetwork(nominatim({ Louvre: [48.8606, 2.3376], Nowhere: null }));
    assert.ok(await geocode("Louvre", net.deps));
    assert.ok(await geocode("louvre", net.deps));
    assert.equal(net.calls.length, 1, "second lookup is served from the cache");
    net.clock.t += 24 * 3600 * 1000 + 1;
    assert.ok(await geocode("Louvre", net.deps));
    assert.equal(net.calls.length, 2, "after a day it is asked again");

    assert.equal(await geocode("Nowhere", net.deps), null);
    assert.equal(await geocode("Nowhere", net.deps), null);
    assert.equal(net.calls.filter((c) => c.url.includes("Nowhere")).length, 2, "a miss is asked again, not remembered");
  });

  test("the cache is bounded", async () => {
    const net = fakeNetwork((url) => new Response(JSON.stringify([{ lat: "1", lon: "1" }]), { status: 200 }));
    for (let i = 0; i < 205; i += 1) await geocode(`place number ${i}`, net.deps);
    assert.equal(net.calls.length, 205);
    await geocode("place number 204", net.deps);
    assert.equal(net.calls.length, 205, "the newest is still cached");
    await geocode("place number 0", net.deps);
    assert.equal(net.calls.length, 206, "the oldest was evicted");
  });

  test("at most one request a second, however many are asked at once", async () => {
    const net = fakeNetwork((url) => new Response(JSON.stringify([{ lat: "1", lon: "1" }]), { status: 200 }));
    await Promise.all(["alpha", "bravo", "charlie", "delta"].map((p) => geocode(p, net.deps)));
    assert.equal(net.calls.length, 4);
    assert.equal(net.peak(), 1, "never two in flight");
    for (let i = 1; i < net.calls.length; i += 1) assert.ok(net.calls[i]!.at - net.calls[i - 1]!.at >= 1000, `gap before call ${i}`);
  });

  test("never throws and answers null: error status, redirect, junk, empty, out of range, wrong types, a throwing fetch", async () => {
    const answers: Array<() => Response | Promise<Response>> = [
      () => new Response("x", { status: 500 }),
      () => new Response("", { status: 302, headers: { location: "https://elsewhere.test/" } }),
      () => new Response("not json", { status: 200 }),
      () => new Response("[]", { status: 200 }),
      () => new Response(JSON.stringify([{ lat: "91", lon: "0" }]), { status: 200 }),
      () => new Response(JSON.stringify([{ lat: "x", lon: "0" }]), { status: 200 }),
      () => new Response(JSON.stringify([{ lat: null, lon: null }]), { status: 200 }),
      () => new Response(JSON.stringify({ lat: "1", lon: "1" }), { status: 200 }),
      () => {
        throw new Error("network down");
      },
    ];
    for (const [i, answer] of answers.entries()) {
      const net = fakeNetwork(() => answer());
      assert.equal(await geocode("Some Place", net.deps), null, `case ${i}`);
    }
  });

  test("a stalled answer ends at the timeout, body read included, and a body that is too large is refused", async () => {
    const stalled = fakeNetwork(() => new Promise<Response>(() => {}));
    stalled.deps.geocodeTimeoutMs = 30;
    const t0 = Date.now();
    assert.equal(await geocode("Some Place", stalled.deps), null);
    assert.ok(Date.now() - t0 < 1000);

    const slowBody = fakeNetwork(() => new Response(new ReadableStream({ start() {} }), { status: 200 }));
    slowBody.deps.geocodeTimeoutMs = 30;
    assert.equal(await geocode("Some Place", slowBody.deps), null, "headers arrived, body never did");

    const huge = fakeNetwork(() => new Response(`[{"lat":"1","lon":"1","display_name":"${"x".repeat(70_000)}"}]`, { status: 200 }));
    assert.equal(await geocode("Some Place", huge.deps), null);
  });
});

/* ------------------------------------------------------- geocoding: the fallback chain */

describe("geocode: a comma-separated name that misses falls back, at most three queries (2026-12-23)", () => {
  const FULL = "Fisherman's Restaurant and Bar, Baan Tai, Koh Phangan";
  const queries = (net: { calls: Array<{ url: string }> }) => net.calls.map((c) => new URL(c.url).searchParams.get("q"));

  test("the full text hits: one query, not approximate", async () => {
    const net = fakeNetwork(nominatim({ [FULL]: [9.7, 100.0] }));
    const hit = await geocode(FULL, net.deps);
    assert.equal(hit?.lat, 9.7);
    assert.equal(hit?.approximate, undefined);
    assert.deepEqual(queries(net), [FULL]);
  });

  test("the full text misses: first + last segment is tried next, and a hit there is not approximate", async () => {
    const net = fakeNetwork(nominatim({ "Fisherman's Restaurant and Bar, Koh Phangan": [9.71, 100.01] }));
    const hit = await geocode(FULL, net.deps);
    assert.deepEqual([hit?.lat, hit?.lng], [9.71, 100.01]);
    assert.equal(hit?.approximate, undefined);
    assert.deepEqual(queries(net), [FULL, "Fisherman's Restaurant and Bar, Koh Phangan"]);
  });

  test("the text without its first segment is an AREA hit and is marked approximate; three queries, the one-a-second spacing kept", async () => {
    const net = fakeNetwork(nominatim({ "Baan Tai, Koh Phangan": [9.72, 100.02] }));
    const hit = await geocode(FULL, net.deps);
    assert.deepEqual([hit?.lat, hit?.lng, hit?.approximate], [9.72, 100.02, true]);
    assert.deepEqual(queries(net), [FULL, "Fisherman's Restaurant and Bar, Koh Phangan", "Baan Tai, Koh Phangan"]);
    assert.equal(net.peak(), 1);
    for (let i = 1; i < net.calls.length; i += 1) assert.ok(net.calls[i]!.at - net.calls[i - 1]!.at >= 1000, `gap before call ${i}`);
  });

  test("all three miss: null, no fourth query", async () => {
    const net = fakeNetwork(nominatim({}));
    assert.equal(await geocode(FULL, net.deps), null);
    assert.equal(net.calls.length, 3);
  });

  test("two segments: the full text, then the last segment alone as an area; no duplicate query", async () => {
    const net = fakeNetwork(nominatim({ "Koh Phangan": [9.73, 100.03] }));
    const hit = await geocode("Fisherman's, Koh Phangan", net.deps);
    assert.equal(hit?.approximate, true);
    assert.deepEqual(queries(net), ["Fisherman's, Koh Phangan", "Koh Phangan"]);
  });

  test("no comma: exactly one query, as before; empty and too-short segments are dropped", async () => {
    const plain = fakeNetwork(nominatim({}));
    assert.equal(await geocode("Nowhere at all", plain.deps), null);
    assert.equal(plain.calls.length, 1);
    const ragged = fakeNetwork(nominatim({}));
    assert.equal(await geocode("Cafe X, , a, Paris", ragged.deps), null);
    for (const q of queries(ragged)) assert.ok(validPlaceText(q), `a refused text was sent: ${q}`);
    assert.ok(ragged.calls.length <= 3);
    assert.ok(queries(ragged).every((q, i, all) => all.indexOf(q) === i), "no query twice");
  });

  test("a transport failure on the full text ends the chain: nothing approximate is invented from a timeout, and nothing is cached", async () => {
    for (const answer of [() => new Response("x", { status: 429 }), () => new Response("not json", { status: 200 }), () => { throw new Error("down"); }]) {
      const net = fakeNetwork(() => answer());
      assert.equal(await geocode(FULL, net.deps), null);
      assert.equal(net.calls.length, 1, "no fallback after a failure");
      assert.equal(net.deps.state.geocodeCache.size, 0);
    }
    const stalled = fakeNetwork(() => new Promise<Response>(() => {}));
    stalled.deps.geocodeTimeoutMs = 30;
    assert.equal(await geocode(FULL, stalled.deps), null);
    assert.equal(stalled.calls.length, 1);
  });

  test("a hit is cached under the ORIGINAL text, approximate flag included", async () => {
    const net = fakeNetwork(nominatim({ "Baan Tai, Koh Phangan": [9.72, 100.02] }));
    await geocode(FULL, net.deps);
    assert.equal(net.calls.length, 3);
    const again = await geocode(FULL.toUpperCase(), net.deps);
    assert.equal(again?.approximate, true, "still approximate from the cache");
    assert.equal(net.calls.length, 3, "no new query");
  });

  test("a second caller that finds it while this one waits its turn is not asked for again", async () => {
    const net = fakeNetwork(nominatim({ "Baan Tai, Koh Phangan": [9.72, 100.02] }));
    const both = await Promise.all([geocode(FULL, net.deps), geocode(FULL, net.deps)]);
    assert.ok(both[0] && both[1]);
    // Interleaved: A1 B1 A2 B2 A3 (hit, cached under the original text); B's third attempt finds it in the cache and asks nothing.
    assert.equal(net.calls.length, 5, "the second caller's third query was saved");
  });

  test("the chain stops when the shared line is full, rather than queueing more", async () => {
    const net = fakeNetwork(nominatim({ "Baan Tai, Koh Phangan": [9.72, 100.02] }));
    net.deps.state.pending = 16;
    assert.equal(await geocode(FULL, net.deps), null, "the first attempt is made, the fallbacks are not");
    assert.equal(net.calls.length, 1);
  });

  test("only place text leaves: each query is a part of the text the model passed", async () => {
    const net = fakeNetwork(nominatim({}));
    await geocode(FULL, net.deps);
    for (const q of queries(net)) for (const part of q!.split(", ")) assert.ok(FULL.includes(part));
  });
});

describe("geocode: plain \"lat, lng\" text is used as it is, with no network", () => {
  test("two decimal numbers in range", async () => {
    const net = fakeNetwork(nominatim({}));
    const hit = await geocode("9.7568959, 99.9664853", net.deps);
    assert.deepEqual(hit, { lat: 9.7568959, lng: 99.9664853 });
    assert.equal(net.calls.length, 0);
    assert.equal(net.deps.state.pending, 0);
    const spaced = await geocode(" -33.8688,151.2093 ", net.deps);
    assert.deepEqual(spaced, { lat: -33.8688, lng: 151.2093 });
    assert.equal(net.calls.length, 0);
  });

  test("out of range, one number, or integers: not coordinates, looked up as a name", async () => {
    for (const text of ["91.5, 20.5", "10.5, 181.2", "10, 20", "9.75, 99.96, Koh Phangan", "9.75 99.96"]) {
      const net = fakeNetwork(nominatim({}));
      assert.equal(await geocode(text, net.deps), null, text);
      assert.ok(net.calls.length >= 1, `${text} was looked up`);
    }
  });

  test("a render with coordinates as a stop draws it, names it as given, and makes no geocoder request for it", async () => {
    const net = fakeNetwork(nominatim({ Louvre: [48.8606, 2.3376] }));
    const result = await renderMap({ places: ["Louvre", "48.8584, 2.2945"], mode: "walk" }, net.deps);
    assert.ok(result.ok);
    if (!result.ok) return;
    assert.deepEqual(result.missing, []);
    assert.equal(net.calls.filter((c) => new URL(c.url).host === "nominatim.openstreetmap.org").length, 1, "only Louvre was asked for");
    const pin = result.places.find((p) => p.name === "48.8584, 2.2945");
    assert.deepEqual([pin?.lat, pin?.lng], [48.8584, 2.2945]);
    assert.equal(pin?.address, undefined);
  });
});

describe("renderMap: an approximate stop is reported, in the tool result only", () => {
  const table = { "Cafe Du Nord, Baan Tai, Koh Phangan": null, "Baan Tai, Koh Phangan": [9.72, 100.02] as [number, number], "Thong Sala Pier": [9.6975, 100.0125] as [number, number] };

  test("order carries approximate: true for the area hit and nothing for an exact one; places never carry the field", async () => {
    const net = fakeNetwork(nominatim(table));
    const result = await renderMap({ places: ["Thong Sala Pier", "Cafe Du Nord, Baan Tai, Koh Phangan"], mode: "walk" }, net.deps);
    assert.ok(result.ok);
    if (!result.ok) return;
    assert.deepEqual(result.order.map((o) => [o.name, o.approximate]), [["Thong Sala Pier", undefined], ["Cafe Du Nord, Baan Tai, Koh Phangan", true]]);
    assert.ok(!("approximate" in result.order[0]!), "an exact stop has no such key");
    assert.ok(result.places.every((p) => Object.keys(p).every((k) => ["n", "name", "address", "lat", "lng"].includes(k))), "the site's card gets the shape it had");
    assert.deepEqual(result.missing, []);
  });

  test("a place found by no query is missing; with the others found the render still succeeds", async () => {
    const net = fakeNetwork(nominatim(table));
    const result = await renderMap({ places: ["Thong Sala Pier", "Nobody, Nowhere, Nothing"], mode: "walk" }, net.deps);
    assert.ok(result.ok);
    if (!result.ok) return;
    assert.deepEqual(result.missing, ["Nobody, Nowhere, Nothing"]);
  });

  test("all places missing is still NO_PLACES_FOUND", async () => {
    const net = fakeNetwork(nominatim({}));
    assert.deepEqual(await renderMap({ places: ["Nobody, Nowhere, Nothing"], mode: "walk" }, net.deps), { ok: false, error: "NO_PLACES_FOUND" });
  });

  test("a full-size request of eight comma names on an idle line is not BUSY: the fallback attempts are not pre-charged", async () => {
    const net = fakeNetwork(nominatim({ "Baan Tai, Koh Phangan": [9.72, 100.02] }));
    const places = Array.from({ length: 8 }, (_, i) => `Cafe ${i}, Baan Tai, Koh Phangan`);
    const result = await renderMap({ places, mode: "walk" }, net.deps);
    assert.ok(result.ok, JSON.stringify(result.ok ? "" : result));
  });
});

/* ------------------------------------------------------------------ ordering */

describe("orderStops", () => {
  const stop = (name: string, lat: number, lng: number): Stop => ({ name, lat, lng });
  // Four stops on a line east of the origin, given out of order.
  const far = stop("far", 0, 0.03);
  const near = stop("near", 0, 0.01);
  const mid = stop("mid", 0, 0.02);
  const end = stop("end", 0, 0.045);

  test("from an origin: the closest first, then the nearest remaining each time", () => {
    const out = orderStops([far, end, near, mid], { lat: 0, lng: 0 }, "walk");
    assert.deepEqual(out.map((s) => s.name), ["near", "mid", "far", "end"]);
    assert.deepEqual(out.map((s) => s.n), [1, 2, 3, 4]);
    assert.ok(Math.abs(out[0]!.km - haversineKm({ lat: 0, lng: 0 }, near)) < 1e-9);
    assert.ok(Math.abs(out[1]!.km - haversineKm(near, mid)) < 1e-9, "leg distance is from the previous stop");
  });

  test("with no origin: starts at the first stop given, which has no leg", () => {
    const out = orderStops([far, end, near, mid], undefined, "drive");
    assert.equal(out[0]!.name, "far");
    assert.equal(out[0]!.km, 0);
    assert.deepEqual(out.map((s) => s.name), ["far", "mid", "near", "end"], "far -> mid (0.01) -> near (0.01) -> end");
  });

  test("a tie goes to the earlier input; the result is deterministic and the input is not changed", () => {
    const a = stop("a", 0, 0.01);
    const b = stop("b", 0, -0.01);
    const input = [a, b];
    const first = orderStops(input, { lat: 0, lng: 0 }, "walk");
    assert.deepEqual(orderStops(input, { lat: 0, lng: 0 }, "walk"), first);
    assert.equal(first[0]!.name, "a");
    assert.equal(orderStops([b, a], { lat: 0, lng: 0 }, "walk")[0]!.name, "b");
    assert.deepEqual(input, [a, b]);
  });

  test("mode does not change the order", () => {
    assert.deepEqual(orderStops([far, near, mid], { lat: 0, lng: 0 }, "walk"), orderStops([far, near, mid], { lat: 0, lng: 0 }, "drive"));
  });

  test("1..8 stops; 0 or 9 is a RangeError", () => {
    assert.equal(orderStops([near], undefined, "walk").length, 1);
    const eight = Array.from({ length: 8 }, (_, i) => stop(`s${i}`, 0, i / 100));
    assert.equal(orderStops(eight, undefined, "walk").length, 8);
    assert.throws(() => orderStops([], undefined, "walk"), RangeError);
    assert.throws(() => orderStops([...eight, near], undefined, "walk"), RangeError);
  });

  test("haversine: one degree of latitude is about 111 km", () => {
    assert.ok(Math.abs(haversineKm({ lat: 0, lng: 0 }, { lat: 1, lng: 0 }) - 111.19) < 0.1);
  });
});

/* --------------------------------------------------------------------- links */

describe("buildNavLinks", () => {
  const stops = [{ name: "Louvre" }, { name: "Café (Marly)" }, { name: "Tour d'Eiffel*" }];

  test("route link: waypoints joined by a pipe, every value strictly encoded, travelmode from mode, no origin when none given", () => {
    const links = buildNavLinks(stops, undefined, "walk");
    assert.equal(
      links.googleRoute,
      "https://www.google.com/maps/dir/?api=1&destination=Tour%20d%27Eiffel%2A&waypoints=Louvre|Caf%C3%A9%20%28Marly%29&travelmode=walking",
    );
    assert.match(buildNavLinks(stops, undefined, "drive").googleRoute, /travelmode=driving$/);
    assert.ok(!/origin=/.test(links.googleRoute));
  });

  test("an origin never goes into the route link (it is posted into a chat); one stop has no waypoints", () => {
    const links = buildNavLinks([{ name: "Louvre" }], { lat: 48.85, lng: 2.35 }, "walk");
    assert.equal(links.googleRoute, "https://www.google.com/maps/dir/?api=1&destination=Louvre&travelmode=walking");
  });

  test("first-stop links use the place text", () => {
    const links = buildNavLinks(stops, undefined, "walk");
    assert.equal(links.googleFirst, "https://www.google.com/maps/search/?api=1&query=Louvre");
    assert.equal(links.waze, "https://waze.com/ul?q=Louvre&navigate=yes");
    assert.equal(buildNavLinks([{ name: "מוזיאון" }], undefined, "walk").waze, `https://waze.com/ul?q=${encodeURIComponent("מוזיאון")}&navigate=yes`);
  });

  test("a name cannot add a parameter or break out of its value", () => {
    const links = buildNavLinks([{ name: "a&travelmode=driving#x" }, { name: "b|c" }], undefined, "walk");
    assert.ok(!links.googleRoute.includes("#"));
    assert.equal(new URL(links.googleRoute).searchParams.get("travelmode"), "walking");
    assert.equal(new URL(links.googleRoute).searchParams.get("waypoints"), "a&travelmode=driving#x");
    assert.equal(new URL(links.googleRoute).searchParams.get("destination"), "b|c");
    assert.equal(strictEncode("!'()*"), "%21%27%28%29%2A");
  });
});

/* ----------------------------------------------------------------------- PNG */

describe("PNG decode and encode", () => {
  const rows = (w: number, h: number, bytesPerPixel: number) =>
    Array.from({ length: h }, (_, y) => Buffer.from(Array.from({ length: w * bytesPerPixel }, (_, i) => (y * 37 + i * 11 + (i % 3) * 5) & 0xff)));

  test("colour types 0, 2, 4, 6 at 8 bits, every filter type, come back as the pixels that went in", () => {
    for (const [colorType, spp] of [[0, 1], [2, 3], [4, 2], [6, 4]] as const) {
      const data = rows(13, 11, spp);
      const png = decodePng(buildPng({ width: 13, height: 11, colorType, rows: data }));
      assert.equal(png.width, 13);
      assert.equal(png.height, 11);
      for (let y = 0; y < 11; y += 1) {
        for (let x = 0; x < 13; x += 1) {
          const px = data[y]!.subarray(x * spp, x * spp + spp);
          const got = png.data.subarray((y * 13 + x) * 4, (y * 13 + x) * 4 + 4);
          const expected = colorType === 0 ? [px[0], px[0], px[0], 255] : colorType === 2 ? [px[0], px[1], px[2], 255] : colorType === 4 ? [px[0], px[0], px[0], px[1]] : [...px];
          assert.deepEqual([...got], expected, `type ${colorType} at ${x},${y}`);
        }
      }
    }
  });

  test("palette at 1, 2, 4 and 8 bits, with transparency", () => {
    const palette = [[10, 20, 30], [200, 100, 50], [1, 2, 3], [250, 250, 250]];
    const width = 9;
    const pick = (x: number, y: number) => (x + y) % 2; // indexes 0/1 fit every depth
    for (const depth of [1, 2, 4, 8]) {
      const stride = Math.ceil((width * depth) / 8);
      const data = Array.from({ length: 4 }, (_, y) => {
        const row = Buffer.alloc(stride);
        for (let x = 0; x < width; x += 1) {
          const bit = x * depth;
          row[bit >> 3] = row[bit >> 3]! | (pick(x, y) << (8 - depth - (bit & 7)));
        }
        return row;
      });
      const png = decodePng(buildPng({ width, height: 4, colorType: 3, depth, rows: data, palette, alphas: [255, 128] }));
      for (let y = 0; y < 4; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const i = pick(x, y);
          assert.deepEqual([...png.data.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)], [...palette[i]!, i === 0 ? 255 : 128], `depth ${depth} at ${x},${y}`);
        }
      }
    }
  });

  test("interlaced, oversized, 16-bit, truncated, corrupt and non-PNG input is refused", () => {
    const ok = { width: 4, height: 4, colorType: 2 as const, rows: rows(4, 4, 3) };
    assert.doesNotThrow(() => decodePng(buildPng(ok)));
    assert.throws(() => decodePng(buildPng({ ...ok, interlace: 1 })), /interlaced/);
    assert.throws(() => decodePng(buildPng({ width: 513, height: 2, colorType: 0, rows: rows(513, 2, 1) })), /too large/);
    assert.throws(() => decodePng(buildPng({ width: 2, height: 513, colorType: 0, rows: rows(2, 513, 1) })), /too large/);
    assert.throws(() => decodePng(buildPng({ ...ok, depth: 16 })), /bit depth/);
    const good = buildPng(ok);
    assert.throws(() => decodePng(good.subarray(0, good.length - 20)));
    assert.throws(() => decodePng(Buffer.from("GIF89a....................................")));
    assert.throws(() => decodePng(Buffer.alloc(0)));
    // pixel data longer than the header says: the inflate limit stops it
    const bomb = buildPng({ width: 2, height: 2, colorType: 0, rows: rows(2, 2, 1) });
    const bigIdat = chunk("IDAT", deflateSync(Buffer.alloc(5_000_000)));
    const head = bomb.subarray(0, 8 + 25);
    assert.throws(() => decodePng(Buffer.concat([head, bigIdat, chunk("IEND", Buffer.alloc(0))])));
    // palette index past the palette
    assert.throws(() => decodePng(buildPng({ width: 1, height: 1, colorType: 3, rows: [Buffer.from([5])], palette: [[0, 0, 0]], filters: [0] })), /palette index/);
  });

  test("encode then decode returns the pixels; opaque images are written as RGB, others as RGBA", () => {
    const width = 20;
    const height = 7;
    const data = new Uint8Array(width * height * 4);
    for (let i = 0; i < data.length; i += 1) data[i] = i % 4 === 3 ? 255 : (i * 7) & 0xff;
    const png = encodePng({ width, height, data });
    assert.equal(png[25], 2, "colour type RGB");
    assert.deepEqual([...decodePng(png).data], [...data]);
    data[3] = 100;
    const withAlpha = encodePng({ width, height, data });
    assert.equal(withAlpha[25], 6);
    assert.deepEqual([...decodePng(withAlpha).data], [...data]);
    assert.throws(() => encodePng({ width: 2, height: 2, data: new Uint8Array(3) }), RangeError);
  });
});

/* ------------------------------------------------------------------ viewport */

describe("chooseViewport", () => {
  test("a single place is zoom 16 and the tiles are exactly those the picture covers", () => {
    const view = chooseViewport([PLACES.Louvre!].map(([lat, lng]) => ({ lat, lng })))!;
    assert.equal(view.zoom, 16);
    assert.ok(view.tiles.length >= 2 && view.tiles.length <= 12);
    const xs = view.tiles.map((t) => t.x);
    const ys = view.tiles.map((t) => t.y);
    assert.equal(Math.min(...xs), Math.floor(view.left / 256));
    assert.equal(Math.max(...xs), Math.floor((view.left + MAP_WIDTH - 1) / 256));
    assert.equal(Math.min(...ys), Math.floor(view.top / 256));
    assert.equal(Math.max(...ys), Math.floor((view.top + MAP_HEIGHT - 1) / 256));
    assert.equal(view.tiles.length, (Math.max(...xs) - Math.min(...xs) + 1) * (Math.max(...ys) - Math.min(...ys) + 1), "a full rectangle, no extras");
  });

  test("several places: the highest zoom at which all of them, with a margin, are inside the picture; clamped to 3..18", () => {
    const points = Object.values(PLACES).map(([lat, lng]) => ({ lat, lng }));
    const view = chooseViewport(points)!;
    assert.ok(view.zoom >= 3 && view.zoom <= 18);
    for (const p of points) {
      const w = worldPixel(p, view.zoom);
      assert.ok(w.x - view.left >= 56 && w.x - view.left <= MAP_WIDTH - 56, "x inside the margin");
      assert.ok(w.y - view.top >= 56 && w.y - view.top <= MAP_HEIGHT - 56, "y inside the margin");
    }
    // one zoom closer would not fit
    const closer = points.map((p) => worldPixel(p, view.zoom + 1));
    const spanX = Math.max(...closer.map((p) => p.x)) - Math.min(...closer.map((p) => p.x));
    const spanY = Math.max(...closer.map((p) => p.y)) - Math.min(...closer.map((p) => p.y));
    assert.ok(view.zoom === 18 || spanX > MAP_WIDTH - 112 || spanY > MAP_HEIGHT - 112, "the zoom is the highest that fits");
    assert.equal(chooseViewport([{ lat: 10, lng: 10 }, { lat: 10.00001, lng: 10 }])!.zoom, 18);
  });

  test("points too far apart to fit at zoom 3 have no viewport; at most 12 tiles for every case", () => {
    assert.equal(chooseViewport([{ lat: 48.85, lng: 2.35 }, { lat: -33.86, lng: 151.2 }]), null);
    for (const [lat = 0, lng = 0] of [[0, 0], [48.8606, 2.3376], [-33.9, 151.2], [64, -22], [-54, -68], [83, 12], [51.5, 0]]) {
      for (const dx of [0, 0.001, 0.05, 0.5, 5]) {
        const view = chooseViewport([{ lat, lng }, { lat: lat + dx / 2, lng: lng + dx }]);
        if (view) assert.ok(view.tiles.length <= 12 && view.tiles.length >= 1);
      }
    }
  });
});

/* ------------------------------------------------------------------ renderMap */

const pixel = (png: Buffer, x: number, y: number) => {
  const d = decodePng(png, 1024);
  const o = (y * d.width + x) * 4;
  return [...d.data.subarray(o, o + 3)];
};

describe("renderMap", () => {
  test("three places and an origin: a 600x400 PNG, numbered order with legs, links, nothing missing; only place text leaves", async () => {
    const net = fakeNetwork(nominatim(PLACES));
    const origin = { lat: 48.8589, lng: 2.3469 };
    const result = await renderMap({ places: ["Eiffel Tower", "Louvre", "Notre-Dame"], origin, mode: "walk" }, net.deps);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    const decoded = decodePng(result.png, 1024);
    assert.deepEqual([decoded.width, decoded.height], [MAP_WIDTH, MAP_HEIGHT]);
    assert.deepEqual(result.missing, []);
    assert.equal(result.tilesFailed, 0);
    assert.deepEqual(result.order.map((o) => o.n), [1, 2, 3]);
    assert.equal(result.order[0]!.name, "Notre-Dame", "closest to the origin first");
    assert.ok(result.order.every((o) => o.km > 0));
    assert.ok(!/origin=|48\.8589|2\.3469/.test(result.links.googleRoute), "the asker's position is not in the link");

    // What went out: place names to Nominatim, tile numbers to the tile server, the origin nowhere.
    const hosts = new Set(net.calls.map((c) => new URL(c.url).host));
    assert.deepEqual([...hosts].sort(), ["nominatim.openstreetmap.org", "tile.openstreetmap.org"]);
    for (const call of net.calls) {
      assert.ok(!call.url.includes("48.8589") && !call.url.includes("2.3469") && !call.url.includes("48.8589".replace(".", "%2E")), `origin in ${call.url}`);
      assert.equal(call.headers["User-Agent"], "test-agent/1.0");
      assert.equal(call.redirect, "manual");
    }
    const geocodes = net.calls.filter((c) => c.url.includes("nominatim")).map((c) => new URL(c.url).searchParams.get("q")).sort();
    assert.deepEqual(geocodes, ["Eiffel Tower", "Louvre", "Notre-Dame"]);
  });

  test("fetches exactly the tiles the picture covers, two at a time, once each", async () => {
    const net = fakeNetwork(nominatim(PLACES));
    const result = await renderMap({ places: ["Louvre", "Notre-Dame"], mode: "walk" }, net.deps);
    assert.equal(result.ok, true);
    const view = chooseViewport([PLACES.Louvre!, PLACES["Notre-Dame"]!].map(([lat, lng]) => ({ lat, lng })))!;
    const asked = net.calls.filter((c) => c.url.includes("tile.")).map((c) => new URL(c.url).pathname).sort();
    const wanted = view.tiles.map((t) => `/${view.zoom}/${t.x}/${t.y}.png`).sort();
    assert.deepEqual(asked, wanted);
    assert.ok(asked.length <= 12);
    assert.ok(net.peak() <= 2);
  });

  test("a second map over the same ground is served from the tile cache", async () => {
    const net = fakeNetwork(nominatim(PLACES));
    await renderMap({ places: ["Louvre"], mode: "walk" }, net.deps);
    const first = net.calls.length;
    await renderMap({ places: ["Louvre"], mode: "walk" }, net.deps);
    assert.equal(net.calls.length, first, "no geocode, no tile asked again");
  });

  test("a place that cannot be found is skipped and reported; none found is NO_PLACES_FOUND and draws nothing", async () => {
    const net = fakeNetwork(nominatim({ Louvre: [48.8606, 2.3376] }));
    const some = await renderMap({ places: ["Louvre", "Atlantis"], mode: "drive" }, net.deps);
    assert.equal(some.ok && some.missing.join(), "Atlantis");
    assert.equal(some.ok && some.order.length, 1);
    const none = fakeNetwork(nominatim({}));
    assert.deepEqual(await renderMap({ places: ["Atlantis", "Lemuria"], mode: "walk" }, none.deps), { ok: false, error: "NO_PLACES_FOUND" });
    assert.equal(none.calls.filter((c) => c.url.includes("tile.")).length, 0, "no tile asked for a map that is not drawn");
  });

  test("a tile that fails is a grey square and the map still renders; a bad tile body counts as failed", async () => {
    for (const bad of [() => new Response("", { status: 503 }), () => new Response("not a png", { status: 200 }), () => { throw new Error("down"); }]) {
      const net = fakeNetwork((url, call) => (url.host === "tile.openstreetmap.org" ? bad() : nominatim({ Louvre: [48.8606, 2.3376] })(url)));
      const result = await renderMap({ places: ["Louvre"], mode: "walk" }, net.deps);
      assert.equal(result.ok, true);
      if (!result.ok) return;
      assert.ok(result.tilesFailed >= 2);
      assert.deepEqual(pixel(result.png, 5, 5), [0xe6, 0xe6, 0xe6]);
    }
  });

  test("an interlaced or oversized tile is treated as failed", async () => {
    const interlaced = buildPng({ width: 256, height: 256, colorType: 0, rows: Array.from({ length: 256 }, () => Buffer.alloc(256)), interlace: 1 });
    const net = fakeNetwork((url) => (url.host === "tile.openstreetmap.org" ? new Response(new Uint8Array(interlaced), { status: 200 }) : nominatim({ Louvre: [48.8606, 2.3376] })(url)));
    const result = await renderMap({ places: ["Louvre"], mode: "walk" }, net.deps);
    assert.equal(result.ok && result.tilesFailed > 0, true);
  });

  test("drawing: tile ground, a pin at the place, a blue dot with a white ring at the origin, a lightened attribution strip", async () => {
    const net = fakeNetwork(nominatim({ Louvre: [48.8606, 2.3376] }));
    const origin = { lat: 48.8606 + 0.0006, lng: 2.3376 - 0.0012 };
    const result = await renderMap({ places: ["Louvre"], origin, mode: "walk" }, net.deps);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    // The picture shows the asker's position rounded to a 0.01-degree grid (it is stored and posted into a chat).
    const shown = { lat: Math.round(origin.lat / 0.01) * 0.01, lng: Math.round(origin.lng / 0.01) * 0.01 };
    const view = chooseViewport([shown, { lat: 48.8606, lng: 2.3376 }])!;
    const place = worldPixel({ lat: 48.8606, lng: 2.3376 }, view.zoom);
    const dot = worldPixel(shown, view.zoom);
    const near = (a: number[], b: number[], tol = 6) => a.every((v, i) => Math.abs(v - b[i]!) <= tol);
    assert.ok(near(pixel(result.png, Math.round(place.x - view.left + 9), Math.round(place.y - view.top)), [0xd1, 0x35, 0x6b]), "pin body");
    assert.ok(near(pixel(result.png, Math.round(place.x - view.left + 13), Math.round(place.y - view.top)), [255, 255, 255], 40), "pin ring");
    assert.ok(near(pixel(result.png, Math.round(dot.x - view.left - 4), Math.round(dot.y - view.top)), [0x1a, 0x66, 0xd6]), "you are here");
    assert.ok(near(pixel(result.png, Math.round(dot.x - view.left - 8), Math.round(dot.y - view.top)), [255, 255, 255], 30), "dot ring");
    // The ground is the tile's green (or its darker line); the strip at the bottom right is paler than the ground under it.
    const ground = pixel(result.png, 20, 20);
    assert.ok(near(ground, [0xc8, 0xe6, 0xb4], 4) || near(ground, [0x70, 0x90, 0x60], 4));
    const strip = pixel(result.png, MAP_WIDTH - 3, MAP_HEIGHT - 3);
    assert.ok(strip.every((v) => v >= 0xe0), `attribution strip is pale: ${strip}`);
    const decoded = decodePng(result.png, 1024);
    let dark = 0;
    for (let y = MAP_HEIGHT - 22; y < MAP_HEIGHT; y += 1) for (let x = MAP_WIDTH - 340; x < MAP_WIDTH; x += 1) if (decoded.data[(y * MAP_WIDTH + x) * 4]! < 100) dark += 1;
    assert.ok(dark > 150, `the attribution text is drawn (${dark} dark pixels); string is ${JSON.stringify(ATTRIBUTION)}`);
  });

  test("a single place draws one pin and no route line; several draw a dashed line in the route colour", async () => {
    const countPink = (png: Buffer) => {
      const d = decodePng(png, 1024);
      let n = 0;
      for (let i = 0; i < d.data.length; i += 4) if (Math.abs(d.data[i]! - 0xd1) < 8 && Math.abs(d.data[i + 1]! - 0x35) < 8 && Math.abs(d.data[i + 2]! - 0x6b) < 8) n += 1;
      return n;
    };
    const one = await renderMap({ places: ["Louvre"], mode: "walk" }, fakeNetwork(nominatim(PLACES)).deps);
    const two = await renderMap({ places: ["Louvre", "Notre-Dame"], mode: "walk" }, fakeNetwork(nominatim(PLACES)).deps);
    assert.ok(one.ok && two.ok);
    if (!one.ok || !two.ok) return;
    const pinOnly = countPink(one.png);
    assert.ok(pinOnly > 300 && pinOnly < 600, `one pin is about a disc of radius 11.5 minus its digit: ${pinOnly}`);
    assert.ok(countPink(two.png) > 2 * pinOnly + 200, "two pins and a dashed line between them");
  });

  test("the same place twice is one pin", async () => {
    const net = fakeNetwork(nominatim(PLACES));
    const result = await renderMap({ places: ["Louvre", "louvre", " Louvre "], mode: "walk" }, net.deps);
    assert.equal(result.ok && result.order.length, 1);
    assert.equal(net.calls.filter((c) => c.url.includes("nominatim")).length, 1);
  });

  test("refusals make no request at all: no places, too many, a bad place, a bad origin, a bad mode", async () => {
    const net = fakeNetwork(nominatim(PLACES));
    const nine = Array.from({ length: 9 }, (_, i) => `Place ${i}`);
    const refused = [
      [await renderMap({ places: [], mode: "walk" }, net.deps), "INVALID_REQUEST"],
      [await renderMap({ places: nine, mode: "walk" }, net.deps), "TOO_MANY"],
      [await renderMap({ places: ["Louvre", "x"], mode: "walk" }, net.deps), "INVALID_PLACE"],
      [await renderMap({ places: ["Louvre", "a<b>c"], mode: "walk" }, net.deps), "INVALID_PLACE"],
      [await renderMap({ places: ["Louvre"], origin: { lat: 91, lng: 0 }, mode: "walk" }, net.deps), "INVALID_REQUEST"],
      [await renderMap({ places: ["Louvre"], origin: { lat: 0, lng: Number.NaN }, mode: "walk" }, net.deps), "INVALID_REQUEST"],
      [await renderMap({ places: ["Louvre"], mode: "fly" as never }, net.deps), "INVALID_REQUEST"],
    ] as const;
    for (const [result, error] of refused) assert.deepEqual(result, { ok: false, error });
    assert.equal(net.calls.length, 0);
  });

  test("points too far apart are refused, not drawn off the edge", async () => {
    const net = fakeNetwork(nominatim({ Louvre: [48.8606, 2.3376], Sydney: [-33.8688, 151.2093] }));
    assert.deepEqual(await renderMap({ places: ["Louvre", "Sydney"], mode: "drive" }, net.deps), { ok: false, error: "TOO_FAR_APART" });
    assert.equal(net.calls.filter((c) => c.url.includes("tile.")).length, 0);
  });

  test("never throws, whatever it is handed", async () => {
    const net = fakeNetwork(nominatim(PLACES));
    for (const junk of [undefined, null, {}, { places: "Louvre" }, { places: [1, 2], mode: "walk" }, { places: ["Louvre"], mode: "walk", origin: "here" }]) {
      const result = await renderMap(junk as never, net.deps);
      assert.equal(result.ok, false);
    }
  });
});

describe("renderMap places (#879): the places behind the picture, for the chat's interactive card", () => {
  test("one entry per pin in pin order: n, name, the geocoder's label as address, the place's own position; no distance, no asker, no kind", async () => {
    const net = fakeNetwork(nominatim(PLACES));
    const origin = { lat: 48.85891234, lng: 2.34691234 };
    const result = await renderMap({ places: ["Eiffel Tower", "Louvre", "Notre-Dame"], origin, mode: "walk" }, net.deps);
    assert.ok(result.ok);
    if (!result.ok) return;
    assert.deepEqual(result.places.map((p) => p.n), [1, 2, 3]);
    assert.deepEqual(result.places.map((p) => p.name), result.order.map((o) => o.name), "the same order as the pins");
    for (const place of result.places) {
      assert.deepEqual(Object.keys(place).sort(), ["address", "lat", "lng", "n", "name"]);
      assert.equal(place.address, "Somewhere, Somewhere");
    }
    const louvre = result.places.find((p) => p.name === "Louvre")!;
    assert.deepEqual([louvre.lat, louvre.lng], PLACES.Louvre);
    const dump = JSON.stringify(result.places);
    assert.ok(!/48\.8589|2\.3469|"km"/.test(dump), "nothing of the asker's position or the legs");
  });

  test("a place keeps exactly the position the geocoder gave it (not the position of the pin on the picture)", async () => {
    const a = await renderMap({ places: ["Louvre", "Notre-Dame"], mode: "walk" }, fakeNetwork(nominatim(PLACES)).deps);
    assert.ok(a.ok);
    if (!a.ok) return;
    assert.deepEqual(a.places.map((p) => [p.lat, p.lng]), [PLACES.Louvre, PLACES["Notre-Dame"]]);
  });

  test("a label cut inside a surrogate pair (the geocoder's 120-unit cut) is made well-formed, so no store can refuse it", async () => {
    const label = `${"x".repeat(119)}\u{20BB7}tail`; // the cut at 120 UTF-16 units leaves half of the pair
    const net = fakeNetwork((url) => url.host === "nominatim.openstreetmap.org"
      ? new Response(JSON.stringify([{ lat: "48.86", lon: "2.33", display_name: label }]), { status: 200 })
      : nominatim({})(url));
    const result = await renderMap({ places: ["Louvre"], mode: "walk" }, net.deps);
    assert.ok(result.ok);
    if (!result.ok) return;
    const address = result.places[0]!.address!;
    assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(address), "no unpaired surrogate");
    assert.ok(address.includes("\ufffd"), "the cut half became the replacement character");
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(result.places)));
  });

  test("a label over the site's cap is cut by the producer so the site never has to refuse a valid render; an empty label is no address", async () => {
    const long = "x".repeat(300);
    const net = fakeNetwork((url) => url.host === "nominatim.openstreetmap.org"
      ? new Response(JSON.stringify([{ lat: "48.86", lon: "2.33", display_name: long }]), { status: 200 })
      : nominatim({})(url));
    const result = await renderMap({ places: ["Louvre"], mode: "walk" }, net.deps);
    assert.ok(result.ok);
    if (!result.ok) return;
    assert.ok((result.places[0]!.address ?? "").length <= 160);
    const bare = fakeNetwork((url) => url.host === "nominatim.openstreetmap.org"
      ? new Response(JSON.stringify([{ lat: "48.86", lon: "2.33" }]), { status: 200 })
      : nominatim({})(url));
    const r2 = await renderMap({ places: ["Louvre"], mode: "walk" }, bare.deps);
    assert.ok(r2.ok);
    if (!r2.ok) return;
    assert.ok(!("address" in r2.places[0]!), "omitted, not blank");
  });
});

describe("what the picture and the tile requests reveal about the asker", () => {
  const louvre = nominatim({ Louvre: [48.8606, 2.3376] });
  const tileUrls = (net: ReturnType<typeof fakeNetwork>) => net.calls.map((c) => c.url).filter((u) => u.includes("tile.openstreetmap.org"));

  test("two positions in the same 1 km cell draw the same picture and ask for the same tiles", async () => {
    const a = fakeNetwork(louvre);
    const b = fakeNetwork(louvre);
    const one = await renderMap({ places: ["Louvre"], origin: { lat: 48.8581, lng: 2.3501 }, mode: "walk" }, a.deps);
    const two = await renderMap({ places: ["Louvre"], origin: { lat: 48.8619, lng: 2.3463 }, mode: "walk" }, b.deps);
    assert.ok(one.ok && two.ok);
    if (!one.ok || !two.ok) return;
    assert.deepEqual(tileUrls(a), tileUrls(b));
    assert.ok(one.png.equals(two.png), "the exact position cannot be read back from the picture");
  });

  test("the first leg from the asker is given to the nearest half kilometre; other legs to a tenth", async () => {
    const net = fakeNetwork(nominatim({ Louvre: [48.8606, 2.3376], "Notre-Dame": [48.853, 2.3499] }));
    const result = await renderMap({ places: ["Louvre", "Notre-Dame"], origin: { lat: 48.8584, lng: 2.2945 }, mode: "walk" }, net.deps);
    assert.ok(result.ok);
    if (!result.ok) return;
    assert.equal(result.order[0]!.km * 2, Math.round(result.order[0]!.km * 2));
  });

  test("a render waits for no more than the queue allows: with the shared line full it is BUSY and asks for nothing", async () => {
    const net = fakeNetwork(louvre);
    net.deps.state.pending = 15;
    const result = await renderMap({ places: ["Louvre", "Notre-Dame"], mode: "walk" }, net.deps);
    assert.deepEqual(result, { ok: false, error: "BUSY" });
    assert.equal(net.calls.length, 0);
  });
});
