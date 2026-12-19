/**
 * Map snapshot slice 2: the companion's `[[map:<id>]]` token becomes a picture in the trip's web chat, never text. No database except
 * `storedMapPng`, which is checked against a fake query function here (the real query runs in companion-mcp.test.ts).
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { extractMapTokens, storedMapPng, storedMapPlaces, MAP_PICTURES_PER_MESSAGE } from "../src/relay/map-tokens.js";
import type { MapPlace } from "../src/map-snapshot.js";
import { WebOutbound } from "../src/relay/web/outbound.js";
import { WebRooms } from "../src/relay/web/rooms.js";
import { HttpWebRoomClient, type WebCall, type WebRoomClient } from "../src/relay/web/client.js";

const A = `map_${"a1".repeat(12)}`;
const B = `map_${"b2".repeat(12)}`;
const C = `map_${"c3".repeat(12)}`;

describe("extractMapTokens", () => {
  test("a token on its own line goes with its line; the ids come back in order, once each", () => {
    assert.deepEqual(extractMapTokens(`Here is the walk:\n[[map:${A}]]\n1. Petite Venise`), { text: "Here is the walk:\n\n1. Petite Venise", ids: [A] });
    assert.deepEqual(extractMapTokens(`[[map:${A}]] and again [[map:${A}]]`).ids, [A]);
  });

  test("a Markdown-escaped underscore is the same token", () => {
    assert.deepEqual(extractMapTokens(`Map: [[map:map\\_${"a1".repeat(12)}]]`), { text: "Map:", ids: [A] });
  });

  test(`at most ${MAP_PICTURES_PER_MESSAGE} pictures; every token is removed even past the cap`, () => {
    const out = extractMapTokens(`[[map:${A}]] [[map:${B}]] [[map:${C}]] done`);
    assert.deepEqual(out.ids, [A, B]);
    assert.equal(out.text, "done");
  });

  test("anything that is not exactly a map id is left as text", () => {
    for (const text of ["[[map:map_short]]", `[[map:${A.toUpperCase()}]]`, `[[map: ${A}]]`, `[[map:${A}x]]`, "[[item:itm_1]]", "a [b] c", "plain"]) {
      assert.deepEqual(extractMapTokens(text), { text, ids: [] }, text);
    }
  });

  test("a token still being streamed at the very end is hidden until it is whole; a lone bracket stays", () => {
    assert.equal(extractMapTokens("Here it is [[map:map_a1a1").text, "Here it is");
    assert.equal(extractMapTokens("Here it is [[ma").text, "Here it is");
    assert.equal(extractMapTokens("x [").text, "x [");
    assert.equal(extractMapTokens("[[map:map_a1a1 not at the end").text, "[[map:map_a1a1 not at the end");
  });
});

describe("storedMapPng", () => {
  test("asks for exactly (id, trip), rendered and in date; a bad id never reaches the database; an error is null", async () => {
    const asked: unknown[][] = [];
    const png = Buffer.from([0x89, 0x50]);
    const db = { async query<R>(_sql: string, values: unknown[]) { asked.push(values); return { rows: [{ png }] as unknown as R[] }; } };
    assert.equal(await storedMapPng(db, "trip-1", A), png);
    assert.deepEqual(asked, [[A, "trip-1"]]);
    assert.equal(await storedMapPng(db, "trip-1", "map_../../x"), null);
    assert.equal(asked.length, 1);
    const broken = { async query(): Promise<never> { throw new Error("db down"); } };
    assert.equal(await storedMapPng(broken, "trip-1", A), null);
    const empty = { async query<R>() { return { rows: [] as R[] }; } };
    assert.equal(await storedMapPng(empty, "trip-1", A), null);
  });
});

describe("WebOutbound: a map token becomes a picture row, once per room and map", () => {
  function harness(opts: { maps?: Record<string, Buffer>; noImageRoute?: boolean; imageAnswer?: WebCall } = {}) {
    const sent: string[] = [];
    const edited: string[] = [];
    const images: Array<{ trip: string; requestId: string; bytes: number; replyToSeq?: number }> = [];
    const looked: Array<[string, string]> = [];
    const logs: string[] = [];
    const ok: WebCall = { kind: "ok", status: 201, body: { seq: 7 } };
    const client = {
      async send(_t: string, m: { text: string }) { sent.push(m.text); return ok; },
      async edit(_t: string, _s: number, text: string) { edited.push(text); return ok; },
      ...(opts.noImageRoute ? {} : {
        async image(trip: string, p: { png: Buffer; requestId: string; replyToSeq?: number }) {
          images.push({ trip, requestId: p.requestId, bytes: p.png.length, ...(p.replyToSeq ? { replyToSeq: p.replyToSeq } : {}) });
          return opts.imageAnswer ?? ok;
        },
      }),
    } as unknown as WebRoomClient;
    const maps = opts.maps ?? { [A]: Buffer.alloc(10, 1) };
    const out = new WebOutbound({
      client, rooms: new WebRooms(), switchOn: async () => true, log: (l) => logs.push(l),
      mapImage: async (trip, id) => { looked.push([trip, id]); return trip === "trip-1" ? maps[id] ?? null : null; },
    });
    return { out, sent, edited, images, looked, logs };
  }

  test("the words go without the token, then the picture, replying to the row the words answer", async () => {
    const h = harness();
    const result = await h.out.send("web_x@r", "trip-1", `The walk:\n[[map:${A}]]\n1. Petite Venise`, "41");
    assert.deepEqual(result, { ok: true, messageId: "7" });
    assert.deepEqual(h.sent, ["The walk:\n\n1. Petite Venise"]);
    assert.equal(h.images.length, 1);
    assert.equal(h.images[0]!.bytes, 10);
    assert.equal(h.images[0]!.replyToSeq, 41);
    assert.deepEqual(h.looked, [["trip-1", A]]);
    assert.ok(h.logs.some((l) => l.includes("relay.web_chat_map_posted")));
    assert.ok(!h.logs.some((l) => l.includes(A)), "the map id is not logged");
  });

  test("a streamed answer (send, then edits that repeat the token) posts with the same request id every time, so the site keeps one", async () => {
    const h = harness();
    await h.out.send("web_x@r", "trip-1", "The walk: [[map:map_a1");
    await h.out.edit("web_x@r", "trip-1", "7", `The walk:\n[[map:${A}]]`);
    await h.out.edit("web_x@r", "trip-1", "7", `The walk:\n[[map:${A}]]\n1. Petite Venise`);
    assert.deepEqual(h.sent, ["The walk:"]);
    assert.deepEqual(h.edited, ["The walk:", "The walk:\n\n1. Petite Venise"]);
    assert.equal(h.images.length, 1, "the picture is read and sent once, not on every edit");
    assert.equal(h.looked.length, 1);
    assert.ok(!h.sent.concat(h.edited).some((t) => t.includes("[[")), "no token, whole or partial, reached the room");
  });

  test("an escaped token, or one in bold or code, is still a picture and leaves nothing of itself in the room", async () => {
    const hex = "a1".repeat(12);
    for (const raw of [`Route:\n\\[\\[map:map\\_${hex}\\]\\]`, `Route: [\\[map:map_${hex}]]`, `Route: **[[map:${A}]]**`, `Route: \`[[map:${A}]]\``]) {
      const h = harness();
      assert.equal((await h.out.send("web_x@r", "trip-1", raw)).ok, true);
      assert.equal(h.images.length, 1, raw);
      assert.deepEqual(h.sent, ["Route:"], raw);
    }
  });

  test("a picture the site refused is tried again on the next edit; one it took is not", async () => {
    const h = harness({ imageAnswer: { kind: "unreachable", reason: "TIMEOUT" } });
    await h.out.send("web_x@r", "trip-1", `Here [[map:${A}]]`);
    await h.out.edit("web_x@r", "trip-1", "7", `Here [[map:${A}]] and more`);
    assert.equal(h.images.length, 2);
  });

  test("the same map in another room is another row; a reply of nothing but the token posts only the picture", async () => {
    const h = harness();
    await h.out.send("web_x@r", "trip-1", `[[map:${A}]]`);
    await h.out.send("web_y@r", "trip-1", `[[map:${A}]]`);
    assert.deepEqual(h.sent, []);
    assert.equal(h.images.length, 2);
    assert.notEqual(h.images[0]!.requestId, h.images[1]!.requestId);
  });

  test("another trip's map, an unknown map, no picture route, or a refused picture: the words still go, nothing is thrown, a fixed word is logged", async () => {
    const other = harness();
    assert.equal((await other.out.send("web_x@r", "trip-2", `Here [[map:${A}]]`)).ok, true);
    assert.deepEqual(other.sent, ["Here"]);
    assert.equal(other.images.length, 0);
    assert.ok(other.logs.some((l) => l.includes("relay.web_chat_map_dropped") && l.includes("not_found")));

    const unknown = harness();
    await unknown.out.send("web_x@r", "trip-1", `Here [[map:${B}]]`);
    assert.equal(unknown.images.length, 0);

    const old = harness({ noImageRoute: true });
    assert.equal((await old.out.send("web_x@r", "trip-1", `Here [[map:${A}]]`)).ok, true);
    assert.deepEqual(old.sent, ["Here"]);
    assert.ok(old.logs.some((l) => l.includes("no_picture_route")));

    const refused = harness({ imageAnswer: { kind: "refused", status: 400, error: "invalid_image", body: {} } });
    const r = await refused.out.send("web_x@r", "trip-1", `Here [[map:${A}]]`);
    assert.deepEqual(r, { ok: true, messageId: "7" });
  });
});

/* ------------------------------------------------------------- #879: the places */

