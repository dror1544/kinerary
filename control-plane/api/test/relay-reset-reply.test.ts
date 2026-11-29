import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { WebSocket } from "ws";
import { RelayConnector } from "../src/relay/connector.js";
import { detectInternalLeak } from "../src/relay/internal-leak.js";
import { makeUpgradeToken, type WireMessageEvent } from "../src/relay/protocol.js";
import {
  HERMES_RESET_BANNER_OPENINGS,
  isHermesResetBanner,
  PendingResets,
  PENDING_RESET_TTL_MS,
  resetAcknowledgement,
  SESSION_RESET_WIRE_TEXT,
} from "../src/relay/start-fresh.js";
import { UI_STRINGS } from "../src/intake-copy.js";
import type { ChatInfo, SendResult, TelegramClient } from "../src/relay/telegram-api.js";
import { hermesMirror, renderTemplate } from "./support/hermes-mirror.js";

// After `/new` the family gets the relay's OWN short reply, and Hermes's banner (header, model, provider, context, a random
// English tip) is never shown (owner's decision, 2026-11-29). The relay knows a reply belongs to a reset it forwarded by a
// short-lived marker set when the bare `/new` is pushed to the gateway (start-fresh.ts, PendingResets).
//
// The banner is rendered from the strings captured from Hermes's own locale at the pinned revision
// (test/fixtures/hermes-mirror.json, `reset_banner_strings`), so these tests follow Hermes's wording, not a hand copy.

const SECRET = "test-gateway-secret";
const PROFILE = "companion-colmar";

class FakeTelegram implements TelegramClient {
  readonly sent: { chatId: string; text: string; replyTo?: string }[] = [];
  async sendMessage(p: { chatId: string; text: string; replyTo?: string }): Promise<SendResult> {
    this.sent.push(p);
    return { ok: true, messageId: "555" };
  }
  async editMessageText(): Promise<SendResult> { return { ok: true }; }
  async sendChatAction(): Promise<void> {}
  async answerCallbackQuery(): Promise<void> {}
  async getChatInfo(): Promise<ChatInfo | null> { return { name: "Trip", type: "group" }; }
  async getUpdates(): Promise<unknown[]> { return []; }
  async deleteWebhookIfPresent(): Promise<void> {}
}

interface Harness { connector: RelayConnector; telegram: FakeTelegram; port: number; clock: { now: number }; expects: boolean[] }

async function withConnector(fn: (h: Harness) => Promise<void>, options: { language?: "he" | "en"; languageFails?: boolean } = {}): Promise<void> {
  const telegram = new FakeTelegram();
  const clock = { now: 1_000_000 };
  const expects: boolean[] = [];
  const connector = new RelayConnector({
    gatewaySecrets: [SECRET],
    telegram,
    port: 0,
    now: () => clock.now,
    resolveRoute: async () => ({ kind: "companion", tripId: "trip-1", hermesProfile: PROFILE, assistantNames: [], platform: "telegram" }),
    languageOf: async () => {
      if (options.languageFails) throw new Error("db down");
      return options.language ?? "en";
    },
    setExpectsReply: async (_chat, value) => { expects.push(value); },
  });
  await connector.listen();
  const port = connector.address;
  assert.ok(port);
  try {
    await fn({ connector, telegram, port, clock, expects });
  } finally {
    await connector.close();
  }
}

