/**
 * Web chat S11, boundary review of PR #741 (M1): a companion reply never carries coordinates into the room (AC-41's "never write
 * coordinates in the chat" was a request to the model; this is the relay's own check on the way out). No database.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { scrubLocation, LOCATION_HIDDEN_EN, LOCATION_HIDDEN_HE } from "../src/relay/web/location-scrub.js";
import { WebOutbound } from "../src/relay/web/outbound.js";
import { WebRooms } from "../src/relay/web/rooms.js";
import type { WebCall, WebRoomClient } from "../src/relay/web/client.js";

const HIDE = LOCATION_HIDDEN_EN;
const scrub = (text: string) => scrubLocation(text, HIDE).text;

describe("scrubLocation: what is replaced", () => {
  test("the four replies the boundary review sent through the live path", () => {
    assert.equal(scrub("There is a pharmacy 300 m from you, on Rue Neuve."), "There is a pharmacy 300 m from you, on Rue Neuve.");
    assert.equal(scrub("You are at 48.079, 7.358 - the nearest pharmacy is two streets away."), `You are at ${HIDE} - the nearest pharmacy is two streets away.`);
    assert.equal(scrub("[location of Maya at 06:00 UTC: 48.079, 7.358 (±96 m)]"), HIDE);
    assert.equal(scrub("Maya is at https://maps.google.com/?q=48.079,7.358"), `Maya is at ${HIDE}`);
  });

  test("a pair in either order, with a comma and/or spaces, signs, a degree sign and a hemisphere letter", () => {
    for (const text of ["48.079, 7.358", "48.079,7.358", "48.079 7.358", "7.358, 48.079", "-33.8688, 151.2093", "48.0791 ,  7.3581", "48.079\u00a07.358", "48.079° N, 7.358° E", "48.079°N 7.358°E", "\u221233.869, 151.209"]) {
      const out = scrub(`I am at ${text} now`);
      assert.equal(out, `I am at ${HIDE} now`, text);
    }
  });

  test("a URL whose query or path carries a pair is replaced whole, however it is written", () => {
    const urls = [
      "https://www.google.com/maps?q=48.079,7.358",
      "https://www.google.com/maps/@48.079,7.358,17z",
      "https://maps.apple.com/?ll=48.079,7.358&z=15",
      "https://www.google.com/maps/search/?api=1&query=48.079,7.358",
      "https://www.google.com/maps/dir/?api=1&daddr=48.079,7.358",
      "https://example.org/?q=48.079%2C7.358",
      "https://example.org/?q=48.079+7.358",
      "https://example.org/?q=48.079%20%207.358",
      "https://example.org/place/48.0791,7.3581/x",
      "https://www.google.com/maps/place/Colmar/data=!3d48.079!4d7.358",
      "https://example.org/map?lat=48.079&lon=7.358",
    ];
    for (const url of urls) {
      assert.equal(scrub(`Here: ${url}`), `Here: ${HIDE}`, url);
      assert.equal(scrub(`(see ${url}).`), `(see ${HIDE}).`, `${url} in parentheses`);
    }
  });

  test("a line that starts with [location of is replaced, whatever its case, spacing or leading marks", () => {
    for (const line of ["[location of Maya at 06:00 UTC: 1.0, 2.0]", "  [LOCATION of Maya]", "[ location   of Maya", "\ue0a1[location of Maya at 06:00 UTC: 48.079, 7.358 (±96 m)]", "\uff3blocation of Maya at 06:00"]) {
      assert.equal(scrub(`Sure.\n${line}\nAnything else?`), `Sure.\n${HIDE}\nAnything else?`, JSON.stringify(line));
    }
    assert.equal(scrub("I do not know the location of the hotel"), "I do not know the location of the hotel", "the words alone are prose");
  });

  test("a long text is scrubbed too (past the converter's size limit, text is passed through whole)", () => {
    const long = `${"word ".repeat(15_000)}\nat 48.079, 7.358\n${"x ".repeat(100)}`;
    assert.ok(long.length > 64_000);
    assert.ok(!scrub(long).includes("48.079"));
  });

  test("hostile shapes of a long text are read in linear time (a 66,000-character query of repeated lat= pairs, runs of spaces and separators)", () => {
    const shapes = ["https://x/?" + "&lat=48.079".repeat(6000), "https://x/?lat=48.079" + "&a=b".repeat(20000), "48.079" + " ".repeat(60000) + "x", "1.234 ".repeat(20000), "https://x/?q=1.5 ".repeat(5000), "[location of ".repeat(5000)];
    for (const shape of shapes) {
      const t0 = Date.now();
      scrubLocation(shape, HIDE);
      assert.ok(Date.now() - t0 < 500, `${shape.slice(0, 30)}: ${Date.now() - t0} ms`);
    }
  });

  test("lat= and lon= in a URL, in either order and with other parameters between them, are a pair; one of them alone is not", () => {
    assert.equal(scrub("a https://x/m?lat=48.079&z=3&lon=7.358 b"), `a ${HIDE} b`);
    assert.equal(scrub("a https://x/m?LNG=7.358&lat=48.079 b"), `a ${HIDE} b`);
    assert.equal(scrub("a https://x/m?lat=48.079&z=3 b"), "a https://x/m?lat=48.079&z=3 b");
  });

  test("it says whether it changed anything, and why, in fixed words only", () => {
    const a = scrubLocation("at 48.079, 7.358 and https://example.org/?q=48.079,7.358\n[location of Maya]", HIDE);
    assert.equal(a.scrubbed, true);
    assert.deepEqual([...a.kinds].sort(), ["line", "pair", "url"]);
    const b = scrubLocation("nothing here", HIDE);
    assert.deepEqual({ text: b.text, scrubbed: b.scrubbed }, { text: "nothing here", scrubbed: false });
  });
});

describe("scrubLocation: what is left alone", () => {
  test("prices, times, dates, versions, a pair with two decimals, a number with a longer integer part", () => {
    for (const text of [
      "Tickets are 12.50, 13.75 and 9.90 each",
      "Open 09:30-17:45, closes 12.30",
      "On 2026-12-02 or 02.12.2026 at 10.30",
      "The coordinates 48.07, 7.35 are not precise enough to matter",
      "Two numbers 1234.567, 8.901 are not a place",
      "Version 3.141.592 of the thing",
      "123.456, 234.567 is out of range both ways",
      "Totals: 1,250.500 and 3.250",
      "A distance of 48.079 km",
      "12.5 7.3",
      "Call 03.89.41.12.34 or +33 3 89 20 68 92",
    ]) {
      assert.equal(scrub(text), text, text);
    }
  });

  test("an ordinary link, a token and a map link without coordinates are untouched", () => {
    for (const text of [
      "See https://www.google.com/maps/search/pharmacy+Colmar",
      "Open [[item:abc-123_X]] and [[action:navigate item:abc-123_X]]",
      "https://example.org/a?b=1.5&c=2.5",
    ]) assert.equal(scrub(text), text, text);
  });

  test("the language of the replacement phrase follows the trip", () => {
    assert.equal(scrubLocation("at 48.079, 7.358", LOCATION_HIDDEN_HE).text, `at ${LOCATION_HIDDEN_HE}`);
    assert.ok(/[֐-׿]/.test(LOCATION_HIDDEN_HE) && !/[֐-׿]/.test(LOCATION_HIDDEN_EN));
  });
});

describe("WebOutbound: the scrub sits in front of the site, on a send, an edit and a split text", () => {
  function harness(opts: { language?: "he" | "en" } = {}) {
    const sent: string[] = [];
    const edited: string[] = [];
    const logs: string[] = [];
    const ok: WebCall = { kind: "ok", status: 201, body: { seq: 7 } };
    const client = {
      async send(_t: string, m: { text: string }) { sent.push(m.text); return ok; },
      async edit(_t: string, _s: number, text: string) { edited.push(text); return ok; },
    } as unknown as WebRoomClient;
    const out = new WebOutbound({ client, rooms: new WebRooms(), switchOn: async () => true, log: (l) => logs.push(l), ...(opts.language ? { language: async () => opts.language! } : {}) });
    return { out, sent, edited, logs };
  }

  test("a send is scrubbed before it reaches the site, and one fixed-word line is logged for it, never the value", async () => {
    const h = harness();
    const result = await h.out.send("web_x@r", "trip-1", "You are at 48.079, 7.358.\nhttps://maps.google.com/?q=48.079,7.358");
    assert.equal(result.ok, true);
    assert.deepEqual(h.sent, [`You are at ${HIDE}.\n${HIDE}`]);
    assert.equal(h.logs.length, 1);
    assert.match(h.logs[0]!, /relay\.web_chat_reply_scrubbed/);
    for (const needle of ["48.079", "7.358", "maps", "location of"]) assert.ok(!h.logs[0]!.includes(needle), `the log carries ${needle}`);
  });

  test("an edit is scrubbed, and so is the overflow of a text that no longer fits one message", async () => {
    const h = harness();
    await h.out.edit("web_x@r", "trip-1", "7", "now at 48.079, 7.358");
    assert.deepEqual(h.edited, [`now at ${HIDE}`]);
    const big = `${"a ".repeat(3_900)}\n${"b ".repeat(3_000)} at 48.079, 7.358`;
    await h.out.edit("web_x@r", "trip-1", "7", big);
    assert.ok(h.sent.length >= 1 && h.sent.every((t) => !t.includes("48.079")), "no overflow message carries the pair");
    assert.ok(!h.edited[1]!.includes("48.079"));
  });

  test("a pair that the split would have cut in two is scrubbed before the cut", async () => {
    const h = harness();
    const text = `${"w ".repeat(3_745)}48.079, 7.358 tail`;
    await h.out.send("web_x@r", "trip-1", text);
    assert.ok(h.sent.every((t) => !/48\.079|7\.358/.test(t)), JSON.stringify(h.sent.map((t) => t.slice(-30))));
  });

  test("a clean reply is sent as it was and nothing is logged", async () => {
    const h = harness();
    await h.out.send("web_x@r", "trip-1", "A pharmacy about 300 m from you, on Rue Neuve. Tickets 12.50, 13.75.");
    assert.deepEqual(h.sent, ["A pharmacy about 300 m from you, on Rue Neuve. Tickets 12.50, 13.75."]);
    assert.deepEqual(h.logs, []);
  });

  test("the phrase is in the trip's language when the relay knows it, English when it does not or cannot read it", async () => {
    const he = harness({ language: "he" });
    await he.out.send("web_x@r", "trip-1", "at 48.079, 7.358");
    assert.deepEqual(he.sent, [`at ${LOCATION_HIDDEN_HE}`]);
    const none = harness();
    await none.out.send("web_x@r", "trip-1", "at 48.079, 7.358");
    assert.deepEqual(none.sent, [`at ${HIDE}`]);
    const broken = harness();
    const out = new WebOutbound({ client: { async send(_t: string, m: { text: string }) { broken.sent.push(m.text); return { kind: "ok", status: 201, body: { seq: 1 } } as WebCall; } } as unknown as WebRoomClient, rooms: new WebRooms(), switchOn: async () => true, language: async () => { throw new Error("db down"); } });
    await out.send("web_x@r", "trip-1", "at 48.079, 7.358");
    assert.deepEqual(broken.sent, [`at ${HIDE}`]);
  });
});