const PLACES: MapPlace[] = [
  { n: 1, name: "Petite Venise", address: "Petite Venise, Colmar, France", lat: 48.0735, lng: 7.3552 },
  { n: 2, name: "Café de la Poste", lat: 48.0791, lng: 7.3588 },
];

describe("storedMapPlaces", () => {
  const dbReturning = (value: unknown, asked: unknown[][] = []) => ({ async query<R>(sql: string, values: unknown[]) { asked.push([sql, ...values]); return { rows: [{ places: value }] as unknown as R[] }; } });

  test("asks for exactly (id, trip), rendered and in date, the same guards as the picture; a bad id never reaches the database", async () => {
    const asked: unknown[][] = [];
    assert.deepEqual(await storedMapPlaces(dbReturning(PLACES, asked), "trip-1", A), PLACES);
    assert.deepEqual(asked[0]!.slice(1), [A, "trip-1"]);
    const sql = String(asked[0]![0]);
    assert.match(sql, /WHERE id = \$1 AND trip_id = \$2 AND status = 'ok' AND png IS NOT NULL AND expires_at > now\(\)/);
    assert.equal(await storedMapPlaces(dbReturning(PLACES, asked), "trip-1", "map_../../x"), null);
    assert.equal(asked.length, 1);
  });

  test("a row with no places (a PNG-only map), no row, an error, or anything malformed is null: the picture goes alone", async () => {
    assert.equal(await storedMapPlaces(dbReturning(null), "trip-1", A), null);
    assert.equal(await storedMapPlaces({ async query<R>() { return { rows: [] as R[] }; } }, "trip-1", A), null);
    assert.equal(await storedMapPlaces({ async query(): Promise<never> { throw new Error("db down"); } }, "trip-1", A), null);
    for (const bad of ["x", {}, [], [{ n: 1, name: "A", lat: 91, lng: 0 }], [{ n: 1, name: "A", lat: "1", lng: 0 }], Array.from({ length: 9 }, (_, i) => ({ n: i + 1, name: "A", lat: 1, lng: 1 })), [{ n: 1, name: "x".repeat(91), lat: 1, lng: 1 }]]) {
      assert.equal(await storedMapPlaces(dbReturning(bad), "trip-1", A), null, JSON.stringify(bad).slice(0, 50));
    }
  });

  test("only the contract's keys come back", async () => {
    const got = await storedMapPlaces(dbReturning([{ ...PLACES[0], km: 3, origin: { lat: 1, lng: 1 }, href: "javascript:x" }]), "trip-1", A);
    assert.deepEqual(got, [PLACES[0]]);
  });
});