async function dial(port: number): Promise<{ ws: WebSocket; frames: Record<string, unknown>[] }> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/relay`, { headers: { authorization: `Bearer ${makeUpgradeToken(PROFILE, SECRET, 300)}` } });
  const frames: Record<string, unknown>[] = [];
  ws.on("message", (raw) => {
    for (const line of String(raw).split("\n")) if (line.trim()) frames.push(JSON.parse(line));
  });
  await new Promise<void>((resolve, reject) => { ws.once("open", () => resolve()); ws.once("error", reject); });
  return { ws, frames };
}

async function waitFor<T>(get: () => T | undefined, timeoutMs = 2000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = get();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 10));
  }
}

function turn(chat: string, sender: string, messageId: string, text = SESSION_RESET_WIRE_TEXT, chatType = "group"): WireMessageEvent {
  return {
    text, message_type: "text", message_id: messageId,
    source: { platform: "telegram", chat_id: chat, chat_type: chatType, chat_name: null, user_id: sender, user_name: "Dana", thread_id: null, chat_topic: null, profile: PROFILE },
  };
}

/** What Hermes's `_handle_reset_command` returns: header, a blank line and the session-info block, then the tip. */
function hermesBanner(header: keyof typeof HEADERS = "default", parts: { info?: boolean; tip?: boolean } = {}): string {
  const s = hermesMirror.reset_banner_strings;
  const head = renderTemplate(s[HEADERS[header]]!);
  const info = [s["gateway.session.info_model"], s["gateway.session.info_provider"], s["gateway.session.info_context"]]
    .map((t) => renderTemplate(t!)).join("\n");
  const body = parts.info === false ? head : `${head}\n\n${info}`;
  return parts.tip === false ? body : `${body}${renderTemplate(s["gateway.reset.tip"]!)}`;
}
const HEADERS = {
  default: "gateway.reset.header_default",
  new: "gateway.reset.header_new",
  titled: "gateway.reset.header_titled",
  topic: "gateway.topic.new_header",
} as const;

/** The companion's gateway sends `content` to `chat`, optionally as a reply to `replyTo`; resolves with the outbound_result. */
async function gatewaySends(h: Harness, ws: WebSocket, frames: Record<string, unknown>[], chat: string, content: string, replyTo?: string): Promise<Record<string, unknown>> {
  const requestId = `r${frames.length}_${Math.random().toString(36).slice(2, 8)}`;
  ws.send(JSON.stringify({ type: "outbound", requestId, action: { op: "send", chat_id: chat, content, ...(replyTo ? { reply_to: replyTo } : {}) } }) + "\n");
  const frame = await waitFor(() => frames.find((f) => f.type === "outbound_result" && f.requestId === requestId));
  return frame.result as Record<string, unknown>;
}

async function connected(h: Harness): Promise<{ ws: WebSocket; frames: Record<string, unknown>[] }> {
  const dialled = await dial(h.port);
  await waitFor(() => (h.connector.connectedGateways >= 1 ? true : undefined));
  return dialled;
}

const NAMES_THE_MODEL = /model|provider|context|tokens|tip|hermes|openrouter|anthropic|claude|gpt|openai|דגם|מודל|ספק/i;

describe("the relay's own reply to /new replaces Hermes's reset banner", () => {
  test("every opening Hermes writes (first reset, later reset, titled, topic) is replaced by exactly the relay's reply, with no model or provider", async () => {
    await withConnector(async (h) => {
      const { ws, frames } = await connected(h);
      for (const header of ["default", "new", "titled", "topic"] as const) {
        h.telegram.sent.length = 0;
        assert.equal(h.connector.pushInbound(turn("901", "777", "10")), true);
        const result = await gatewaySends(h, ws, frames, "901", hermesBanner(header), "10");
        assert.equal(result.success, true, `${header}: the gateway's per-request future still resolves`);
        assert.equal(h.telegram.sent.length, 1, `${header}: one message reaches the chat`);
        assert.equal(h.telegram.sent[0]!.text, resetAcknowledgement("en"), `${header}: it is the relay's own text`);
        assert.doesNotMatch(h.telegram.sent[0]!.text, NAMES_THE_MODEL);
        assert.equal(h.telegram.sent[0]!.replyTo, "10", "it still answers the /new message");
      }
      ws.close();
    });
  });

  test("a banner without the info block or the tip is replaced too (only the opening decides)", async () => {
    await withConnector(async (h) => {
      const { ws, frames } = await connected(h);
      for (const parts of [{ info: false }, { tip: false }, { info: false, tip: false }]) {
        h.telegram.sent.length = 0;
        h.connector.pushInbound(turn("901", "777", "10"));
        await gatewaySends(h, ws, frames, "901", hermesBanner("default", parts));
        assert.deepEqual(h.telegram.sent.map((m) => m.text), [resetAcknowledgement("en")], JSON.stringify(parts));
      }
      ws.close();
    });
  });

  test("the real, mixed-case text Hermes sends is recognised, not only the lower-cased fixture", async () => {
    await withConnector(async (h) => {
      const { ws, frames } = await connected(h);
      h.connector.pushInbound(turn("901", "777", "10"));
      await gatewaySends(h, ws, frames, "901", "✨ Session reset! Starting fresh.\n\n◆ Model: `some/model`\n◆ Provider: someone\n◆ Context: 200K tokens (detected)\n✦ Tip: use /help.", "10");
      assert.deepEqual(h.telegram.sent.map((m) => m.text), [resetAcknowledgement("en")]);
      ws.close();
    });
  });

  test("the reply is in the trip's language; when the language lookup fails it is English - the family still gets a reply", async () => {
    await withConnector(async (h) => {
      const { ws, frames } = await connected(h);
      h.connector.pushInbound(turn("901", "777", "10"));
      await gatewaySends(h, ws, frames, "901", hermesBanner(), "10");
      assert.deepEqual(h.telegram.sent.map((m) => m.text), [resetAcknowledgement("he")]);
      assert.match(h.telegram.sent[0]!.text, /[א-ת]/u);
      ws.close();
    }, { language: "he" });
    await withConnector(async (h) => {
      const { ws, frames } = await connected(h);
      h.connector.pushInbound(turn("901", "777", "10"));
      await gatewaySends(h, ws, frames, "901", hermesBanner(), "10");
      assert.deepEqual(h.telegram.sent.map((m) => m.text), [resetAcknowledgement("en")]);
      ws.close();
    }, { languageFails: true });
  });

  test("the replacement never opens the reply-capture window, whatever the banner's tip ended with", async () => {
    await withConnector(async (h) => {
      const { ws, frames } = await connected(h);
      h.connector.pushInbound(turn("901", "777", "10"));
      await gatewaySends(h, ws, frames, "901", `${hermesBanner("default", { tip: false })}\n✦ Tip: did you know you can ask what is next?`, "10");
      assert.deepEqual(h.expects, [false], "a tip ending in a question mark must not capture the family's next message");
      ws.close();
    });
  });
});

