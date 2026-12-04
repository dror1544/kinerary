/**
 * Map snapshot slice 2: the companion's `[[map:<id>]]` token becomes a picture in the trip's web chat, never text. No database except
 * `storedMapPng`, which is checked against a fake query function here (the real query runs in companion-mcp.test.ts).
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { extractMapTokens, storedMapPng, MAP_PICTURES_PER_MESSAGE } from "../src/relay/map-tokens.js";
import { WebOutbound } from "../src/relay/web/outbound.js";
import { WebRooms } from "../src/relay/web/rooms.js";
import type { WebCall, WebRoomClient } from "../src/relay/web/client.js";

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
