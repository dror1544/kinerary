/**
 * Web chat S8 (docs/specs/sprint-9/x-web-group-chat.md), AC-32: for Telegram and WhatsApp the relay rewrites each id-only token of
 * the companion's message to a deep link to the trip site. No database.
 *
 *  - `rewriteChatTokens` / `siteBaseUrl` (web/tokens.ts): what a token becomes, what is never a token, and the site address rule.
 *  - Through the REAL converters (Telegram MarkdownV2, WhatsApp text), and raw tokens through `toWebText`: the web room passes them
 *    on untouched for the site to draw.
 *  - The connector: a Telegram send and a Telegram edit are rewritten, the web room's never is, a trip with no site address has its
 *    tokens removed (not guessed, not raw) with one warning, and the leak filter reads the model's own words first.
 *  - `splitForWeb` never cuts inside a token.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { WebSocket } from "ws";
import { RelayConnector } from "../src/relay/connector.js";
import { detectInternalLeak } from "../src/relay/internal-leak.js";
import { toTelegramMarkdownV2 } from "../src/relay/markdown.js";
import { makeUpgradeToken } from "../src/relay/protocol.js";
import type { ChatInfo, SendResult, TelegramClient } from "../src/relay/telegram-api.js";
import { rewriteChatTokens, siteBaseUrl } from "../src/relay/web/tokens.js";
import { splitForWeb, toWebText } from "../src/relay/web/text.js";
import { toWhatsAppText } from "../src/relay/whatsapp/format.js";
import type { WebDelivery, WebRoomPort } from "../src/relay/web/outbound.js";

const SITE = "https://colmar.trips.example";

describe("siteBaseUrl: only a plain site address is a base for a link", () => {
  test("https and http origins, with their path kept and a trailing slash; a query and a fragment dropped", () => {
    assert.equal(siteBaseUrl("https://colmar.trips.example"), "https://colmar.trips.example/");
    assert.equal(siteBaseUrl("https://colmar.trips.example/"), "https://colmar.trips.example/");
    assert.equal(siteBaseUrl("http://192.0.2.7:3000/trip"), "http://192.0.2.7:3000/trip/");
    assert.equal(siteBaseUrl("https://colmar.trips.example/?a=1#x"), "https://colmar.trips.example/");
  });
  test("anything else is none: a script scheme, credentials, junk, a link-breaking character, a non-string", () => {
    for (const bad of ["javascript:alert(1)", "data:text/html,x", "ftp://x.test", "https://user:pw@x.test", "https://", "not a url", "", "   ",
      "https://x.test/a)b", null, undefined, 5, {}]) {
      assert.equal(siteBaseUrl(bad), null, String(bad));
    }
  });
});

describe("rewriteChatTokens (AC-32)", () => {
  test("each recognised token becomes a link to the site's address for that place, with a fixed label in the trip's language", () => {
    const out = rewriteChatTokens(
      "Dinner is at 20:30 [[item:itm_8f2c]] on [[day:2026-12-03]], see [[booking:17]]. [[action:navigate item:itm_8f2c]] [[action:call booking:17]]",
      { siteUrl: SITE, language: "en" });
    assert.equal(out.text,
      `Dinner is at 20:30 [Open in the plan](${SITE}/#/plan/item/itm_8f2c) on [Open Thu 3 Dec in the plan](${SITE}/#/plan/2026-12-03), see [Open the booking](${SITE}/#/bookings/17). `
      + `[Navigate](${SITE}/#/plan/item/itm_8f2c) [Call](${SITE}/#/bookings/17)`);
    assert.deepEqual([out.linked, out.stripped], [5, 0]);
  });

  // Telegram and WhatsApp keep each link where its token stood, so a message about two places reads place, its links, place, its
  // links. The web room's rule (each place's blocks under its text) is the same order; this pins the other channels to it.
  test("a message about two places: each place's links stay on the line the companion wrote them, directly after that place", () => {
    const written = "Cafe Lumiere is cosy.\n[[item:cafe1]] [[action:navigate item:cafe1]]\n\nBistro Aurore has fine soup.\n[[item:bistro2]] [[action:navigate item:bistro2]]";
    const out = rewriteChatTokens(written, { siteUrl: SITE, language: "en" });
    assert.equal(out.text,
      `Cafe Lumiere is cosy.\n[Open in the plan](${SITE}/#/plan/item/cafe1) [Navigate](${SITE}/#/plan/item/cafe1)\n\n`
      + `Bistro Aurore has fine soup.\n[Open in the plan](${SITE}/#/plan/item/bistro2) [Navigate](${SITE}/#/plan/item/bistro2)`);
    assert.deepEqual([out.linked, out.stripped], [4, 0]);
  });

  test("Hebrew labels and a Hebrew weekday", () => {
    const out = rewriteChatTokens("[[item:a]] [[day:2026-12-03]] [[action:ride item:a]]", { siteUrl: SITE, language: "he" });
    assert.match(out.text, /\[פתיחה בתוכנית\]\(https:\/\/colmar\.trips\.example\/#\/plan\/item\/a\)/);
    assert.match(out.text, /\[פתיחת .*בתוכנית\]\(https:\/\/colmar\.trips\.example\/#\/plan\/2026-12-03\)/);
    assert.match(out.text, /\[הסעה\]\(/);
  });

  test("the link is built from the registry's ids and the trip's own site: a model-written URL, phone or HTML is never in it", () => {
    const text = "Call +1 555 123 4567 or https://evil.test <b>x</b> [[item:itm_ok]]";
    const out = rewriteChatTokens(text, { siteUrl: SITE });
    assert.equal(out.text, `Call +1 555 123 4567 or https://evil.test <b>x</b> [Open in the plan](${SITE}/#/plan/item/itm_ok)`);
  });

  test("a token that is not exactly a known type with a well-formed id is left as written", () => {
    for (const line of ["[[item:<script>]]", "[[item:javascript:alert(1)]]", "[[action:call tel:+15551234567]]", "[[action:navigate day:2026-12-03]]",
      "[[day:2026-02-30]]", "[[booking:0]]", "[[photo:1]]", "[[item:a b]]", "[item:a]"]) {
      assert.deepEqual(rewriteChatTokens(`x ${line} y`, { siteUrl: SITE }), { text: `x ${line} y`, linked: 0, stripped: 0 }, line);
    }
  });

  test("a token whose underscore or hyphen the model escaped (Markdown habit) is still a token; an unrecognised one keeps its text", () => {
    const out = rewriteChatTokens("a [[item:itm\\_8f2c]] b [[item:a\\-b]] c [[item:<x\\_y>]]", { siteUrl: SITE });
    assert.equal(out.text, `a [Open in the plan](${SITE}/#/plan/item/itm_8f2c) b [Open in the plan](${SITE}/#/plan/item/a-b) c [[item:<x\\_y>]]`);
    assert.equal(toWebText("see [[item:itm\\_8f2c]]"), "see [[item:itm_8f2c]]", "and the web path unescapes it before the site reads it");
  });

  test("a repeated token is one link, and the ninth distinct token stays text (the registry's own cap)", () => {
    assert.equal(rewriteChatTokens("[[item:a]] and [[item:a]]", { siteUrl: SITE }).text, `[Open in the plan](${SITE}/#/plan/item/a) and`);
    const tokens = Array.from({ length: 10 }, (_, i) => `[[booking:${i + 1}]]`).join(" ");
    const out = rewriteChatTokens(tokens, { siteUrl: SITE });
    assert.equal(out.linked, 8);
    assert.ok(out.text.endsWith("[[booking:9]] [[booking:10]]"));
  });

  test("with no usable site address recognised tokens are removed and counted, never linked to a guess; other tokens stay", () => {
    for (const siteUrl of [null, undefined, "", "javascript:alert(1)", "https://u:p@x.test"]) {
      const out = rewriteChatTokens("Dinner at 20:30. [[item:a]] [[action:navigate item:a]] [[nope:1]]", { siteUrl });
      assert.deepEqual(out, { text: "Dinner at 20:30. [[nope:1]]", linked: 0, stripped: 2 }, String(siteUrl));
    }
  });
});

describe("through the real converters", () => {
  const rewritten = rewriteChatTokens("Dinner is at 20:30 [[item:itm_8f2c]] [[action:navigate item:itm_8f2c]]", { siteUrl: SITE }).text;

  test("Telegram: a MarkdownV2 link whose destination is the site address, nothing escaped wrongly", () => {
    const v2 = toTelegramMarkdownV2(rewritten);
    assert.ok(v2.includes(`[Open in the plan](${SITE}/#/plan/item/itm_8f2c)`), v2);
    assert.ok(v2.includes(`[Navigate](${SITE}/#/plan/item/itm_8f2c)`), v2);
    assert.ok(!v2.includes("[["), v2);
  });

  test("WhatsApp: a readable label and the address in the text", () => {
    const wa = toWhatsAppText(rewritten);
    assert.ok(wa.includes(`Open in the plan (${SITE}/#/plan/item/itm_8f2c)`), wa);
    assert.ok(!wa.includes("[["), wa);
  });

  test("the web room: raw tokens survive toWebText exactly, for the site to lift into blocks", () => {
    const raw = "Dinner is at 20:30. [[item:itm_8f2c]] [[action:navigate item:itm_8f2c]] [[day:2026-12-03]] [[booking:17]] [[action:open_confirmation booking:17]]";
    assert.equal(toWebText(raw), raw);
    assert.equal(toWebText("**Bold** [[item:itm_a_b_c]] and *it*"), "Bold [[item:itm_a_b_c]] and it");
  });
});

describe("the leak filter reads the model's own words, tokens included", () => {
  test("no token form is mistaken for the interviewer's internals", () => {
    for (const token of ["[[item:itm_8f2c]]", "[[day:2026-12-03]]", "[[booking:17]]", "[[action:navigate item:itm_8f2c]]", "[[action:ride booking:3]]",
      "[[action:call item:legacy_a_b]]", "[[action:open_booking booking:17]]", "[[action:open_confirmation booking:17]]", "[[action:show_day day:2026-12-03]]"]) {
      assert.deepEqual(detectInternalLeak(`The table is booked. ${token}`), { leaks: false }, token);
    }
  });
});

describe("splitForWeb never cuts inside a token", () => {
  test("a token that straddles the limit moves whole to the next message", () => {
    const token = "[[action:navigate item:itm_8f2c]]";
    for (const pad of [0, 1, 5, 12, 20, 30]) {
      const text = `${"word ".repeat(1495)}${"x".repeat(pad)} ${token} tail ${"y".repeat(40)}`;
      const parts = splitForWeb(text, 7500);
      assert.equal(parts.join(" ").includes(token), true, `pad ${pad}: token intact`);
      for (const part of parts) assert.equal(part.split("[[").length, part.split("]]").length, `pad ${pad}: balanced`);
    }
  });
  test("a token placed to span the cut exactly is not split", () => {
    const token = "[[action:navigate item:itm_8f2c]]";
    const head = "a".repeat(7490);
    const parts = splitForWeb(`${head}${token} and more words after it`, 7500);
    assert.ok(parts.some((part) => part.includes(token)));
    assert.ok(parts.every((part) => !part.includes("[[") || part.includes("]]")));
  });
});

// ── the connector ─────────────────────────────────────────────────────────────────────────────────────────────────────
const SECRET = "test-gateway-secret";
const PROFILE = "companion-colmar";

class FakeTelegram implements TelegramClient {
  readonly sent: { chatId: string; text: string }[] = [];
  readonly edited: { chatId: string; text: string }[] = [];
  async sendMessage(p: { chatId: string; text: string }): Promise<SendResult> { this.sent.push(p); return { ok: true, messageId: "555" }; }
  async editMessageText(p: { chatId: string; text: string }): Promise<SendResult> { this.edited.push(p); return { ok: true }; }
  async sendChatAction(): Promise<void> {}
  async answerCallbackQuery(): Promise<void> {}
  async getChatInfo(): Promise<ChatInfo | null> { return { name: "Trip", type: "group" }; }
  async getUpdates(): Promise<unknown[]> { return []; }
  async deleteWebhookIfPresent(): Promise<void> {}
}

class FakeWeb implements WebRoomPort {
  readonly sent: string[] = [];
  readonly edited: string[] = [];
  async enabled(): Promise<boolean> { return true; }
  async send(_chat: string, _trip: string, content: string): Promise<WebDelivery> { this.sent.push(content); return { ok: true, messageId: "1" }; }
  async edit(_chat: string, _trip: string, _id: string, content: string): Promise<WebDelivery> { this.edited.push(content); return { ok: true }; }
  async typing(): Promise<WebDelivery> { return { ok: true }; }
  chatInfo(): { name: string; type: "group" } { return { name: "Trip chat", type: "group" }; }
  replied(): void {}
}

async function withConnector(
  options: { platform?: "telegram" | "web"; siteUrlOf?: (tripId: string) => Promise<string | null>; noSiteOption?: boolean },
  fn: (h: { telegram: FakeTelegram; web: FakeWeb; logs: string[]; send: (content: string, op?: "send" | "edit") => Promise<Record<string, unknown>> }) => Promise<void>,
): Promise<void> {
  const telegram = new FakeTelegram();
  const web = new FakeWeb();
  const logs: string[] = [];
  const connector = new RelayConnector({
    gatewaySecrets: [SECRET], telegram, port: 0, log: (line) => logs.push(line),
    web,
    resolveRoute: async () => ({ kind: "companion", tripId: "trip-1", hermesProfile: PROFILE, assistantNames: [], platform: options.platform ?? "telegram" }),
    languageOf: async () => "en",
    ...(options.noSiteOption ? {} : { siteUrlOf: options.siteUrlOf ?? (async () => SITE) }),
  });
  await connector.listen();
  const port = connector.address;
  assert.ok(port);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/relay`, { headers: { authorization: `Bearer ${makeUpgradeToken(PROFILE, SECRET, 300)}` } });
  const frames: Record<string, unknown>[] = [];
  ws.on("message", (raw) => { for (const line of String(raw).split("\n")) if (line.trim()) frames.push(JSON.parse(line)); });
  await new Promise<void>((resolve, reject) => { ws.once("open", () => resolve()); ws.once("error", reject); });
  const chat = options.platform === "web" ? "web_0123456789abcdef0123456789abcdef@r" : "-100123";
  let n = 0;
  const send = async (content: string, op: "send" | "edit" = "send") => {
    const requestId = `r${n++}`;
    ws.send(JSON.stringify({ type: "outbound", requestId, action: op === "send" ? { op, chat_id: chat, content } : { op, chat_id: chat, message_id: "555", content } }) + "\n");
    for (let i = 0; i < 200; i += 1) {
      const frame = frames.find((f) => f.type === "outbound_result" && f.requestId === requestId);
      if (frame) return frame.result as Record<string, unknown>;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("no outbound_result");
  };
  try { await fn({ telegram, web, logs, send }); } finally { ws.close(); await connector.close(); }
}

describe("the connector (AC-32)", () => {
  test("a Telegram send carries the links in place of the tokens; the raw token never leaves the relay", async () => {
    await withConnector({}, async ({ telegram, send }) => {
      const result = await send("Dinner is at 20:30. [[item:itm_8f2c]] [[action:navigate item:itm_8f2c]]");
      assert.equal(result.success, true);
      assert.equal(telegram.sent.length, 1);
      assert.equal(telegram.sent[0]!.text, `Dinner is at 20:30. [Open in the plan](${SITE}/#/plan/item/itm_8f2c) [Navigate](${SITE}/#/plan/item/itm_8f2c)`);
    });
  });

  test("a Telegram edit (the end of a streamed answer) is rewritten the same way", async () => {
    await withConnector({}, async ({ telegram, send }) => {
      const result = await send("Dinner at 20:30 [[booking:17]]", "edit");
      assert.equal(result.success, true);
      assert.equal(telegram.edited[0]!.text, `Dinner at 20:30 [Open the booking](${SITE}/#/bookings/17)`);
    });
  });

  test("a message with no token is passed through byte for byte", async () => {
    await withConnector({}, async ({ telegram, send }) => {
      await send("Nothing to link [x] here.");
      assert.equal(telegram.sent[0]!.text, "Nothing to link [x] here.");
    });
  });

  test("the web room is not rewritten: the same message reaches the web transport with its tokens", async () => {
    await withConnector({ platform: "web" }, async ({ telegram, web, send }) => {
      const raw = "Dinner is at 20:30. [[item:itm_8f2c]] [[action:navigate item:itm_8f2c]]";
      assert.equal((await send(raw)).success, true);
      assert.deepEqual(web.sent, [raw]);
      assert.equal((await send(raw, "edit")).success, true);
      assert.deepEqual(web.edited, [raw]);
      assert.equal(telegram.sent.length, 0);
    });
  });

  test("no site address: tokens are removed (never raw, never a guessed host) and the relay says so once per trip", async () => {
    for (const siteUrlOf of [async () => null, async () => { throw new Error("db down"); }, undefined]) {
      await withConnector(siteUrlOf ? { siteUrlOf } : { noSiteOption: true }, async ({ telegram, logs, send }) => {
        await send("Dinner at 20:30. [[item:itm_8f2c]] [[action:navigate item:itm_8f2c]]");
        await send("And [[booking:17]] again");
        assert.deepEqual(telegram.sent.map((m) => m.text), ["Dinner at 20:30.", "And again"]);
        assert.equal(logs.filter((line) => line.includes("relay.chat_tokens_without_site_url")).length, 1);
      });
    }
  });

  test("a message of nothing but tokens and no site address sends nothing and still answers the gateway", async () => {
    await withConnector({ siteUrlOf: async () => null }, async ({ telegram, send }) => {
      assert.equal((await send("[[item:itm_8f2c]]")).success, true);
      assert.equal(telegram.sent.length, 0);
    });
  });

  test("a map token never reaches Telegram: it is removed and the words go; a reply of nothing but the token sends nothing", async () => {
    await withConnector({}, async ({ telegram, send }) => {
      const id = `map_${"ab".repeat(12)}`;
      assert.equal((await send(`Here is the route:\n[[map:${id}]]\n1. Petite Venise\n[[item:itm_8f2c]]`)).success, true);
      assert.equal(telegram.sent[0]!.text, `Here is the route:\n\n1. Petite Venise\n[Open in the plan](${SITE}/#/plan/item/itm_8f2c)`);
      assert.equal((await send(`[[map:map\\_${"cd".repeat(12)}]]`)).success, true);
      assert.equal(telegram.sent.length, 1);
      assert.equal((await send(`Route: \\[\\[map:map\\_${"ef".repeat(12)}\\]\\]`)).success, true);
      assert.equal(telegram.sent[1]!.text, "Route:");
      assert.ok(!telegram.sent.some((m) => m.text.includes("map_") || m.text.includes("map:")));
    });
  });

  test("an unknown or malformed token reaches the chat as written", async () => {
    await withConnector({}, async ({ telegram, send }) => {
      await send("See [[item:<script>]] and [[action:call tel:+15551234567]]");
      assert.equal(telegram.sent[0]!.text, "See [[item:<script>]] and [[action:call tel:+15551234567]]");
    });
  });
});

describe("a long place token is never cut by the splitter, and a ')' in the text cannot end the link", () => {
  test("splitForWeb keeps a 180-character token whole across the cut", () => {
    const token = `[[action:navigate place:${"%D7%A9".repeat(26)}]]`;
    const text = `${"a ".repeat(3740)}${token} ${"b ".repeat(200)}`;
    const parts = splitForWeb(text, 7500);
    assert.ok(parts.some((part) => part.includes(token)), "the token is whole in one part");
  });
  test("the rewritten link has no raw ')' from the text", () => {
    const out = rewriteChatTokens("x [[action:navigate place:Shop%29%20evil.example]] y", { siteUrl: SITE, language: "en" });
    assert.equal(out.text, "x [Navigate](https://www.google.com/maps/search/?api=1&query=Shop%29%20evil.example) y");
  });
});

describe("a place the trip does not store becomes a map search link, with or without a site address", () => {
  test("Telegram and WhatsApp get a link built from the decoded text; a site is not needed", () => {
    const id = "Carrefour%20Colmar%20Houssen%2C%20ZAC%20du%20Buhlfeld";
    for (const siteUrl of [SITE, null]) {
      const out = rewriteChatTokens(`Here [[action:navigate place:${id}]]`, { siteUrl, language: "en" });
      assert.equal(out.linked, 1);
      assert.equal(out.stripped, 0);
      assert.equal(out.text, `Here [Navigate](https://www.google.com/maps/search/?api=1&query=${id})`);
    }
  });
  test("an unsafe place stays a plain token the model wrote, never a link", () => {
    const out = rewriteChatTokens("x [[action:navigate place:%3Cscript%3E]]", { siteUrl: SITE, language: "en" });
    assert.equal(out.linked, 0);
  });
});