describe("what is never touched", () => {
  test("a reply that is not the banner (a confirmation prompt, an error, an ordinary answer) goes out as it came, and the marker stays for the banner", async () => {
    await withConnector(async (h) => {
      const { ws, frames } = await connected(h);
      h.connector.pushInbound(turn("901", "777", "10"));
      const confirm = "⚠️ **Confirm /new**\n\nThis starts a fresh session and discards the current conversation history.";
      await gatewaySends(h, ws, frames, "901", confirm, "10");
      await gatewaySends(h, ws, frames, "901", "Something went wrong, please try again.", "10");
      // Through the existing path: the leak check may hold the prompt back, but nothing is ever rewritten into our reply.
      assert.ok(h.telegram.sent.some((m) => m.text === "Something went wrong, please try again."), "the error is delivered as it came");
      for (const m of h.telegram.sent) assert.notEqual(m.text, resetAcknowledgement("en"), "never replaced silently");
      assert.equal(h.connector.pendingResets.count("901"), 1, "an unrelated reply does not clear the marker: the banner may still follow");
      h.telegram.sent.length = 0;
      await gatewaySends(h, ws, frames, "901", hermesBanner(), "10");
      assert.deepEqual(h.telegram.sent.map((m) => m.text), [resetAcknowledgement("en")]);
      ws.close();
    });
  });

  test("a banner with no pending marker is untouched (the existing leak check still judges it)", async () => {
    await withConnector(async (h) => {
      const { ws, frames } = await connected(h);
      const banner = hermesBanner();
      await gatewaySends(h, ws, frames, "901", banner, "10");
      for (const m of h.telegram.sent) assert.notEqual(m.text, resetAcknowledgement("en"));
      assert.equal(h.telegram.sent.length === 0 || h.telegram.sent[0]!.text === banner, true, "delivered as it came, or held back by the leak check - never rewritten");
      ws.close();
    });
  });

  test("a marker belongs to its chat: a banner in another chat is untouched", async () => {
    await withConnector(async (h) => {
      const { ws, frames } = await connected(h);
      h.connector.pushInbound(turn("901", "777", "10"));
      await gatewaySends(h, ws, frames, "902", hermesBanner(), "10");
      for (const m of h.telegram.sent) assert.notEqual(m.text, resetAcknowledgement("en"));
      assert.equal(h.connector.pendingResets.count("901"), 1);
      ws.close();
    });
  });

  test("only the bare /new makes a marker: an ordinary message, or one that merely mentions /new, makes none", async () => {
    await withConnector(async (h) => {
      const { ws } = await connected(h);
      h.connector.pushInbound(turn("901", "777", "10", "what does /new do?"));
      h.connector.pushInbound(turn("901", "777", "11", "/new my title"));
      h.connector.pushInbound(turn("901", "777", "12", "hello"));
      assert.equal(h.connector.pendingResets.count("901"), 0);
      ws.close();
    });
  });

  test("a /new that reached no gateway leaves no marker", async () => {
    await withConnector(async (h) => {
      assert.equal(h.connector.pushInbound(turn("901", "777", "10")), false);
      assert.equal(h.connector.pendingResets.count("901"), 0);
    });
  });
});