describe("HttpWebRoomClient.image: the places ride the picture's call", () => {
  const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
  const client = (answer: { status: number; body: unknown } = { status: 201, body: { seq: 5 } }) => new HttpWebRoomClient({
    runtimeOrigin: "https://gw.example.test", exchangeKey: "k",
    fetchImpl: (async (url: string, init: { body: string }) => { seen.push({ url, body: JSON.parse(init.body) }); return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } }); }) as unknown as typeof fetch,
  });

  test("with places: one call to /chat/images carrying png_base64 and map {places}, nothing else new; without: the body is exactly what it was", async () => {
    seen.length = 0;
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    assert.equal((await client().image("t1", { png, requestId: "m-1", replyToSeq: 4, map: { places: PLACES } })).kind, "ok");
    assert.equal(seen[0]!.url, "https://gw.example.test/internal/t/t1/chat/images");
    assert.deepEqual(seen[0]!.body, { request_id: "m-1", png_base64: png.toString("base64"), reply_to_seq: 4, map: { places: PLACES } });
    await client().image("t1", { png, requestId: "m-2" });
    assert.deepEqual(seen[1]!.body, { request_id: "m-2", png_base64: png.toString("base64") });
  });
});

describe("WebOutbound: the picture and its places", () => {
  type Posted = { requestId: string; replyToSeq?: number; map?: { places: readonly MapPlace[] } };
  function harness(opts: { places?: MapPlace[] | null; wired?: boolean; answers?: WebCall[] } = {}) {
    const posted: Posted[] = [];
    const logs: string[] = [];
    const answers = [...(opts.answers ?? [])];
    const ok: WebCall = { kind: "ok", status: 201, body: { seq: 7, map_stored: true } };
    const client = {
      async send() { return { kind: "ok", status: 201, body: { seq: 7 } } as WebCall; },
      async edit() { return ok; },
      async image(_t: string, p: Posted & { png: Buffer }) {
        posted.push({ requestId: p.requestId, ...(p.replyToSeq ? { replyToSeq: p.replyToSeq } : {}), ...(p.map ? { map: p.map } : {}) });
        return answers.shift() ?? ok;
      },
    } as unknown as WebRoomClient;
    const asked: Array<[string, string]> = [];
    const out = new WebOutbound({
      client, rooms: new WebRooms(), switchOn: async () => true, log: (l) => logs.push(l),
      mapImage: async (trip, id) => (trip === "trip-1" && id === A ? Buffer.alloc(10, 1) : null),
      ...(opts.wired === false ? {} : { mapPlaces: async (trip: string, id: string) => { asked.push([trip, id]); return opts.places === undefined ? PLACES : opts.places; } }),
    });
    return { out, posted, logs, asked };
  }
  const say = (h: ReturnType<typeof harness>) => h.out.send("web_x@r", "trip-1", `The walk:\n[[map:${A}]]`, "41");

  test("the picture goes with its places in the same call, replying to the same row; the words and the room are as before", async () => {
    const h = harness();
    assert.deepEqual(await say(h), { ok: true, messageId: "7" });
    assert.equal(h.posted.length, 1);
    assert.deepEqual(h.posted[0]!.map, { places: PLACES });
    assert.equal(h.posted[0]!.replyToSeq, 41);
    assert.deepEqual(h.asked, [["trip-1", A]], "looked up by this trip and this id");
    assert.ok(!h.logs.some((l) => l.includes("Petite Venise") || l.includes(A)), "no place name, no id in the log");
  });

  test("a PNG-only map (no stored places) posts the picture exactly as before", async () => {
    const h = harness({ places: null });
    await say(h);
    assert.equal(h.posted.length, 1);
    assert.ok(!("map" in h.posted[0]!));
  });

  test("an old site or an old gateway that refuses `map` (400): the picture is posted again WITHOUT it, once, and the fixed word is logged", async () => {
    for (const refusal of [{ kind: "refused", status: 400, error: "invalid_request", body: {} }, { kind: "refused", status: 400, error: "INVALID_REQUEST", body: {} }] as WebCall[]) {
      const h = harness({ answers: [refusal] });
      assert.deepEqual(await say(h), { ok: true, messageId: "7" });
      assert.equal(h.posted.length, 2);
      assert.ok("map" in h.posted[0]! && !("map" in h.posted[1]!));
      assert.equal(h.posted[0]!.requestId, h.posted[1]!.requestId, "the same request id, so the site keeps one row");
      assert.equal(h.posted[1]!.replyToSeq, 41, "the reply target is kept");
      assert.ok(h.logs.some((l) => l.includes("relay.web_chat_map_dropped") && l.includes("site_refused_map")));
    }
    // the picture counts as posted: the next edit does not post it again
    const h = harness({ answers: [{ kind: "refused", status: 400, error: "invalid_request", body: {} }] });
    await say(h);
    await h.out.edit("web_x@r", "trip-1", "7", `The walk:\n[[map:${A}]] more`);
    assert.equal(h.posted.length, 2);
  });

  test("a refusal about the reply target keeps the places; both refusals in a row are both handled", async () => {
    const h = harness({ answers: [{ kind: "refused", status: 404, error: "reply_to_not_found", body: {} }] });
    await say(h);
    assert.equal(h.posted.length, 2);
    assert.ok(h.posted[1]!.map && !h.posted[1]!.replyToSeq);
    const both = harness({ answers: [{ kind: "refused", status: 404, error: "reply_to_not_found", body: {} }, { kind: "refused", status: 400, error: "invalid_request", body: {} }] });
    assert.equal((await say(both)).ok, true);
    assert.equal(both.posted.length, 3);
    assert.ok(!("map" in both.posted[2]!) && !both.posted[2]!.replyToSeq);
  });

  test("a picture the site refuses for another reason is not retried without the places (it is not the places' fault)", async () => {
    const h = harness({ answers: [{ kind: "refused", status: 400, error: "invalid_image", body: {} }] });
    await say(h);
    assert.equal(h.posted.length, 1);
  });

  test("the site took the picture but not the places (map_stored false): a fixed word, and the picture is not posted again", async () => {
    const h = harness({ answers: [{ kind: "ok", status: 201, body: { seq: 7, map_stored: false } }] });
    await say(h);
    assert.equal(h.posted.length, 1);
    assert.ok(h.logs.some((l) => l.includes("relay.web_chat_map_dropped") && l.includes("site_did_not_store_map")));
  });

  test("no places reader wired: the picture goes alone and a fixed word says the places are off, once", async () => {
    const h = harness({ wired: false });
    await say(h);
    await h.out.send("web_y@r", "trip-1", `[[map:${A}]]`);
    assert.equal(h.posted.length, 2);
    assert.ok(h.posted.every((p) => !("map" in p)));
    assert.equal(h.logs.filter((l) => l.includes("relay.web_chat_map_places_unwired")).length, 1);
  });
});
