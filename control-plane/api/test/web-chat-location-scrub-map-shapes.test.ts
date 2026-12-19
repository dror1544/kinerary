/**
 * #903 (OpenStreetMap, Bing, and the separators between a latitude and a longitude): the relay's own check on the text the room will
 * show. Same rules as web-chat-location-scrub.test.ts: a coordinate never reaches the room, and ordinary text is not mangled. No database.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { scrubLocation, LOCATION_HIDDEN_EN, LOCATION_HIDDEN_HE } from "../src/relay/web/location-scrub.js";
import { WebOutbound } from "../src/relay/web/outbound.js";
import { WebRooms } from "../src/relay/web/rooms.js";
import type { WebCall, WebRoomClient } from "../src/relay/web/client.js";

const HIDE = LOCATION_HIDDEN_EN;
const scrub = (text: string) => scrubLocation(text, HIDE).text;

const C = /48\.123|7\.456|48\.12345|7\.45678|33\.869|151\.209|49\.1|8\.2/; // no coordinate of the fixtures below may survive
const OSM_URLS = [
  "https://www.openstreetmap.org/#map=17/48.12345/7.45678",
  "https://www.openstreetmap.org/#map=5/48.123/7.456",
  "https://openstreetmap.org/#map=17/-33.869/151.209&layers=N",
  "https://www.openstreetmap.org/?mlat=48.123&mlon=7.456",
  "https://www.openstreetmap.org/?mlon=7.456&mlat=48.123",
  "https://www.openstreetmap.org/?mlat=48.123&mlon=7.456&zoom=15#map=17/48.123/7.456",
  "https://www.openstreetmap.org/?mlat=48.123&mlon=7.456#map=17/48.12345/7.45678",
  "https://www.openstreetmap.org/?lat=48.123&lon=7.456",
  "https://www.openstreetmap.org/?mlat=48.123&mlon=7.456&layers=N#map=17/48.12345/7.45678",
];
const BING_URLS = [
  "https://www.bing.com/maps?cp=48.123~7.456&lvl=15",
  "https://www.bing.com/maps?cp=48.123%7E7.456",
  "https://www.bing.com/maps?cp=48.123%7e7.456&lvl=15",
  "https://bing.com/maps/default.aspx?cp=48.123~-7.456&lvl=12&style=r",
  "https://bing.com/maps/default.aspx?cp=-33.869~151.209",
  "https://www.bing.com/maps?cp=48.123%257E7.456",
  "https://www.bing.com/maps?where1=48.123,7.456",
  "https://www.bing.com/maps?where1=48.123%2C%207.456",
  "https://www.bing.com/maps?where1=48.123%20%207.456",
  "https://www.bing.com/maps?sp=point.48.123_7.456_Hotel",
  "https://www.bing.com/maps?sp=point.48.123_7.456",
  "https://www.bing.com/maps?sp=Point.48.123_7.456_Hotel_notes",
  "https://bing.com/maps/default.aspx?rtp=pos.48.123_7.456_A~pos.49.1_8.2_B",
  "https://bing.com/maps/default.aspx?rtp=adr.One%20Microsoft%20Way~pos.48.123_7.456_MyPlace&rtop=0~1~0",
  "https://bing.com/maps/default.aspx?rtp=~pos.48.123_7.456",
  "https://bing.com/maps/default.aspx?sp=Polyline.48.123_7.456_48.5_7.9_LINE_some%20notes",
  "https://www.bing.com/maps?sp=point.48.123_7.456_Hotel~point.1.5_2.5_x",
];
const SEPARATOR_URLS = [
  "https://x.test/?q=48.123;7.456", "https://x.test/?q=48.123%3B7.456", "https://x.test/?q=48.123;%207.456", "https://x.test/?q=48.123|7.456", "https://x.test/?q=48.123%7C7.456", "https://x.test/?q=48.123%7c7.456",
  "https://x.test/?q=48.123，7.456", "https://x.test/?q=48.123%EF%BC%8C7.456", "https://x.test/?q=48.123、7.456", "https://x.test/?q=48.123%E3%80%817.456",
  "https://x.test/?ll=48.123;7.456&z=15", "https://x.test/?ll=48.123|7.456&z=15", "https://maps.apple.com/?daddr=48.123;7.456", "https://maps.apple.com/?daddr=48.123%7C7.456", "https://maps.apple.com/?daddr=48.123，7.456",
  "https://x.test/place/48.123/7.456", "https://x.test/place/48.123/7.456/", "https://x.test/?q=48.123/7.456", "https://x.test/?q=48.123%2F7.456", "https://x.test/?q=48.123%2f7.456", "https://x.test/?q=-33.869/151.209", "https://x.test/?q=7.456/48.123",
  "https://x.test/m?query=48.123;7.456", "https://x.test/m/@48.123;7.456,17z", "https://x.test/?q=48.123；7.456", "https://x.test/?q=48.123｜7.456",
  "https://x.test/?q=48.123%20;%207.456", "https://x.test/?q=48.123+%3B+7.456",
];
const FREE_TEXT_PAIRS = ["48.123;7.456", "48.123; 7.456", "48.123 ; 7.456", "48.123|7.456", "48.123 | 7.456", "48.123，7.456", "48.123， 7.456", "48.123、7.456", "48.123 、 7.456", "48.123；7.456", "48.123｜7.456", "7.456;48.123", "-33.869;151.209", "48.123° N; 7.456° E", "48.123°N|7.456°E"];

describe("scrubLocation: OpenStreetMap, Bing and the other separators (#903)", () => {
  test("every map-service URL shape is replaced whole, on its own and inside the marks people wrap a link in, in English, Hebrew and Japanese", () => {
    const wraps: Array<[string, string]> = [
      ["See ", " for the way."], ["", ""], ["(", ")."], ["**", "**"], ["[map](", ")"], ["[map](", ")**"], ["_", "_"], ["> ", ""],
      ["הנה ", " וגם הבא."], ["המקום: ", ""], ["המפה ", "ו"],
      ["地図は ", "です。"], ["詳細は ", "。次へ"], ["「", "」"], ["（", "）"], ["地址：", "，请查看"],
    ];
    for (const url of [...OSM_URLS, ...BING_URLS, ...SEPARATOR_URLS]) {
      for (const [before, after] of wraps) {
        const out = scrubLocation(`${before}${url}${after}`, HIDE);
        assert.ok(!C.test(out.text) && !out.text.includes("x.test") && !out.text.includes("openstreetmap") && !out.text.includes("bing.com"), JSON.stringify([before, url, after, out.text]));
        assert.ok(out.text.startsWith(before) && out.text.includes(HIDE) && out.kinds.has("url"), JSON.stringify([before, url, after, out.text]));
      }
    }
  });

  test("with a plain space on each side the URL is replaced and the sentence around it stays", () => {
    for (const url of [...OSM_URLS, ...BING_URLS, ...SEPARATOR_URLS]) {
      assert.equal(scrub(`We are at ${url} now`), `We are at ${HIDE} now`, url);
    }
  });

  test("a pair in free text with ; | a full-width comma or an ideographic comma is hidden, in English, Hebrew, Japanese and Chinese sentences and in Markdown", () => {
    const frames: Array<(p: string) => [string, string]> = [
      (p) => [`I am at ${p} now`, `I am at ${HIDE} now`],
      (p) => [`אני במיקום ${p} עכשיו`, `אני במיקום ${HIDE} עכשיו`],
      (p) => [`現在地は${p}です。`, `現在地は${HIDE}です。`],
      (p) => [`我在${p}。`, `我在${HIDE}。`],
      (p) => [`**${p}**`, `**${HIDE}**`],
      (p) => [`[here](${p})`, `[here](${HIDE})`],
      (p) => [`- ${p}\n- next`, `- ${HIDE}\n- next`],
    ];
    for (const pair of FREE_TEXT_PAIRS) for (const frame of frames) {
      const [text, want] = frame(pair);
      assert.equal(scrub(text), want, JSON.stringify(text));
    }
  });

  test("a run of three numbers joined by the new separators is hidden whole, not two thirds of it", () => {
    assert.equal(scrub("at 1.234; 48.123; 7.456 ok"), `at ${HIDE} ok`);
    assert.equal(scrub("at 48.123|7.456|9.012 ok"), `at ${HIDE} ok`);
    assert.equal(scrub("at 48.123，7.456，9.012 ok"), `at ${HIDE} ok`);
  });

  test("a pair that main already hid with a comma or a space, next to a new separator, is hidden with its neighbour: neither pass takes half of a run", () => {
    assert.equal(scrub("1.234; 48.123, 7.456"), HIDE);
    assert.equal(scrub("| 1.234 | 48.123, 7.456 |"), `| ${HIDE} |`);
    assert.equal(scrub("48.123, 7.456; 1.234"), HIDE);
    assert.equal(scrub("48.123 7.456 | 1.234"), HIDE);
    assert.equal(scrub("48.123;7.456, 9.012 ok"), `${HIDE} ok`, "the latitude is not left in front of a pair main hid");
    assert.equal(scrub("48.123, 7.456 ok; 1.234"), `${HIDE} ok; 1.234`, "a pair with a word between it and the next number is its own run");
  });

  test("what the new shapes must not touch: two decimals, ids, dates, prices, versions, times, phone numbers, out-of-range pairs, ordinary links", () => {
    for (const text of [
      "https://www.openstreetmap.org/#map=17/48.12/7.45", "https://www.openstreetmap.org/?mlat=48.12&mlon=7.45", "https://www.openstreetmap.org/?mlat=48.123&zoom=15", "https://www.openstreetmap.org/#map=17/48.123abc/7.456abc",
      "https://www.openstreetmap.org/#map=17", "https://www.openstreetmap.org/way/123456789", "https://www.openstreetmap.org/node/48123/history",
      "https://www.bing.com/maps?cp=48.12~7.45", "https://www.bing.com/maps?cp=48.123abc~7.456", "https://www.bing.com/maps?cp=48~7", "https://www.bing.com/maps?q=pizza&cp=a~b", "https://www.bing.com/maps?sp=point.48.12_7.45_Hotel",
      "https://www.bing.com/maps?sp=adr.1%20Microsoft%20Way%2C%20Redmond", "https://bing.com/maps/default.aspx?rtp=pos.48.12_7.45~pos.1.5_2.5", "https://bing.com/maps/default.aspx?ss=yp.Pizza~sst.1~pg.2",
      "https://x.test/?q=48.12;7.45", "https://x.test/?q=48.12|7.45", "https://x.test/?q=48.12/7.45", "https://x.test/?q=48.123abc/7.456", "https://x.test/?q=48.123abc;7.456abc", "https://x.test/?q=123.456;234.567", "https://x.test/?q=123.456/234.567",
      "https://x.test/?a=1.234&b=2.345", "https://x.test/?a=1.5;b=2.5", "https://x.test/v1.2.3/file.js", "https://cdn.example.org/libs/1.234.567/x.js", "https://x.test/~user/page", "https://x.test/a~b", "https://x.test/2026/12/02/post",
      "https://x.test/img_1.5_2.5.png", "https://x.test/a/1.5/2.5", "https://x.test/date/2026.12.02", "https://x.test/point.of.sale", "https://x.test/pos.1.5_2.5",
      "10.30; 11.45", "12.50、3.75", "12.50，13.75", "12.50 | 13.75", "| 12.50 | 13.75 |", "12.50;13.75;9.90", "1.234.567; 2.345.678", "Version 3.141.592; build 2.718.281",
      "Dates 02.12.2026; 03.12.2026 and times 09:30|17:45", "Call 03.89.41.12.34; +33 3 89 20 68 92 | 03 89 20 68 92", "Prices: €12.50; €13.75 | €9.90", "Coordinates 48.12; 7.45 and 48.12|7.45 are too coarse",
      "123.456;234.567", "1234.567;8.901", "48.123abc;7.456", "see 2026/12/02 or 48.12/7.45",
    ]) assert.equal(scrub(text), text, text);
  });

  test("a URL that is newly hidden is hidden alone: a lone number after it is shown, as it already is after a `?q=a,b` URL (decision, #903)", () => {
    assert.equal(scrub("a https://x.test/?cp=48.123~7.456 9.123"), `a ${HIDE} 9.123`);
    assert.equal(scrub("a https://x.test/?q=48.123,7.456 9.123"), `a ${HIDE} 9.123`);
  });

  test("overlapping neighbours in a URL: an out-of-range pair does not use up the number the next pair needs", () => {
    assert.equal(scrub("a https://x.test/?q=95.123/100.123/7.456 b"), `a ${HIDE} b`);
    assert.equal(scrub("a https://x.test/?q=100.123~95.123~7.456 b"), `a ${HIDE} b`);
    assert.equal(scrub("a https://x.test/?q=100.123/95.123/190.456 b"), "a https://x.test/?q=100.123/95.123/190.456 b");
  });

  test("a slash or a tilde between two numbers is read in a URL only: in a sentence it is a ratio, a fraction or a range (decision, #903)", () => {
    for (const text of ["ratio 48.123/7.456 here", "range 48.123~7.456 here", "高さ 48.123～7.456 です"]) assert.equal(scrub(text), text, text);
  });

  test("a URL pair is judged on its decoded form for each separator", () => {
    for (const sep of [";", "|", "，", "、", "/", "~", ","]) {
      const url = `https://x.test/?q=48.123${encodeURIComponent(sep)}7.456`;
      assert.equal(scrub(`a ${url} b`), `a ${HIDE} b`, url);
    }
  });

  test("the kinds are fixed words and say which pass hid it", () => {
    assert.deepEqual([...scrubLocation("at 48.123;7.456", HIDE).kinds], ["pair"]);
    assert.deepEqual([...scrubLocation("at https://www.openstreetmap.org/#map=17/48.123/7.456", HIDE).kinds], ["url"]);
  });

  test("hostile long texts are read in linear time for every new construct (60,000 characters)", () => {
    const n = 60_000;
    const shapes = [
      "48.123;".repeat(n / 7), "48.123|".repeat(n / 7), "48.123，".repeat(n / 7), "48.123、".repeat(n / 7), "1.5;".repeat(n / 4), "48.123 ; ".repeat(n / 9),
      "48.123" + "、".repeat(n) + "x", "48.123" + ";".repeat(n) + "7", "48.123" + " ; ".repeat(n / 3) + "x", "48.123" + "| ".repeat(n / 2) + "x", "48.123;" + " ".repeat(n) + "x",
      "https://x/#map=" + "1.234/".repeat(n / 6), "https://x/#map=17/" + "48.123/".repeat(n / 7), "https://x/?q=" + "48.123/".repeat(n / 7), "https://x/?q=" + "95.123/100.123/".repeat(n / 15),
      "https://x/?q=" + "123.456;".repeat(n / 8), "https://x/?q=48.123" + "/".repeat(n), "https://x/?q=48.123" + "%2F".repeat(n / 3) + "x",
      "https://x/?cp=" + "~".repeat(n), "https://x/?cp=" + "1.234~".repeat(n / 6), "https://x/?cp=48.123" + "~".repeat(n), "https://x/?cp=48.123%7E".repeat(n / 22),
      "point.".repeat(n / 6), "https://x/?sp=" + "point.".repeat(n / 6), "https://x/?sp=point.1." + "1".repeat(n), "https://x/?sp=point.48.123" + "_".repeat(n), "https://x/?sp=" + "point.1.234_".repeat(n / 12), "https://x/?rtp=" + "pos.1.234_2.345_x~".repeat(n / 18),
      "https://x/?" + "mlat=48.123&".repeat(n / 12), "https://x/?" + "mlon=7.456&mlat=95.1&".repeat(n / 21), "https://x/?mlat=48.123" + "&a=b".repeat(n / 4),
      "1.234;".repeat(n / 6) + "x", "| 1.234 ".repeat(n / 8), "1.234.567;".repeat(n / 10), "1" + ".234".repeat(n / 4) + ";1.234",
    ];
    for (const shape of shapes) {
      const t0 = Date.now();
      scrubLocation(shape, HIDE);
      assert.ok(Date.now() - t0 < 500, `${shape.slice(0, 40)}: ${Date.now() - t0} ms`);
    }
  });

  test("randomised: any in-range pair of 3+-decimal numbers joined by a separator the scrub reads is hidden, whatever sits around it", () => {
    let seed = 903;
    const next = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed; };
    const seps = [",", ", ", " ", ";", "; ", " ; ", "|", " | ", "，", "、", "；", "｜"];
    const urlSeps = [",", ";", "|", "，", "、", "；", "｜", "/", "~", "%2C", "%3B", "%7C", "%2F", "%7E", "%EF%BC%8C", "%E3%80%81"];
    const before = ["", "at ", "ב-", "は", "在", "**", "(", "「"];
    const after = ["", " ok", ".", "。", "**", ")", "」", "וגם"];
    let n = 0;
    for (let i = 0; i < 3000; i += 1) {
      const lat = (next() % 180_000 / 1000 - 90).toFixed(3 + next() % 3);
      const lon = (next() % 360_000 / 1000 - 180).toFixed(3 + next() % 3);
      const b = before[next() % before.length]!;
      const a = after[next() % after.length]!;
      const free = `${b}${lat}${seps[next() % seps.length]}${lon}${a}`;
      const url = `${b}https://x.test/?q=${lat}${urlSeps[next() % urlSeps.length]}${lon}${a}`;
      for (const text of [free, url]) {
        const out = scrub(text);
        n += 1;
        assert.ok(!out.includes(lat) && !out.includes(lon), JSON.stringify([text, out]));
      }
    }
    assert.ok(n === 6000, `the sample must hold texts (${n})`);
  });
});

describe("WebOutbound: the #903 shapes are scrubbed on a send and on an edit, in the trip's language", () => {
  function harness(language: "he" | "en") {
    const sent: string[] = [];
    const edited: string[] = [];
    const logs: string[] = [];
    const ok: WebCall = { kind: "ok", status: 201, body: { seq: 7 } };
    const client = {
      async send(_t: string, m: { text: string }) { sent.push(m.text); return ok; },
      async edit(_t: string, _s: number, text: string) { edited.push(text); return ok; },
    } as unknown as WebRoomClient;
    return { out: new WebOutbound({ client, rooms: new WebRooms(), switchOn: async () => true, log: (l) => logs.push(l), language: async () => language }), sent, edited, logs };
  }

  test("OpenStreetMap, Bing, a separator pair and a pair in free text never reach the room", async () => {
    for (const language of ["en", "he"] as const) {
      const h = harness(language);
      const hide = language === "he" ? LOCATION_HIDDEN_HE : LOCATION_HIDDEN_EN;
      const texts = [
        "See https://www.openstreetmap.org/#map=17/48.12345/7.45678 for it",
        "הנה **https://www.openstreetmap.org/?mlat=48.123&mlon=7.456#map=17/48.123/7.456** בבקשה",
        "地図は [map](https://www.bing.com/maps?cp=48.123~7.456&lvl=15)です。",
        "[route](https://bing.com/maps/default.aspx?rtp=pos.48.123_7.456_A~pos.49.1_8.2_B)",
        "https://www.bing.com/maps?sp=point.48.123_7.456_Hotel",
        "地図 https://x.test/?q=48.123;7.456。",
        "הנה https://x.test/place/48.123/7.456 וגם",
        "現在地は48.123，7.456です。", "אני ב-48.123;7.456 עכשיו", "I am at **48.123 | 7.456**", "我在 48.123、7.456",
      ];
      for (const text of texts) {
        assert.equal((await h.out.send("web_x@r", "trip-1", text)).ok, true);
        await h.out.edit("web_x@r", "trip-1", "7", text);
      }
      assert.equal(h.sent.length, texts.length);
      assert.equal(h.edited.length, texts.length);
      for (const shown of [...h.sent, ...h.edited]) assert.ok(!C.test(shown) && !/x\.test|openstreetmap|bing\.com/.test(shown) && shown.includes(hide), shown);
      assert.equal(h.logs.length, texts.length * 2, "one fixed-word line each");
      for (const line of h.logs) for (const needle of ["48.123", "7.456", "x.test", "openstreetmap", "bing"]) assert.ok(!line.includes(needle), `the log carries ${needle}`);
    }
  });

  test("a clean reply with the look-alikes is sent as it was and nothing is logged", async () => {
    const h = harness("en");
    const text = "Tickets 12.50; 13.75 | 9.90, version 1.234.567, see https://x.test/libs/1.234.567/x.js and https://www.openstreetmap.org/way/123456789 on 2026/12/02";
    await h.out.send("web_x@r", "trip-1", text);
    assert.deepEqual(h.sent, [text]);
    assert.deepEqual(h.logs, []);
  });
});

// Boundary review of PR #905, F1 and F2: an apostrophe or a raw space in front of the coordinates, and one malformed `%` anywhere in the URL.
const D = /48\.0794|7\.3585|48\.123|7\.456/;
const F1_URLS = [
  "https://www.openstreetmap.org/search?query=L'Auberge#map=17/48.0794/7.3585",
  "https://www.bing.com/maps?q=Chez l'Ami&cp=48.0794~7.3585",
  "https://www.bing.com/maps?q=Chez Ami&cp=48.0794~7.3585",
  "https://www.bing.com/maps?rtp=adr.Joe's~pos.48.0794_7.3585_X",
  "https://www.bing.com/maps?q=Chez Ami&sp=point.48.0794_7.3585_X",
  "https://www.bing.com/maps?q=Chez Ami&sp=Polyline.48.0794_7.3585_48.5_7.9_LINE",
  "https://www.bing.com/maps?rtp=adr.Joe Bar~pos.48.0794_7.3585_X",
  "https://www.openstreetmap.org/search?query=Chez Ami#map=17/48.0794/7.3585",
  "https://www.openstreetmap.org/search?query=Chez Ami#map=17%2F48.0794%2F7.3585",
  "https://www.openstreetmap.org/?query=Chez Ami&mlat=48.0794&mlon=7.3585",
  "https://www.openstreetmap.org/?query=Chez Ami&mlon=7.3585&mlat=48.0794&zoom=15",
  "https://www.bing.com/maps?q=Chez Ami&cp=48.0794%7E7.3585",
  "https://www.bing.com/maps?q=Chez Ami&cp=48.0794%257E7.3585",
  "https://www.bing.com/maps?q=Chez Ami&sp=point.48.0794_7.3585_X%20Y",
  "https://www.bing.com/maps?q=l'Ami d'Alsace&cp=-33.0794~151.3585",
];
const F2_URLS = [
  "https://www.bing.com/maps?cp=48.0794%7E7.3585&note=100%",
  "https://www.openstreetmap.org/#map=17%2F48.0794%2F7.3585&x=%E3%8",
  "https://maps.google.com/?q=48.0794%2C7.3585&n=100%",
  "https://www.bing.com/maps?cp=48.0794%7E7.3585&q=%ZZ",
  "https://x.test/?q=48.0794%3B7.3585&name=caf%E9",
  "https://x.test/?q=48.0794%7C7.3585&n=%",
  "https://x.test/?q=48.0794%EF%BC%8C7.3585&n=%C3",
  "https://x.test/?q=48.0794%E3%80%817.3585&n=%E3%80",
  "https://x.test/?q=48.0794%252C7.3585&n=%",
  "https://x.test/?q=48.0794%2C7.3585&n=%%%%%25%",
  "https://x.test/?%=1&q=48.0794%2C7.3585",
  "https://www.bing.com/maps?sp=point.48.0794_7.3585_caf%E9",
];

describe("scrubLocation: an apostrophe or a space before the coordinates, and a malformed escape elsewhere (PR #905 review F1, F2)", () => {
  test("F1 and F2: every reported URL loses its coordinates, on its own and in English, Hebrew and Japanese sentences and Markdown", () => {
    const wraps: Array<[string, string]> = [["See ", " for the way."], ["", ""], ["(", ")."], ["**", "**"], ["[map](", ")"], ["הנה ", " וגם"], ["地図は ", "です。"], ["'", "'"]];
    for (const url of [...F1_URLS, ...F2_URLS]) {
      for (const [before, after] of wraps) {
        const out = scrubLocation(`${before}${url}${after}`, HIDE);
        assert.ok(!D.test(out.text), JSON.stringify([before, url, after, out.text]));
        assert.ok(out.text.includes(HIDE) && out.scrubbed, JSON.stringify([before, url, after, out.text]));
      }
    }
  });

  test("an apostrophe is part of a URL: it does not end the token, and a URL in single quotes keeps its quotes", () => {
    assert.equal(scrub("see https://www.openstreetmap.org/search?query=L'Auberge#map=17/48.0794/7.3585 ok"), `see ${HIDE} ok`);
    assert.equal(scrub("see 'https://maps.google.com/?q=48.0794,7.3585' ok"), `see '${HIDE}' ok`);
    assert.equal(scrub("see https://www.bing.com/maps?rtp=adr.Joe's~pos.48.0794_7.3585_X ok"), `see ${HIDE} ok`);
  });

  test("after a raw space only the key-anchored shapes are read, and the text around them stays", () => {
    assert.equal(scrub("https://www.bing.com/maps?q=Chez Ami&cp=48.0794~7.3585 ok"), `https://www.bing.com/maps?q=Chez Ami&${HIDE} ok`);
    assert.equal(scrub("a #map=17/48.0794/7.3585 b"), `a #${HIDE} b`);
  });

  test("a malformed escape decodes every other escape on its own: the lone % stays a %, a bad UTF-8 run stays as it was", () => {
    for (const url of F2_URLS) assert.ok(!D.test(scrub(url)), url);
    assert.equal(scrub("a https://x.test/?q=48.0794%2C7.3585&n=100% b"), `a ${HIDE} b`);
  });

  test("look-alikes after an apostrophe, a space or a malformed escape are left alone", () => {
    for (const text of [
      "https://www.bing.com/maps?q=Chez Ami&cp=48.07~7.35", "https://www.bing.com/maps?q=Chez Ami&cp=48.0794abc~7.3585", "https://www.bing.com/maps?q=Chez Ami&cp=a~b", "https://www.bing.com/maps?q=Chez Ami&sp=point.48.07_7.35_X",
      "https://www.openstreetmap.org/search?query=Chez Ami#map=17/48.07/7.35", "https://www.openstreetmap.org/search?query=Chez Ami#map=17/123.4567/234.5678", "https://www.openstreetmap.org/search?query=Chez Ami#map=17", "https://www.openstreetmap.org/search?query=Chez Ami&mlat=48.0794",
      "https://www.openstreetmap.org/?query=Chez Ami&mlat=123.0794&mlon=234.3585", "https://www.openstreetmap.org/?query=Chez Ami&mlat=48.0794abc&mlon=7.3585abc", "https://www.openstreetmap.org/?query=Chez Ami&mlon=7.3585",
      "https://www.openstreetmap.org/way/123456789?x=100%", "https://x.test/?q=it's 100% sure", "https://x.test/?q=100%25&r=%E3%8", "https://x.test/?q=48.07%2C7.35&n=100%", "https://x.test/?q=48.0794abc%2C7.3585&n=100%",
      "L'Auberge 12.50 and l'Ami 13.75", "It's 100% sure, map=17 and cp=3, point.of.sale, pos.1.5_2.5", "Chez l'Ami: 48.07, 7.35", "the map=3/1.5/2.5 and cp=1.5~2.5", "5 % off, 100%, 9.99%",
    ]) assert.equal(scrub(text), text, text);
  });

  test("hostile long runs of ' and % and the new keys are read in linear time (60,000 characters)", () => {
    const n = 60_000;
    const shapes = [
      "https://x/?q=" + "'".repeat(n), "'".repeat(n), "https://x/" + "'".repeat(n) + "#map=17/48.0794/7.3585", "https://x/?q=" + "L'".repeat(n / 2) + "&cp=48.0794~7.3585",
      "https://x/?q=" + "%".repeat(n), "https://x/?q=" + "%E3".repeat(n / 3), "https://x/?q=" + "%E3%80".repeat(n / 6), "https://x/?q=" + "%F0%9F%98".repeat(n / 9), "https://x/?q=" + "%25".repeat(n / 3), "https://x/?q=" + "%2525".repeat(n / 5),
      "https://x/?q=" + "%C3%".repeat(n / 4) + "48.0794%2C7.3585", "https://x/?q=48.0794%2C7.3585&n=" + "%".repeat(n), "%7E".repeat(n / 3), "%252525".repeat(n / 8),
      "x cp=".repeat(n / 5), "cp=48.0794".repeat(n / 10), "cp=48.0794~".repeat(n / 11), "map=17/48.0794/".repeat(n / 15), "map=".repeat(n / 4), "x mlat=48.0794 ".repeat(n / 15), "mlat=48.0794&mlon=7.3585&".repeat(n / 26),
      "mlat=" + "1".repeat(n), "cp=48." + "1".repeat(n), "sp=point." + "1.234_".repeat(n / 6), "pos.48.0794_".repeat(n / 12), "q= ".repeat(n / 3) + "cp=48.0794~7.3585", "https://x/?q=" + "a b ".repeat(n / 4) + "cp=48.0794~7.3585",
    ];
    for (const shape of shapes) {
      const t0 = Date.now();
      scrubLocation(shape, HIDE);
      assert.ok(Date.now() - t0 < 500, `${shape.slice(0, 40)}: ${Date.now() - t0} ms`);
    }
  });
});

describe("WebOutbound: the PR #905 review shapes on a send and on an edit", () => {
  test("an apostrophe, a raw space and a malformed escape never put the coordinates in the room", async () => {
    const sent: string[] = [];
    const edited: string[] = [];
    const ok: WebCall = { kind: "ok", status: 201, body: { seq: 7 } };
    const client = {
      async send(_t: string, m: { text: string }) { sent.push(m.text); return ok; },
      async edit(_t: string, _s: number, text: string) { edited.push(text); return ok; },
    } as unknown as WebRoomClient;
    const out = new WebOutbound({ client, rooms: new WebRooms(), switchOn: async () => true, log: () => {} });
    const texts = [...F1_URLS, ...F2_URLS].map((u, i) => (i % 3 === 0 ? `**${u}**` : i % 3 === 1 ? `地図は ${u}です。` : `הנה ${u} וגם`));
    for (const text of texts) {
      assert.equal((await out.send("web_x@r", "trip-1", text)).ok, true);
      await out.edit("web_x@r", "trip-1", "7", text);
    }
    for (const shown of [...sent, ...edited]) assert.ok(!D.test(shown) && shown.includes(HIDE), shown);
    assert.equal(sent.length, texts.length);
    assert.equal(edited.length, texts.length);
  });
});