describe("a group keeps one marker per sender", () => {
  test("two members reset at once: each banner consumes the marker of the message it answers, and a third banner finds none", async () => {
    await withConnector(async (h) => {
      const { ws, frames } = await connected(h);
      h.connector.pushInbound(turn("-1002000901", "777", "10"));
      h.connector.pushInbound(turn("-1002000901", "888", "11"));
      assert.equal(h.connector.pendingResets.count("-1002000901"), 2);
      assert.deepEqual(h.connector.pendingResets.senders("-1002000901").sort(), ["777", "888"]);

      await gatewaySends(h, ws, frames, "-1002000901", hermesBanner(), "11");
      assert.deepEqual(h.connector.pendingResets.senders("-1002000901"), ["777"], "the banner that answered 888's message consumed 888's marker, not 777's");

      await gatewaySends(h, ws, frames, "-1002000901", hermesBanner(), "10");
      assert.equal(h.connector.pendingResets.count("-1002000901"), 0);
      assert.deepEqual(h.telegram.sent.map((m) => m.text), [resetAcknowledgement("en"), resetAcknowledgement("en")]);

      h.telegram.sent.length = 0;
      await gatewaySends(h, ws, frames, "-1002000901", hermesBanner(), "12");
      for (const m of h.telegram.sent) assert.notEqual(m.text, resetAcknowledgement("en"), "no marker left: untouched");
      ws.close();
    });
  });

  test("the same member resetting twice owes two replies, not one", async () => {
    await withConnector(async (h) => {
      const { ws, frames } = await connected(h);
      h.connector.pushInbound(turn("-1002000901", "777", "10"));
      h.connector.pushInbound(turn("-1002000901", "777", "11"));
      await gatewaySends(h, ws, frames, "-1002000901", hermesBanner());
      await gatewaySends(h, ws, frames, "-1002000901", hermesBanner());
      assert.deepEqual(h.telegram.sent.map((m) => m.text), [resetAcknowledgement("en"), resetAcknowledgement("en")]);
      ws.close();
    });
  });

  test("a banner that names no message (or one we do not know) consumes the oldest live marker in the chat", async () => {
    await withConnector(async (h) => {
      const { ws, frames } = await connected(h);
      h.connector.pushInbound(turn("-1002000901", "777", "10"));
      h.clock.now += 1000;
      h.connector.pushInbound(turn("-1002000901", "888", "11"));
      await gatewaySends(h, ws, frames, "-1002000901", hermesBanner());
      assert.deepEqual(h.connector.pendingResets.senders("-1002000901"), ["888"]);
      await gatewaySends(h, ws, frames, "-1002000901", hermesBanner(), "unknown-id");
      assert.equal(h.connector.pendingResets.count("-1002000901"), 0);
      ws.close();
    });
  });
});

