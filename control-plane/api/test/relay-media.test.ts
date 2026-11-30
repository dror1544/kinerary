/**
 * Inbound media: the re-host plane.
 *
 * A Telegram file URL embeds the bot token, so an attachment cannot be named
 * on the wire. The contract's rule is that the PLATFORM CREDENTIAL NEVER
 * CROSSES: the connector downloads with the token it already holds and hands
 * the gateway `{connector}/relay/media/{id}` instead.
 *
 * Two of these tests are about that rule rather than about media working, and
 * they are the ones worth keeping if the feature is ever rewritten: no bot
 * token anywhere in the event, and no unauthenticated read of an organizer's
 * document.
 *
 * The dropped-attachment case is a regression test with a date on it. Before
 * 2026-09-03 a caption-less document produced `NO_TEXT` and was discarded, so
 * "upload your trip plan" was a dead end that looked like success to the
 * organizer.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { MediaStore, MEDIA_MAX_BYTES, MEDIA_TTL_MS } from "../src/relay/media-store.js";
import { toWireEventWithMedia, sniffContentType } from "../src/relay/normalize.js";
import { contentDispositionFor } from "../src/relay/connector.js";

const BOT_TOKEN = "8463178587:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

function fakeTelegram(bytes: Buffer, mime = "application/pdf") {
  return {
    async fetchFile(_fileId: string, maxBytes: number) {
      if (bytes.length > maxBytes) return null;
      return { bytes, mime };
    },
  };
}

const message = {
  chat: { id: 391627336 },
  message_id: 42,
  document: { file_id: "BQACAgQAAx", file_name: "trip-plan.pdf", mime_type: "application/pdf" },
} as never;

describe("media store", () => {
  test("ids are 128-bit random hex, so the reference is the capability", () => {
    const store = new MediaStore();
    const a = store.put({ kind: "document", mime: "application/pdf", size: 3, bytes: Buffer.from("abc") })!;
    const b = store.put({ kind: "document", mime: "application/pdf", size: 3, bytes: Buffer.from("abc") })!;
    assert.match(a, /^[0-9a-f]{32}$/);
    assert.notEqual(a, b, "two puts must not collide");
  });

  test("an expired re-host is indistinguishable from an unknown one", () => {
    let now = 1_000_000;
    const store = new MediaStore(() => now);
    const id = store.put({ kind: "document", mime: "application/pdf", size: 3, bytes: Buffer.from("abc") })!;
    assert.ok(store.get(id), "readable before expiry");
    now += 61 * 60 * 1000;
    assert.equal(store.get(id), null, "gone after the ~1h TTL");
    assert.equal(store.get("f".repeat(32)), null, "same answer for an id that never existed");
  });

  test("oversize is refused, not truncated", () => {
    const store = new MediaStore();
    const tooBig = Buffer.alloc(MEDIA_MAX_BYTES + 1);
    assert.equal(store.put({ kind: "document", mime: "application/pdf", size: tooBig.length, bytes: tooBig }), null);
    assert.equal(store.size, 0);
  });
});

describe("media store total cap", () => {
  const entry = (size: number) => ({ kind: "document" as const, mime: "application/pdf", size, bytes: Buffer.alloc(size) });

  test("a put that would pass the total is refused, and nothing held is evicted to make room", () => {
    const store = new MediaStore(Date.now, 100);
    const a = store.put(entry(60));
    assert.ok(a);
    assert.equal(store.put(entry(50)), null, "60 + 50 > 100");
    assert.ok(store.get(a!), "the held entry is still there");
    assert.ok(store.put(entry(40)), "60 + 40 fits exactly");
    assert.equal(store.bytesHeld, 100);
  });

  test("expired entries free their bytes: a refused put sweeps first, and get/sweep release them", () => {
    let now = 1_000;
    const store = new MediaStore(() => now, 100);
    const a = store.put(entry(80));
    assert.ok(a);
    now += MEDIA_TTL_MS + 1;
    assert.ok(store.put(entry(80)), "the expired 80 is swept to make room");
    assert.equal(store.bytesHeld, 80);
    assert.equal(store.get(a!), null);
    now += MEDIA_TTL_MS + 1;
    assert.equal(store.sweep(), 1);
    assert.equal(store.bytesHeld, 0);
  });
});

describe("inbound attachment re-hosting", () => {
  test("a document becomes a re-hosted reference, and the bot token never appears", async () => {
    const store = new MediaStore();
    const event = await toWireEventWithMedia(
      message, "391627336", "", "trip-intake",
      { fileId: "BQACAgQAAx", kind: "document", mime: "application/pdf", filename: "trip-plan.pdf" },
      { telegram: fakeTelegram(Buffer.from("%PDF-1.4 itinerary")), store, baseUrl: "http://127.0.0.1:4312" },
    );

    assert.equal(event.message_type, "document");
    assert.equal(event.media_urls?.length, 1);
    assert.match(event.media_urls![0]!, /^http:\/\/127\.0\.0\.1:4312\/relay\/media\/[0-9a-f]{32}$/);

    // The rule this whole design exists for.
    const serialized = JSON.stringify(event);
    assert.equal(serialized.includes(BOT_TOKEN), false, "bot token must never cross the wire");
    assert.equal(serialized.includes("api.telegram.org"), false, "no platform URL either");
  });

  test("the media descriptor parallels media_urls", async () => {
    const store = new MediaStore();
    const event = await toWireEventWithMedia(
      message, "391627336", "here is our plan", "trip-intake",
      { fileId: "BQACAgQAAx", kind: "document", mime: "application/pdf", filename: "trip-plan.pdf" },
      { telegram: fakeTelegram(Buffer.from("%PDF-1.4 itinerary")), store, baseUrl: "http://127.0.0.1:4312" },
    );
    assert.equal(event.media?.length, event.media_urls?.length);
    assert.equal(event.media![0]!.kind, "document");
    assert.equal(event.media![0]!.filename, "trip-plan.pdf");
    assert.equal(event.media![0]!.mime, "application/pdf");
    assert.equal(event.media![0]!.size, Buffer.from("%PDF-1.4 itinerary").length);
    assert.equal(event.text, "here is our plan", "the caption still rides as text");
  });

  test("a failed download degrades to the caption rather than failing the turn", async () => {
    const store = new MediaStore();
    const event = await toWireEventWithMedia(
      message, "391627336", "here is our plan", "trip-intake",
      { fileId: "BQACAgQAAx", kind: "document", mime: "application/pdf" },
      {
        telegram: { async fetchFile() { return null; } },
        store, baseUrl: "http://127.0.0.1:4312",
      },
    );
    assert.equal(event.media_urls, undefined, "no reference to something we do not hold");
    assert.equal(event.text, "here is our plan");
    assert.equal(event.message_type, "text");
  });

  test("with no media plane configured the event is unchanged", async () => {
    const event = await toWireEventWithMedia(
      message, "391627336", "hello", "trip-intake",
      { fileId: "BQACAgQAAx", kind: "document", mime: "application/pdf" },
      undefined,
    );
    assert.equal(event.media_urls, undefined);
    assert.equal(event.text, "hello");
  });
});

describe("content-sniff fallback (issue #163)", () => {
  test("a PDF with no mime_type or file_name from Telegram still lands typed", async () => {
    // 2026-09-16, live: exactly this shape reached the companion as
    // `hyk_31mj.bin` and Hermes's reader refused it outright. Telegram left
    // both `mime_type` and `file_name` empty — real behaviour for a document
    // shared from some phone export flows, not a malformed update.
    const store = new MediaStore();
    const noMetadataMessage = {
      chat: { id: 391627336 },
      message_id: 43,
      document: { file_id: "BQACAgQAAy" },
    } as never;
    const event = await toWireEventWithMedia(
      noMetadataMessage, "391627336", "", "trip-intake",
      { fileId: "BQACAgQAAy", kind: "document", mime: "application/octet-stream" },
      {
        telegram: fakeTelegram(Buffer.from("%PDF-1.4 itinerary"), "application/octet-stream"),
        store, baseUrl: "http://127.0.0.1:4312",
      },
    );

    assert.equal(event.media?.[0]?.mime, "application/pdf", "sniffed from the %PDF- bytes, not left as octet-stream");
    assert.equal(event.media?.[0]?.filename, "document.pdf", "synthesized so a downstream reader sees a real extension");
  });

  test("a mime Telegram did report is never second-guessed", async () => {
    const store = new MediaStore();
    const event = await toWireEventWithMedia(
      message, "391627336", "", "trip-intake",
      { fileId: "BQACAgQAAx", kind: "document", mime: "application/pdf", filename: "trip-plan.pdf" },
      { telegram: fakeTelegram(Buffer.from("%PDF-1.4 itinerary")), store, baseUrl: "http://127.0.0.1:4312" },
    );
    assert.equal(event.media?.[0]?.mime, "application/pdf");
    assert.equal(event.media?.[0]?.filename, "trip-plan.pdf", "Telegram's own filename is kept, not overwritten");
  });

  test("unrecognized bytes with no metadata stay octet-stream rather than a wrong guess", () => {
    assert.equal(sniffContentType(Buffer.from("just some text, not a known format")), null);
  });
});

describe("a filename that is not ASCII", () => {
  test("is encoded rather than thrown at Node", () => {
    // 2026-09-07, live: an organizer uploaded a trip plan whose filename was in
    // Hebrew. Node refuses non-ASCII bytes in a header value, so serving it
    // threw ERR_INVALID_CHAR — and because the throw happened inside the HTTP
    // request handler, it took the WHOLE RELAY PROCESS down. The bot went
    // silent mid-interview and nothing in the interview logs explained why:
    // the failure was in the media plane, triggered by the gateway fetching a
    // document the organizer had successfully uploaded.
    //
    // RFC 6266: the plain `filename` parameter is ASCII-only, and `filename*`
    // carries the real one as percent-encoded UTF-8. Both are sent — the
    // fallback for anything that does not understand the extended form.
    const header = contentDispositionFor("תוכנית הטיול.md");
    assert.match(header, /^attachment/);
    // Nothing outside ASCII survives into the raw header bytes.
    // eslint-disable-next-line no-control-regex
    assert.ok(/^[\x20-\x7e]*$/.test(header), `header must be ASCII-safe: ${header}`);
    assert.match(header, /filename\*=UTF-8''/);
    assert.match(header, /%D7%AA/, "the Hebrew is percent-encoded, not dropped");
  });

  test("an ASCII filename still reads naturally", () => {
    const header = contentDispositionFor("japan.pdf");
    assert.match(header, /filename="japan\.pdf"/);
  });

  test("quotes and newlines cannot break out of the header", () => {
    // A filename is organizer-supplied text arriving over Telegram. A quote
    // would end the quoted-string early; a CR/LF would inject a header.
    //
    // The property that matters is that neither SURVIVES — not that the words
    // around them are scrubbed. "X-Evil: 1" left inside a quoted filename on
    // one line is a strange filename, not a header.
    const header = contentDispositionFor('a"b\r\nX-Evil: 1.md');
    assert.doesNotMatch(header, /[\r\n]/, "no line break survives");
    assert.doesNotMatch(header, /filename="[^"]*"[^;]/, "the quoted string is not escaped early");
    assert.equal((header.match(/"/g) ?? []).length, 2, "exactly one quoted string");
  });

  test("no filename means no parameter at all", () => {
    assert.equal(contentDispositionFor(undefined), "attachment");
  });
});