describe("the marker expires", () => {
  test("PendingResets: a marker older than the timeout is gone, one just inside it is not", () => {
    let now = 5_000;
    const pending = new PendingResets(() => now);
    pending.note("c", "u1", "m1");
    now += PENDING_RESET_TTL_MS - 1;
    assert.equal(pending.count("c"), 1);
    assert.notEqual(pending.claim("c", "m1"), null);
    pending.note("c", "u1", "m2");
    now += PENDING_RESET_TTL_MS + 1;
    assert.equal(pending.count("c"), 0);
    assert.equal(pending.claim("c", "m2"), null);
  });

  test("PendingResets is bounded: a flood of resets in one chat, or of chats, cannot grow it without limit", () => {
    const pending = new PendingResets(() => 1);
    for (let i = 0; i < 100; i++) pending.note("c", "u", `m${i}`);
    assert.ok(pending.count("c") <= 16);
    for (let i = 0; i < 5000; i++) pending.note(`chat${i}`, "u", "m");
    assert.ok(pending.size() <= 1000);
  });

  test("a banner that arrives after the timeout is delivered as it came, and no reply of ours is sent", async () => {
    await withConnector(async (h) => {
      const { ws, frames } = await connected(h);
      h.connector.pushInbound(turn("901", "777", "10"));
      h.clock.now += PENDING_RESET_TTL_MS + 1;
      await gatewaySends(h, ws, frames, "901", hermesBanner(), "10");
      for (const m of h.telegram.sent) assert.notEqual(m.text, resetAcknowledgement("en"));
      assert.equal(h.connector.pendingResets.count("901"), 0);
      ws.close();
    });
  });

  test("a banner that never arrives sends nothing to the family: the marker simply lapses", async () => {
    await withConnector(async (h) => {
      const { ws } = await connected(h);
      h.connector.pushInbound(turn("901", "777", "10"));
      h.clock.now += PENDING_RESET_TTL_MS + 1;
      assert.equal(h.connector.pendingResets.count("901"), 0);
      assert.deepEqual(h.telegram.sent, []);
      ws.close();
    });
  });
});

describe("the strings and the banner openings", () => {
  test("the reply has a Hebrew and an English text, each short, in its own script, naming no model, provider or vendor", () => {
    const en = resetAcknowledgement("en");
    const he = resetAcknowledgement("he");
    assert.notEqual(en, he);
    assert.match(he, /[א-ת]/u);
    assert.doesNotMatch(en, /[א-ת]/u);
    for (const text of [en, he]) {
      assert.ok(text.length > 0 && text.length <= 120, `short: ${text.length}`);
      assert.doesNotMatch(text, NAMES_THE_MODEL);
      assert.equal(detectInternalLeak(text).leaks, false, "the relay's own words pass the leak check");
    }
    assert.ok(UI_STRINGS.en.sessionFresh && UI_STRINGS.he.sessionFresh, "the strings live in the uiString table, both languages");
  });

  test("every banner Hermes can open with, as captured from its locale, is recognised; ordinary and near-miss text is not", () => {
    const s = hermesMirror.reset_banner_strings;
    for (const key of Object.values(HEADERS)) {
      assert.equal(isHermesResetBanner(renderTemplate(s[key]!)), true, key);
      assert.equal(isHermesResetBanner(`  ${renderTemplate(s[key]!).toUpperCase()}`), true, `${key}: case and leading space do not matter`);
    }
    for (const text of [
      "Session reset after being stopped. Conversation history cleared.",
      "Sure - I started a new list of restaurants for you.",
      "Here is the plan for Saturday.",
      "",
    ]) {
      assert.equal(isHermesResetBanner(text), false, text);
    }
  });

  test("the openings the relay matches are all still in Hermes's captured wording (a Hermes upgrade that rewords them fails here)", () => {
    const captured = Object.values(hermesMirror.reset_banner_strings).map((t) => t.toLowerCase().replace(/^[^\p{L}\p{N}]+/u, ""));
    for (const opening of HERMES_RESET_BANNER_OPENINGS) {
      assert.ok(captured.some((t) => t.startsWith(opening)), `${opening} is no longer how Hermes opens a reset banner`);
    }
    for (const key of Object.values(HEADERS)) {
      const t = hermesMirror.reset_banner_strings[key]!.toLowerCase().replace(/^[^\p{L}\p{N}]+/u, "");
      assert.ok(HERMES_RESET_BANNER_OPENINGS.some((o) => t.startsWith(o)), `${key} has no opening the relay recognises`);
    }
  });
});
