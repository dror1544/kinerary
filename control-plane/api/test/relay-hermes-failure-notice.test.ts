/**
 * Hermes failure and explainer notices stay out of the family's group (owner, 2026-12-10).
 *
 * A failed companion turn makes the Hermes gateway write its own operator-language notice into the reply ("⚠️ No reply: every
 * provider in the fallback chain kept failing over ... Send `continue` or switch provider."). The relay used to deliver it. Now
 * (relay/hermes-failure-notice.ts, wired in connector.ts):
 *   - a GROUP chat (Telegram, WhatsApp) gets nothing, and the turn is settled exactly as a suppressed send settles it;
 *   - a private chat and the web room get the relay's OWN short line instead, in the trip's language;
 *   - a real answer with a notice appended keeps the answer and loses the notice;
 *   - a normal answer is never touched.
 * Hermes sends no marker with these, so the match is on the text, anchored on the strings in relay/hermes-notice-copy.ts.
 *
 * No database: the route is injected, the transports are recorders. The WhatsApp half uses the recording bridge, not the DB harness.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { WebSocket } from "ws";
import type { ReplyObserver } from "../src/analytics/emitter.js";
import { RelayConnector } from "../src/relay/connector.js";
import { HERMES_NOTICES, HERMES_PROVIDER_LABELS } from "../src/relay/hermes-notice-copy.js";
import { classifyHermesNotice, HERMES_NOTICE_NOT_TAKEN, HERMES_NOTICE_REPLACEMENT, matchHermesNotice, type NoticeVerdict } from "../src/relay/hermes-failure-notice.js";
import { INTERIM_DELAY_MS, INTERIM_RETIRE_MS, WORKING_CAP_MS, WORKING_RENEW_MS, type InterimScheduler } from "../src/relay/interim.js";
import type { ScopeRoute } from "../src/relay/outbound-scope.js";
import { makeUpgradeToken, type WireMessageEvent } from "../src/relay/protocol.js";
import { systemSendPolicy } from "../src/system-sends.js";
import type { ChatInfo, SendResult, TelegramClient } from "../src/relay/telegram-api.js";

const SECRET = "hermes-notice-test-secret";
const PROFILE = "gw_notice";
const TG_GROUP = "-1001234567";
const TG_DM = "900";
const WA_GROUP = `wa_${"a".repeat(32)}@g`;
const WA_DM = `wa_${"b".repeat(32)}@p`;
const WEB_ROOM = `web_${"c".repeat(32)}@r`;
const REAL_WA_GROUP = "120363000000000001@g.us";
const REAL_WA_DM = "100000000000001@lid";

/** The notice from the owner's report, verbatim. */
const REPORTED = "⚠️ No reply: every provider in the fallback chain kept failing over, so the turn stopped instead of retrying forever. Send `continue` or switch provider.";
const FAILED_TURN = "Your request was not processed. Send it again if you still want me to carry it out.";

class ManualScheduler implements InterimScheduler {
  private next = 1;
  readonly timers = new Map<number, { fn: () => void; ms: number }>();
  set(fn: () => void, ms: number): unknown { const id = this.next++; this.timers.set(id, { fn, ms }); return id; }
  clear(handle: unknown): void { this.timers.delete(handle as number); }
  get live(): number { return this.timers.size; }
  get noticeLive(): number { return [...this.timers.values()].filter((t) => t.ms === INTERIM_DELAY_MS || t.ms === INTERIM_RETIRE_MS).length; }
  delays(): number[] { return [...this.timers.values()].map((t) => t.ms); }
  /** Runs the timer set for `ms` that is still live; false when there is none (it was cleared). */
  fire(ms: number): boolean {
    const hit = [...this.timers.entries()].find(([, t]) => t.ms === ms);
    if (!hit) return false;
    this.timers.delete(hit[0]);
    hit[1].fn();
    return true;
  }
}

class FakeTelegram implements TelegramClient {
  readonly sent: Array<{ chatId: string; text: string; replyTo?: string }> = [];
  readonly edits: Array<{ chatId: string; messageId: string; text: string }> = [];
  readonly actions: string[] = [];
  /** The next this-many sends are refused by Telegram. */
  failNext = 0;
  async sendMessage(p: { chatId: string; text: string; replyTo?: string }): Promise<SendResult> {
    if (this.failNext > 0) { this.failNext -= 1; return { ok: false, error: "TELEGRAM_REFUSED" } as SendResult; }
    this.sent.push(p);
    return { ok: true, messageId: "555" };
  }
  async deleteMessage(): Promise<boolean> { return true; }
  async editMessageText(p: { chatId: string; messageId: string; text: string }): Promise<SendResult> { this.edits.push(p); return { ok: true }; }
  async sendChatAction(p: { chatId: string }): Promise<void> { this.actions.push(p.chatId); }
  async sendChatActionChecked(p: { chatId: string }): Promise<boolean> { this.actions.push(p.chatId); return true; }
  async answerCallbackQuery(): Promise<void> {}
  async getChatInfo(): Promise<ChatInfo | null> { return { name: "Trip", type: "group" }; }
  async getUpdates(): Promise<unknown[]> { return []; }
  async deleteWebhookIfPresent(): Promise<void> {}
}

class RecordingWhatsApp {
  readonly calls: { op: string; chatId: string; text?: string; state?: string; messageId?: string }[] = [];
  private next = 0;
  async health() { return { ok: false as const, reason: "unavailable" as const }; }
  async poll() { return { ok: false as const, reason: "unavailable" as const }; }
  async fetchMedia() { return { ok: false as const, reason: "unavailable" as const }; }
  async send(req: { chatId: string; text: string }) { this.calls.push({ op: "send", chatId: req.chatId, text: req.text }); this.next += 1; return { ok: true as const, value: { messageId: `WAOUT${this.next}`, quoted: false } }; }
  async edit(req: { chatId: string; messageId: string; text: string }) { this.calls.push({ op: "edit", chatId: req.chatId, messageId: req.messageId, text: req.text }); return { ok: true as const, value: { messageId: req.messageId } }; }
  async typing(req: { chatId: string; state?: string }) { this.calls.push({ op: "typing", chatId: req.chatId, ...(req.state ? { state: req.state } : {}) }); return { ok: true as const, value: undefined }; }
  async chatInfo(chatId: string) { return { ok: true as const, value: { kind: "group" as const, chatId, title: "Family", size: 4 } }; }
  async isParticipant() { return { ok: false as const, reason: "unavailable" as const }; }
}

class FakeWeb {
  readonly sent: string[] = [];
  readonly edited: string[] = [];
  readonly repliedKinds: string[] = [];
  async enabled(): Promise<boolean> { return true; }
  async send(_chat: string, _trip: string, content: string): Promise<{ ok: true; messageId: string }> { this.sent.push(content); return { ok: true, messageId: "w1" }; }
  async edit(_chat: string, _trip: string, _id: string, content: string): Promise<{ ok: true }> { this.edited.push(content); return { ok: true }; }
  async typing(): Promise<{ ok: true }> { return { ok: true }; }
  chatInfo(): { name: string; type: "group" } { return { name: "Room", type: "group" }; }
  replied(_chat: string, kind: "sent" | "silent"): void { this.repliedKinds.push(kind); }
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, label: string, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for: ${label}`);
    await wait(5);
  }
}

const platformOf = (chat: string): "telegram" | "whatsapp" | "web" => (chat.startsWith("wa_") ? "whatsapp" : chat.startsWith("web_") ? "web" : "telegram");

const event = (chatId: string, messageId: string): WireMessageEvent => ({
  text: "where is the hotel?", message_type: "text", message_id: messageId,
  source: { platform: "telegram", chat_id: chatId, chat_type: chatId === TG_DM || chatId === WA_DM ? "dm" : "group", chat_name: "Trip", user_id: "777", user_name: "Maya", thread_id: null, chat_topic: null, profile: PROFILE },
});

interface Rig {
  connector: RelayConnector;
  telegram: FakeTelegram;
  whatsapp: RecordingWhatsApp;
  web: FakeWeb;
  scheduler: ManualScheduler;
  lines: string[];
  calls: { events: Array<{ delivery: string; length: number }>; expects: boolean[]; renewed: string[] };
  arm(chatId: string, messageId: string): void;
  reply(chatId: string, content: string, replyTo?: string): Promise<Record<string, unknown>>;
  act(action: Record<string, unknown>): Promise<Record<string, unknown>>;
}

async function withRig(
  fn: (rig: Rig) => Promise<void>,
  options: { language?: "he" | "en"; matcher?: (text: string) => NoticeVerdict } = {},
): Promise<void> {
  const telegram = new FakeTelegram();
  const whatsapp = new RecordingWhatsApp();
  const web = new FakeWeb();
  const scheduler = new ManualScheduler();
  const lines: string[] = [];
  const calls = { events: [] as Array<{ delivery: string; length: number }>, expects: [] as boolean[], renewed: [] as string[] };
  const observer: ReplyObserver = { replySent: (_chat, delivery, length) => { calls.events.push({ delivery, length }); } };
  const connector = new RelayConnector({
    gatewaySecrets: [SECRET], telegram, port: 0, log: (l) => lines.push(l),
    resolveRoute: async (chatId) => ({ kind: "companion", tripId: "trip-1", hermesProfile: PROFILE, assistantNames: [], platform: platformOf(chatId) }) as ScopeRoute,
    languageOf: async () => options.language ?? "en",
    systemSends: systemSendPolicy({ telegram: true, web: true, whatsapp: true }),
    whatsapp: whatsapp as never,
    whatsappAddressOf: async (alias: string) => (alias === WA_GROUP ? REAL_WA_GROUP : alias === WA_DM ? REAL_WA_DM : null),
    web: web as never,
    interim: { scheduler },
    setExpectsReply: async (_c, e) => { calls.expects.push(e); },
    renewConversation: async (c) => { calls.renewed.push(c); },
    assistantEvents: observer,
    ...(options.matcher ? { hermesNoticeMatcher: options.matcher } : {}),
  });
  await connector.listen();
  const ws = new WebSocket(`ws://127.0.0.1:${connector.address}/relay`, { headers: { authorization: `Bearer ${makeUpgradeToken(PROFILE, SECRET, 300)}` } });
  const frames: Record<string, unknown>[] = [];
  ws.on("message", (raw) => { for (const line of String(raw).split("\n")) if (line.trim()) frames.push(JSON.parse(line)); });
  await new Promise<void>((resolve, reject) => { ws.once("open", () => resolve()); ws.once("error", reject); });
  await until(() => connector.connectedGateways === 1, "gateway connected");
  let n = 0;
  const rig: Rig = {
    connector, telegram, whatsapp, web, scheduler, lines, calls,
    arm: (chatId, messageId) => { assert.equal(connector.pushInbound(event(chatId, messageId), { explicit: true }), true); },
    reply: (chatId, content, replyTo) => rig.act({ op: "send", chat_id: chatId, content, ...(replyTo ? { reply_to: replyTo } : {}) }),
    async act(action) {
      const requestId = `r${n++}`;
      ws.send(JSON.stringify({ type: "outbound", requestId, action }) + "\n");
      await until(() => frames.some((f) => f.type === "outbound_result" && f.requestId === requestId), "outbound_result");
      return frames.find((f) => f.type === "outbound_result" && f.requestId === requestId)!.result as Record<string, unknown>;
    },
  };
  try {
    await fn(rig);
  } finally {
    ws.close();
    await connector.close();
  }
}

/** The notice Hermes returns for a message it refused while another turn runs (gateway.busy.another_turn_running). */
const BUSY_NOTICE = "⏳ Another turn is still running on this session. To protect the transcript, this message was not processed. Wait for the active turn to finish, then resend it.";

const noticeLines = (rig: Rig) => rig.lines.filter((l) => l.includes("relay.hermes_failure_notice")).map((l) => JSON.parse(l) as Record<string, unknown>);

// ---------------------------------------------------------------------------------------------------------------------------------
describe("the matcher: every notice Hermes ships is recognised, and ordinary text is not", () => {
  /** A catalogue line as it is sent: placeholders filled. */
  const render = (template: string): string => template.replace(/\{[A-Za-z_]+(?::[^}]*)?\}/g, "3");
  const firstText = (key: string, locale = "en"): string => HERMES_NOTICES[key]!.text[locale]![0]!;

  test("every entry of the data file, in every locale, rendered: a notice, with nothing kept, and `refused` as the table says (a tail line follows a starter)", () => {
    let count = 0;
    for (const [key, entry] of Object.entries(HERMES_NOTICES)) {
      for (const [locale, texts] of Object.entries(entry.text)) {
        for (const template of texts) {
          const line = render(template);
          const verdict = matchHermesNotice(entry.tail ? `${REPORTED}\n${line}` : line);
          assert.equal(verdict.kind, "notice", `${key}/${locale}: ${template}`);
          if (verdict.kind !== "notice") continue;
          assert.equal(verdict.keep, "", `${key}/${locale}`);
          if (!entry.tail) assert.equal(verdict.refused, entry.refused === true, `${key}/${locale}`);
          // a tail line alone is not a notice: it can only follow one
          if (entry.tail) assert.deepEqual(matchHermesNotice(line), { kind: "none" }, `${key}/${locale} alone`);
          count += 1;
        }
      }
    }
    assert.ok(count > 900, `the table is not empty (${count})`);
  });

  test("the same strings arrive MarkdownV2-escaped, without the emoji variation selector, with no-break spaces, zero-width marks and curly apostrophes: still recognised", () => {
    const escaped = (s: string) => s.replace(/([_*[\]()~`>#+\-=|{}.!\\])/g, "\\$1");
    const escapedNotice = escaped("⚠️ File-mutation verifier: 2 file edit(s) FAILED this turn despite any wording above that may suggest otherwise. Run `git status` or `read_file` to confirm what actually landed.");
    assert.equal(matchHermesNotice(escapedNotice).kind, "notice");
    assert.equal(matchHermesNotice(escaped(FAILED_TURN)).kind, "notice");
    assert.equal(matchHermesNotice(REPORTED.replace("⚠️", "⚠")).kind, "notice");
    assert.equal(matchHermesNotice(REPORTED.replace("⚠️", "⚠︎")).kind, "notice", "text variation selector");
    assert.equal(matchHermesNotice(REPORTED.replace("No reply", "No​ reply‏").replace("⚠️", "‎⚠️")).kind, "notice", "zero-width and direction marks");
    assert.equal(matchHermesNotice(firstText("gateway.errors.generic_failed").replace("couldn't", "couldn’t")).kind, "notice", "curly apostrophe");
    for (const locale of ["fr", "ru", "zh", "ja", "de"]) assert.equal(matchHermesNotice(firstText("explainer.exit.budget_exhausted", locale)).kind, "notice", locale);
    assert.equal(matchHermesNotice(firstText("explainer.exit.budget_exhausted", "fr").replace(/ /g, " ")).kind, "notice", "French, no-break spaces");
  });

  test("no entry can become a match-anything line: the text OUTSIDE the placeholders is long enough, in every locale", () => {
    for (const [key, entry] of Object.entries(HERMES_NOTICES)) {
      for (const [locale, texts] of Object.entries(entry.text)) {
        for (const template of texts) {
          const literal = template.split(/\{[A-Za-z_]+(?::[^}]*)?\}/).join("").trim();
          // a CJK sentence is a third of the characters of the same sentence in English; a tail line is only ever read after a starter
          const floor = entry.tail ? 8 : ["ja", "ko", "zh", "zh-hant"].includes(locale) ? 10 : 30;
          assert.ok(literal.length >= floor, `${key}/${locale}: "${literal}"`);
        }
      }
    }
  });

  test("Hermes's own failure copy: exhausted retries with its 'Provider said' line, with the failed-turn line after it, the '(empty)' rewrite, the content-policy copy", () => {
    const exhausted = "OpenRouter rate-limited every one of 3 attempts — it looks temporarily unavailable. Wait a minute and send /retry, or switch models with /model. To avoid this in future, add a backup provider with `hermes fallback add`.\n\nProvider said: 429 too many requests";
    for (const text of [
      exhausted,
      `${exhausted}\n\n${FAILED_TURN}`,
      "⚠️ gpt-5.4 didn't produce a reply this time, even after retries. Send `continue` to try again, or switch models with /model.",
      "OpenRouter's safety filter refused this request, so the model didn't answer. Try rewording your message or removing sensitive attachments, or switch to another model with /model.\n\nProvider said: blocked",
    ]) assert.deepEqual({ ...matchHermesNotice(text), key: "" }, { kind: "notice", key: "", refused: false, keep: "" }, text);
  });

  test("a Hermes paragraph this table has not seen, ahead of the failed-turn line, is the companion's text as far as the relay can tell: it is kept (a leak accepted over a dropped answer)", () => {
    assert.deepEqual(
      matchHermesNotice(`An unknown provider paragraph Hermes wrote that this table has not seen.\n\n${FAILED_TURN}`),
      { kind: "notice", key: "hermes.turn_failure_copy.failed_turn_notice", refused: false, keep: "An unknown provider paragraph Hermes wrote that this table has not seen." },
    );
  });

  test("Hermes ships no Hebrew locale: the table has none, and says so rather than inventing one", () => {
    const locales = new Set(Object.values(HERMES_NOTICES).flatMap((e) => Object.keys(e.text)));
    assert.ok(locales.has("en") && locales.has("de") && locales.has("zh-hant"), [...locales].join(","));
    assert.equal(locales.has("he"), false);
  });

  test("stacked: an answer, the explainer, then the failed-turn line - only the answer is kept", () => {
    const verdict = matchHermesNotice(`Landing at 5, gate B12.\n\n${REPORTED}\n\n${FAILED_TURN}`);
    assert.deepEqual(verdict, { kind: "notice", key: "explainer.exit.rebuilt_restart_limit_exceeded", refused: false, keep: "Landing at 5, gate B12." });
  });

  test("the hard-coded fallback with no emoji (the older Hermes), and the generic failure with its second line", () => {
    assert.equal(matchHermesNotice("No reply: the turn stopped while a tool result was still pending. Send `continue` to let the model summarize.").kind, "notice");
    const generic = "⚠️ Something went wrong and I couldn't finish this reply. The AI model service rejected the request.\nUse /retry to try again, or /new to start a fresh conversation. Technical details are in the gateway log (`hermes logs`).";
    assert.equal(matchHermesNotice(generic).kind, "notice");
    assert.equal(matchHermesNotice(`${generic}\n\nThis turn did not complete. Some actions may already have run; verify their effects before resending.`).kind, "notice");
  });

  test("ordinary text is never a notice: a mention of 'no reply', a warning the model wrote, a quote of a failure, an empty string", () => {
    for (const text of [
      "There was no reply from the hotel yet, I will check again tomorrow.",
      "No reply: that is what the airline's page says for this flight.",
      "⚠️ Heads up: the museum is closed on Mondays.",
      "Your request was not processed by the museum's website, so I called them.",
      "The request failed twice, then it worked.",
      "I will send it again if you still want me to carry it out.",
      "",
      "   ",
    ]) assert.deepEqual(matchHermesNotice(text), { kind: "none" }, text);
  });

  test("a real answer is delivered WHOLE when a notice-looking line is not the tail of the message (boundary review, 2026-12-10)", () => {
    for (const [name, text] of Object.entries({
      "a notice quoted mid-answer, then explained": `The bot sent me this:\n${FAILED_TURN}\nIt only means the bot hit an error; nothing is wrong with your booking.`,
      "a heading, then the model's own No reply line": "Hotel status\n⚠️ No reply: the hotel hasn't answered our email yet, so I will call them tomorrow.",
      "a plan with a No reply line in the middle": "Day 1: museum\n⚠️ No reply: the restaurant has not confirmed yet\nDay 3: the market, then the train",
      "a line that ends like a notice but starts with a sentence": "The bot said OpenRouter rejected your API key, so the model can't be reached. Update it in Settings → Providers, or run `hermes setup` in a terminal.",
      "a companion's own lead-in in German": "⚠️ Keine Antwort: das Hotel hat noch nicht geantwortet.",
      "a companion's own lead-in in Spanish": "⚠️ Sin respuesta: el hotel aún no contestó.",
      "a lead-in with free text after it": "⚠️ No reply: the hotel has not answered, so I will ring them.",
    })) assert.deepEqual(matchHermesNotice(text), { kind: "none" }, name);
  });

  test("a leading {label} is exact: EVERY provider label Hermes ships, in every template that opens with one, is a notice (the 4-word 'ChatGPT or Codex Subscription' included); an unknown label is not", () => {
    const leading = Object.entries(HERMES_NOTICES).filter(([, e]) => !e.tail).flatMap(([key, e]) => (e.text.en ?? []).filter((t) => t.startsWith("{")).map((t) => ({ key, t })));
    assert.ok(leading.length >= 12, `templates that open with a placeholder (${leading.length})`);
    assert.ok(HERMES_PROVIDER_LABELS.length >= 50 && HERMES_PROVIDER_LABELS.includes("ChatGPT or Codex Subscription"), String(HERMES_PROVIDER_LABELS.length));
    for (const label of HERMES_PROVIDER_LABELS) {
      for (const { key, t } of leading) {
        const line = t.replace(/^\{[A-Za-z_]+(?::[^}]*)?\}/, label).replace(/\{[A-Za-z_]+(?::[^}]*)?\}/g, "3");
        assert.equal(matchHermesNotice(line).kind, "notice", `${key} / ${label}`);
      }
    }
    for (const stranger of ["Hotel Bristol", "The bot said OpenRouter", "Our travel agent", "A provider, sadly"]) {
      assert.deepEqual(matchHermesNotice(`${stranger} rejected your API key, so the model can't be reached. Update it in Settings → Providers, or run \`hermes setup\` in a terminal.`), { kind: "none" }, stranger);
    }
    // a model id or a provider slug (Hermes falls back to the raw id when it has no label) is one token
    assert.equal(matchHermesNotice("my-gateway/custom:v2 rejected your API key, so the model can't be reached. Update it in Settings → Providers, or run `hermes setup` in a terminal.").kind, "notice");
  });

  test("zero-width joiner, soft hyphen and every curly apostrophe are ignored when matching", () => {
    assert.equal(matchHermesNotice(REPORTED.replace("kept failing", "kept\u200D fail\u00ADing").replace("⚠️", "⚠\u200D️")).kind, "notice");
    assert.equal(matchHermesNotice("⚠️ Something went wrong and I couldn\u02BCt finish this reply. Use /retry to try again, or /new to start a fresh conversation. Technical details are in the gateway log (`hermes logs`).").kind, "notice");
    assert.equal(matchHermesNotice(firstText("gateway.errors.generic_failed").replace("couldn't", "couldn\u2018t")).kind, "notice");
  });

  test("text before a real tail notice is always kept, even a few words", () => {
    assert.equal((matchHermesNotice(`Let me che\n\n${REPORTED}`) as { keep: string }).keep, "Let me che");
    assert.equal((matchHermesNotice(`Landing at 5.\n\n${REPORTED}`) as { keep: string }).keep, "Landing at 5.");
    const footer = "⚠️ File-mutation verifier: 1 file edit(s) FAILED this turn despite any wording above that may suggest otherwise. Run `git status` or `read_file` to confirm what actually landed.\n  • `/x/notes.md` — [patch] failed";
    assert.equal((matchHermesNotice(`Done\n\n${footer}`) as { keep: string }).keep, "Done");
    // answer text that merely looks like a footer line, ahead of the real footer, stays with the answer
    assert.equal((matchHermesNotice(`Plan:\n  • \`a\` — [b] c\n\n${footer}`) as { keep: string }).keep, "Plan:\n  • `a` — [b] c");
  });

  test("a matcher that throws: plain text goes through (open), a notice-looking line is held (closed)", () => {
    const boom = () => { throw new Error("matcher fault"); };
    assert.deepEqual(classifyHermesNotice("Landing at 5.", boom), { kind: "none" });
    assert.equal(classifyHermesNotice("⚠️ something Hermes wrote that this build does not know", boom).kind, "notice");
    assert.equal(classifyHermesNotice("No reply: x", boom).kind, "notice");
    assert.equal(classifyHermesNotice("answer\n⏱ rate limited", boom).kind, "notice");
  });

  test("the fallback reads a long run of whitespace in milliseconds, not seconds (#878)", () => {
    // The matcher never throws, so this is the path only a fault would open. It was /(?:^|\n)\s*(?:...)/u, quadratic on newlines:
    // 5.7 s on 60 000. The bound is generous; a linear pass over 100 000 characters is a few milliseconds.
    const boom = () => { throw new Error("matcher fault"); };
    const repeat = (unit: string, characters: number) => unit.repeat(Math.ceil(characters / unit.length)).slice(0, characters);
    for (const [name, text, kind] of [
      ["newlines", repeat("\n", 100_000), "none"],
      ["spaces and newlines", repeat(" \n", 100_000), "none"],
      ["tabs and newlines", repeat("\t\n", 100_000), "none"],
      ["newlines, then a notice line", repeat("\n", 100_000) + "\u26a0\ufe0f x", "notice"],
      ["spaces, then a notice line", repeat(" ", 100_000) + "No reply: x", "notice"],
      ["newlines, then plain text", repeat("\n", 100_000) + "Landing at 5.", "none"],
    ] as const) {
      const started = performance.now();
      const verdict = classifyHermesNotice(text, boom);
      const elapsed = performance.now() - started;
      assert.equal(verdict.kind, kind, name);
      assert.ok(elapsed < 100, `${name}: ${elapsed.toFixed(0)} ms`);
    }
  });

  test("the fallback agrees with the pattern it replaced on 40 000 random strings", () => {
    const OLD = /(?:^|\n)\s*(?:[\u26a0\u23f1\u23f3]|No reply:)/u;
    const boom = () => { throw new Error("matcher fault"); };
    const pieces = ["\n", "\n", " ", " ", "\t", "\r", "\u00a0", "\u2028", "\u3000", "\u200b", "a", "x", ".", "\u26a0", "\u26a0\ufe0f", "\u23f1", "\u23f3", "\u23f2", "No reply:", "No reply", "no reply:", "\ud83d\ude42", ":"];
    let seed = 878;
    const next = (bound: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return (seed >>> 8) % bound;
    };
    let notices = 0;
    for (let i = 0; i < 40_000; i += 1) {
      let text = "";
      for (let count = 1 + next(14); count > 0; count -= 1) text += pieces[next(pieces.length)]!;
      const expected = OLD.test(text);
      if (expected) notices += 1;
      assert.equal(classifyHermesNotice(text, boom).kind === "notice", expected, JSON.stringify(text));
    }
    assert.ok(notices > 4_000 && notices < 36_000, `the sample must contain both answers (${notices} notices)`);
  });

  test("the relay's own lines name no tool, provider, model or command, and the Hebrew carries no gendered verb", () => {
    for (const words of [HERMES_NOTICE_REPLACEMENT, HERMES_NOTICE_NOT_TAKEN]) {
      for (const language of ["he", "en"] as const) {
        const text = words[language];
        assert.ok(text.length <= 80, text);
        assert.ok(!/[`_\d[\]/]/.test(text), text);
        assert.ok(!/model|provider|retry|continue|hermes|tool|\/|מודל|ספק/i.test(text), text);
        assert.ok(!/בודק(?!ים)|בודקת|מחפש|מחפשת|עובד|עובדת|מצטער|מצטערת/u.test(text), text);
      }
    }
    assert.notEqual(HERMES_NOTICE_NOT_TAKEN.en, HERMES_NOTICE_REPLACEMENT.en);
    assert.match(HERMES_NOTICE_NOT_TAKEN.en, /send it again/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("the matcher costs a few milliseconds whatever it is handed (boundary review: a 30 000-character line stalled the relay 7 s)", () => {
  /** Near-misses of every entry with two or more placeholders: its pieces, over and over, never closing the line. */
  const adversarial = (chars: number): string[] => {
    const lines: string[] = [];
    for (const entry of Object.values(HERMES_NOTICES)) {
      for (const texts of Object.values(entry.text)) {
        for (const template of texts) {
          const pieces = template.split(/\{[A-Za-z_]+(?::[^}]*)?\}/);
          if (pieces.length < 3) continue;
          const body = pieces.slice(1, -1).join(" x ");
          lines.push(`${pieces[0]}${(` ${body} `).repeat(Math.ceil(chars / (body.length + 2)))}`.slice(0, chars));
        }
      }
    }
    return lines;
  };

  test("100 000-character near-miss lines of every multi-placeholder entry, 1 500-character ones, and a 100 000-character message of many lines", () => {
    const hugeLines = adversarial(100_000).slice(0, 8);
    const longLines = adversarial(1_500);
    const manyLines = Array.from({ length: 2_500 }, (_v, i) => `⚠️ Something went wrong and I couldn't finish this reply. variant ${i}`).join("\n");
    assert.ok(hugeLines.length >= 3 && longLines.length >= 20 && manyLines.length >= 100_000 - 2_000);
    const started = performance.now();
    for (const line of hugeLines) matchHermesNotice(line);
    for (const line of longLines) matchHermesNotice(`Landing at 5.\n${line}`);
    matchHermesNotice(manyLines);
    matchHermesNotice(`${"x".repeat(100_000)}\n${REPORTED}`);
    matchHermesNotice(Array.from({ length: 5_000 }, () => REPORTED).join("\n"));
    const elapsed = performance.now() - started;
    console.log(`TIMING near-miss lines: ${hugeLines.length} x 100000 chars + ${longLines.length} x 1500 chars + a 100000-char message of ${2_500} lines: ${elapsed.toFixed(1)} ms`);
    assert.ok(elapsed < 250, `took ${elapsed.toFixed(0)} ms`);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("a group chat: the notice is not delivered, and the turn is settled as a suppressed send settles it", () => {
  test("TELEGRAM group, the reported notice: nothing reaches Telegram, the 'checking' notice and the working indicator are cleaned up, success goes back", async () => {
    await withRig(async (rig) => {
      rig.arm(TG_GROUP, "5151");
      await until(() => rig.telegram.actions.length >= 1 && rig.scheduler.delays().includes(WORKING_RENEW_MS.telegram!), "the indicator is up");
      assert.equal(rig.scheduler.noticeLive, 2, "the turn's notice is armed");
      const result = await rig.reply(TG_GROUP, REPORTED, "5151");
      assert.deepEqual(result, { success: true });
      assert.deepEqual(rig.telegram.sent, [], "nothing went to the group");
      assert.equal(rig.scheduler.live, 0, "notice timers, cap and the indicator's tick are all gone");
      assert.equal(rig.connector.pendingInterims, 0);
      await wait(20);
      const seen = rig.telegram.actions.length;
      assert.deepEqual(await rig.act({ op: "typing", chat_id: TG_GROUP }), { success: true });
      assert.equal(rig.telegram.actions.length, seen + 1, "Hermes' own typing ping is forwarded again: the relay's indicator no longer holds the chat");
      assert.deepEqual(rig.calls.events, [{ delivery: "suppressed", length: REPORTED.length }], "recorded as a suppressed reply, per trip");
      assert.deepEqual(rig.calls.expects, [], "opens no reply window");
      assert.deepEqual(rig.calls.renewed, [], "renews no conversation window");
      const [line] = noticeLines(rig);
      console.log(`EVIDENCE telegram group: frame-in send(${JSON.stringify(REPORTED.slice(0, 40))}...) -> result ${JSON.stringify(result)}; telegram.sent=${JSON.stringify(rig.telegram.sent)}; log=${JSON.stringify(line)}`);
    });
  });

  test("WHATSAPP group, the reported notice: nothing reaches the bridge, typing is paused, the turn is cleaned up", async () => {
    await withRig(async (rig) => {
      rig.arm(WA_GROUP, "WAIN1");
      await until(() => rig.whatsapp.calls.some((c) => c.op === "typing"), "the indicator is up");
      assert.equal(rig.scheduler.noticeLive, 2);
      const result = await rig.reply(WA_GROUP, REPORTED, "WAIN1");
      assert.deepEqual(result, { success: true });
      assert.deepEqual(rig.whatsapp.calls.filter((c) => c.op === "send" || c.op === "edit"), [], "nothing sent to the group");
      assert.equal(rig.whatsapp.calls.at(-1)?.op, "typing");
      assert.equal(rig.whatsapp.calls.at(-1)?.state, "paused", "WhatsApp's typing is switched off, as for the silence sentinel");
      assert.equal(rig.scheduler.live, 0);
      assert.equal(rig.connector.pendingInterims, 0);
      assert.deepEqual(rig.calls.events.map((e) => e.delivery), ["suppressed"]);
      assert.equal(rig.telegram.sent.length, 0);
      console.log(`EVIDENCE whatsapp group: frame-in send(notice) -> result ${JSON.stringify(result)}; bridge calls=${JSON.stringify(rig.whatsapp.calls.map((c) => c.op + (c.state ? `:${c.state}` : "")))}`);
    });
  });

  test("a notice in another locale and the older English fallback are held back in a group too", async () => {
    await withRig(async (rig) => {
      const de = HERMES_NOTICES["explainer.exit.budget_exhausted"]!.text.de![0]!;
      const zh = HERMES_NOTICES["explainer.exit.budget_exhausted"]!.text.zh![0]!;
      for (const text of [de, zh, "No reply: the turn stopped while a tool result was still pending. Send `continue` to let the model summarize.", FAILED_TURN]) {
        assert.deepEqual(await rig.reply(TG_GROUP, text, "5151"), { success: true });
      }
      assert.deepEqual(rig.telegram.sent, []);
    });
  });

  test("every starting line of the data file, sent by the gateway into a Telegram group: nothing is delivered, and none is taken for a gateway notice (its turn is settled)", async () => {
    await withRig(async (rig) => {
      let sends = 0;
      for (const [key, entry] of Object.entries(HERMES_NOTICES)) {
        if (entry.tail) continue;
        const [first] = Object.values(entry.text).flat();
        const text = (first ?? "").replace(/\{[A-Za-z_]+(?::[^}]*)?\}/g, "3");
        rig.arm(TG_GROUP, `7${sends}`);
        assert.equal(rig.scheduler.noticeLive, 2, key);
        assert.deepEqual(await rig.reply(TG_GROUP, text, `7${sends}`), { success: true }, key);
        assert.equal(rig.scheduler.noticeLive, 0, key);
        sends += 1;
      }
      assert.deepEqual(rig.telegram.sent, [], "not one notice reached the group");
      assert.ok(sends > 50);
    });
  });

  test("a real answer with the explainer appended: the answer is delivered, the footer is not (stacked with the failed-turn line too)", async () => {
    await withRig(async (rig) => {
      rig.arm(TG_GROUP, "5151");
      const result = await rig.reply(TG_GROUP, `The hotel is on Rue de la Paix.\n\n${REPORTED}\n\n${FAILED_TURN}`, "5151");
      assert.equal(result.success, true);
      assert.deepEqual(rig.telegram.sent.map((s) => s.text), ["The hotel is on Rue de la Paix."]);
      assert.equal(rig.scheduler.live, 0, "an answer settles the turn");
      assert.deepEqual(rig.calls.events.map((e) => e.delivery), ["delivered"]);
      const [line] = noticeLines(rig);
      assert.equal(line!.action, "stripped");
      console.log(`EVIDENCE footer stripped: telegram.sent=${JSON.stringify(rig.telegram.sent.map((s) => s.text))}; log=${JSON.stringify(line)}`);
    });
  });

  test("the file-mutation footer, as Hermes escapes it for MarkdownV2, is stripped from a real answer", async () => {
    await withRig(async (rig) => {
      const footer = "⚠️ File\\-mutation verifier: 1 file edit\\(s\\) FAILED this turn despite any wording above that may suggest otherwise\\. Run `git status` or `read_file` to confirm what actually landed\\.\n  • `/x/notes.md` — \\[patch\\] failed";
      await rig.reply(WA_GROUP, `Done, I updated the plan.\n\n${footer}`);
      assert.deepEqual(rig.whatsapp.calls.filter((c) => c.op === "send").map((c) => c.text), ["Done, I updated the plan."]);
    });
  });

  test("a normal answer that merely mentions 'no reply' is delivered untouched", async () => {
    await withRig(async (rig) => {
      const text = "The hotel gave no reply to our email, so I called: the desk says check-in is at 3.";
      assert.equal((await rig.reply(TG_GROUP, text, "5151")).success, true);
      assert.deepEqual(rig.telegram.sent.map((s) => s.text), [text]);
      assert.deepEqual(noticeLines(rig), []);
      assert.deepEqual(rig.calls.events.map((e) => e.delivery), ["delivered"]);
    });
  });

  test("a message Hermes REFUSED while another turn runs (A1 running, B2 refused, A1 answered): nothing is said in the group, B2's own interim and cap go, A1's stay until A1 is answered", async () => {
    await withRig(async (rig) => {
      rig.arm(TG_GROUP, "5151");
      rig.arm(TG_GROUP, "5152");
      await until(() => rig.scheduler.delays().includes(WORKING_RENEW_MS.telegram!), "indicator up");
      assert.equal(rig.connector.pendingInterims, 2);
      assert.equal(rig.scheduler.noticeLive, 4);
      const capsBefore = rig.scheduler.delays().filter((ms) => ms === WORKING_CAP_MS).length;
      assert.equal(capsBefore, 2);
      assert.deepEqual(await rig.reply(TG_GROUP, BUSY_NOTICE, "5152"), { success: true });
      assert.deepEqual(rig.telegram.sent, [], "nothing in the group");
      assert.equal(rig.connector.pendingInterims, 1, "only the running turn is still held");
      assert.equal(rig.scheduler.noticeLive, 2, "A1's notice timers are untouched");
      assert.equal(rig.scheduler.delays().filter((ms) => ms === WORKING_CAP_MS).length, 1, "B2's cap timer is gone: no stray 300 s timer");
      assert.equal(rig.scheduler.delays().includes(WORKING_RENEW_MS.telegram!), true, "and A1's indicator still ticks");
      assert.equal(noticeLines(rig)[0]!.action, "dropped");
      await rig.reply(TG_GROUP, "Landing at 5.", "5151");
      assert.equal(rig.connector.pendingInterims, 0);
      assert.equal(rig.scheduler.live, 0, "no timer is left behind");
      assert.equal(rig.scheduler.fire(INTERIM_DELAY_MS), false, "the 12 s timer for B2 never fires");
      assert.deepEqual(rig.telegram.sent.map((s) => s.text), ["Landing at 5."], "no 'checking' for a message that will never be answered");
    });
  });

  test("the provider the companion itself runs on (the 4-word codex label): exhausted, auth and content-policy notices are suppressed in Telegram AND WhatsApp groups, profile name and all", async () => {
    const codex = "ChatGPT or Codex Subscription";
    const lines = [
      `${codex} rate-limited every one of 3 attempts — it looks temporarily unavailable. Wait a minute and send /retry, or switch models with /model. To avoid this in future, add a backup provider with \`hermes fallback add\`.\n\nProvider said: 429`,
      `${codex} rejected your sign-in, so the model can't be reached. Sign in again: \`hermes -p companion-colmar auth add openai-codex --type oauth\`.`,
      `${codex}'s safety filter refused this request, so the model didn't answer. Try rewording your message or removing sensitive attachments, or switch to another model with /model.\n\nProvider said: blocked`,
      "⚠️ Something went wrong and I couldn't finish this reply. Your sign-in to the AI model service has expired or the API key is wrong. Use /login here, or run `hermes -p companion-colmar auth add openai-codex --type oauth` on the host.\nUse /retry to try again, or /new to start a fresh conversation. Technical details are in the gateway log (`hermes logs`).",
    ];
    await withRig(async (rig) => {
      for (const text of lines) {
        assert.deepEqual(await rig.reply(TG_GROUP, text, "5151"), { success: true });
        assert.deepEqual(await rig.reply(WA_GROUP, text), { success: true });
      }
      assert.deepEqual(rig.telegram.sent, []);
      assert.deepEqual(rig.whatsapp.calls.filter((c) => c.op === "send"), []);
      assert.equal(noticeLines(rig).length, 8, "every one counted");
      assert.ok(!rig.lines.join("\n").includes("companion-colmar"), "the profile name is never logged");
      console.log(`EVIDENCE codex label: 4 notices x 2 groups -> telegram.sent=${JSON.stringify(rig.telegram.sent)}, bridge sends=${rig.whatsapp.calls.filter((c) => c.op === "send").length}, notice log lines=${noticeLines(rig).length}`);
    });
  });

  test("a refused message whose notice names no turn (a forum-topic group): when two turns of the chat are armed, the NEWEST (the refused one) is ended and the running one is not", async () => {
    await withRig(async (rig) => {
      rig.arm(TG_GROUP, "5151");
      rig.arm(TG_GROUP, "5152");
      await until(() => rig.scheduler.delays().includes(WORKING_RENEW_MS.telegram!), "indicator up");
      assert.deepEqual(await rig.reply(TG_GROUP, BUSY_NOTICE), { success: true });
      assert.equal(rig.connector.pendingInterims, 1);
      assert.equal(rig.scheduler.delays().includes(WORKING_RENEW_MS.telegram!), true, "the running turn's indicator goes on");
      // with ONE turn armed the notice cannot say which it is about: nothing is ended
      await rig.reply(TG_GROUP, "Landing at 5.", "5151");
      rig.arm(TG_GROUP, "5153");
      assert.deepEqual(await rig.reply(TG_GROUP, BUSY_NOTICE), { success: true });
      assert.equal(rig.connector.pendingInterims, 1);
    });
  });

  test("the same refusal in a WhatsApp group: silent, and the running turn's typing is not switched off", async () => {
    await withRig(async (rig) => {
      rig.arm(WA_GROUP, "WAIN1");
      rig.arm(WA_GROUP, "WAIN2");
      await until(() => rig.whatsapp.calls.some((c) => c.op === "typing"), "indicator up");
      assert.deepEqual(await rig.reply(WA_GROUP, BUSY_NOTICE, "WAIN2"), { success: true });
      assert.deepEqual(rig.whatsapp.calls.filter((c) => c.op === "send"), []);
      assert.equal(rig.whatsapp.calls.some((c) => c.state === "paused"), false);
      assert.equal(rig.connector.pendingInterims, 1);
    });
  });

  test("the count: one structured line per notice - action, platform, chat kind, catalogue key, trip - and no text, no chat id; a per-trip-per-day counter", async () => {
    await withRig(async (rig) => {
      await rig.reply(TG_GROUP, REPORTED, "5151");
      await rig.reply(WA_GROUP, FAILED_TURN);
      const lines = noticeLines(rig);
      assert.equal(lines.length, 2);
      assert.deepEqual(
        lines.map((l) => [l.action, l.platform, l.chat_kind, l.key, l.trip_id]),
        [["suppressed", "telegram", "group", "explainer.exit.rebuilt_restart_limit_exceeded", "trip-1"], ["suppressed", "whatsapp", "group", "hermes.turn_failure_copy.failed_turn_notice", "trip-1"]],
      );
      const everything = rig.lines.filter((l) => l.includes("relay.hermes_failure_notice")).join("\n");
      assert.ok(!/continue|provider|retry|not processed|1001234567|wa_a/i.test(everything), everything);
      assert.equal([...rig.connector.hermesNoticeCounts.values()].reduce((a, b) => a + b, 0), 2);
      const [key] = [...rig.connector.hermesNoticeCounts.keys()];
      assert.match(key!, /^trip-1\|\d{4}-\d{2}-\d{2}$/);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("a private chat and the web room: the relay's own short line, in the trip's language", () => {
  test("TELEGRAM private chat: the notice is replaced by the relay's line (English), the turn is settled, no reply window is opened", async () => {
    await withRig(async (rig) => {
      rig.arm(TG_DM, "4141");
      const result = await rig.reply(TG_DM, REPORTED, "4141");
      assert.equal(result.success, true);
      assert.deepEqual(rig.telegram.sent.map((s) => s.text), [HERMES_NOTICE_REPLACEMENT.en]);
      assert.equal(rig.scheduler.live, 0);
      assert.deepEqual(rig.calls.expects, [false], "the line never opens the reply-capture window, whatever the notice ended with");
      assert.equal(noticeLines(rig)[0]!.action, "replaced");
      console.log(`EVIDENCE telegram dm: gateway sent the notice; telegram.sent=${JSON.stringify(rig.telegram.sent.map((s) => s.text))}`);
    });
  });

  test("a Hebrew trip's private chat gets the Hebrew line", async () => {
    await withRig(async (rig) => {
      await rig.reply(TG_DM, FAILED_TURN, "4141");
      assert.deepEqual(rig.telegram.sent.map((s) => s.text), [HERMES_NOTICE_REPLACEMENT.he]);
    }, { language: "he" });
  });

  test("WHATSAPP private chat: the relay's line goes to the bridge", async () => {
    await withRig(async (rig) => {
      await rig.reply(WA_DM, REPORTED);
      assert.deepEqual(rig.whatsapp.calls.filter((c) => c.op === "send").map((c) => c.text), [HERMES_NOTICE_REPLACEMENT.en]);
    });
  });

  test("the WEB room: the relay's line is shown and the room's turn is closed as an answer, so the member is not left waiting", async () => {
    await withRig(async (rig) => {
      await rig.reply(WEB_ROOM, REPORTED);
      assert.deepEqual(rig.web.sent, [HERMES_NOTICE_REPLACEMENT.en]);
      assert.deepEqual(rig.web.repliedKinds, ["sent"]);
      assert.equal(noticeLines(rig)[0]!.chat_kind, "group");
      assert.equal(noticeLines(rig)[0]!.platform, "web");
    });
  });

  test("a real answer with a footer in a private chat keeps the answer, with no replacement line", async () => {
    await withRig(async (rig) => {
      await rig.reply(TG_DM, `Check-in is at 3.\n\n${REPORTED}`, "4141");
      assert.deepEqual(rig.telegram.sent.map((s) => s.text), ["Check-in is at 3."]);
    });
  });

  test("a message Hermes REFUSED, in a private chat: the relay says so in its own words (so the person sends it again), in the trip's language, and the running turn is left alone", async () => {
    await withRig(async (rig) => {
      rig.arm(TG_DM, "4141");
      rig.arm(TG_DM, "4142");
      await until(() => rig.scheduler.delays().includes(WORKING_RENEW_MS.telegram!), "indicator up");
      assert.equal((await rig.reply(TG_DM, BUSY_NOTICE, "4142")).success, true);
      assert.deepEqual(rig.telegram.sent.map((s) => s.text), [HERMES_NOTICE_NOT_TAKEN.en]);
      assert.equal(rig.connector.pendingInterims, 1, "the refused message's interim is gone, the running turn's is not");
      assert.equal(rig.scheduler.delays().includes(WORKING_RENEW_MS.telegram!), true);
      assert.deepEqual(rig.calls.expects, [false]);
      await rig.reply(TG_DM, "Landing at 5.", "4141");
      assert.equal(rig.scheduler.live, 0);
      assert.equal(rig.scheduler.fire(INTERIM_DELAY_MS), false);
      assert.deepEqual(rig.telegram.sent.map((s) => s.text), [HERMES_NOTICE_NOT_TAKEN.en, "Landing at 5."]);
    });
    await withRig(async (rig) => {
      await rig.reply(TG_DM, BUSY_NOTICE, "4142");
      assert.deepEqual(rig.telegram.sent.map((s) => s.text), [HERMES_NOTICE_NOT_TAKEN.he]);
    }, { language: "he" });
  });

  test("a message Hermes REFUSED, in the web room: the line is shown, and the room's slot stays with the turn that is running", async () => {
    await withRig(async (rig) => {
      await rig.reply(WEB_ROOM, BUSY_NOTICE, "w2");
      assert.deepEqual(rig.web.sent, [HERMES_NOTICE_NOT_TAKEN.en]);
      assert.deepEqual(rig.web.repliedKinds, [], "the running turn's slot is not freed");
    });
  });

  test("the other 'not taken' notices (the gateway draining) are treated the same: silent in a group, a resend line in a private chat", async () => {
    const drain = HERMES_NOTICES["gateway.busy.draining_maintenance"]!.text.en![0]!;
    await withRig(async (rig) => {
      assert.deepEqual(await rig.reply(TG_GROUP, drain, "5152"), { success: true });
      assert.deepEqual(rig.telegram.sent, []);
      await rig.reply(TG_DM, drain, "4142");
      assert.deepEqual(rig.telegram.sent.map((s) => s.text), [HERMES_NOTICE_NOT_TAKEN.en]);
    });
  });

  test("a failed send does not swallow the gateway's retry, and two different turns with no reply_to each get their line", async () => {
    await withRig(async (rig) => {
      rig.telegram.failNext = 1;
      await rig.reply(TG_DM, REPORTED, "4141").catch(() => undefined);
      assert.deepEqual(rig.telegram.sent, [], "Telegram refused the first line");
      await rig.reply(TG_DM, REPORTED, "4141");
      assert.deepEqual(rig.telegram.sent.map((s) => s.text), [HERMES_NOTICE_REPLACEMENT.en], "the retry is delivered");
      await rig.reply(TG_DM, REPORTED);
      await rig.reply(TG_DM, FAILED_TURN);
      assert.equal(rig.telegram.sent.length, 3, "with no reply_to nothing says which turn it is, so each send is its own turn's line");
    });
  });

  test("a failed turn that arrives as two notice-only sends (the explainer, then the failed-turn line) gets ONE line in a private chat", async () => {
    await withRig(async (rig) => {
      rig.arm(TG_DM, "4141");
      await rig.reply(TG_DM, REPORTED, "4141");
      await rig.reply(TG_DM, FAILED_TURN, "4141");
      assert.deepEqual(rig.telegram.sent.map((s) => s.text), [HERMES_NOTICE_REPLACEMENT.en]);
      assert.deepEqual(noticeLines(rig).map((l) => l.action), ["replaced", "deduped"]);
      await rig.reply(TG_DM, REPORTED, "4143");
      assert.equal(rig.telegram.sent.length, 2, "another turn gets its own line");
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("an edit (a streamed reply finishes through edits)", () => {
  test("a notice-only edit in a group leaves the message as it stands; an edit that ends in a footer is cut back to the answer", async () => {
    await withRig(async (rig) => {
      assert.deepEqual(await rig.act({ op: "edit", chat_id: TG_GROUP, message_id: "555", content: REPORTED }), { success: true });
      assert.deepEqual(rig.telegram.edits, []);
      assert.deepEqual(await rig.act({ op: "edit", chat_id: TG_GROUP, message_id: "555", content: `Landing at 5.\n\n${REPORTED}` }), { success: true });
      assert.deepEqual(rig.telegram.edits.map((e) => e.text), ["Landing at 5."]);
      assert.deepEqual(noticeLines(rig).map((l) => [l.op, l.action]), [["edit", "suppressed"], ["edit", "stripped"]]);
    });
  });

  test("an ordinary edit is untouched", async () => {
    await withRig(async (rig) => {
      await rig.act({ op: "edit", chat_id: TG_GROUP, message_id: "555", content: "Landing at 5, gate B12." });
      assert.deepEqual(rig.telegram.edits.map((e) => e.text), ["Landing at 5, gate B12."]);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("a matcher fault", () => {
  const boom = (): NoticeVerdict => { throw new Error("matcher fault"); };

  test("plain text is delivered as before; text that opens with a warning is held back, not delivered", async () => {
    await withRig(async (rig) => {
      assert.equal((await rig.reply(TG_GROUP, "Landing at 5.", "5151")).success, true);
      assert.deepEqual(rig.telegram.sent.map((s) => s.text), ["Landing at 5."]);
      assert.deepEqual(await rig.reply(TG_GROUP, "⚠️ a notice this build does not know", "5151"), { success: true });
      assert.deepEqual(rig.telegram.sent.map((s) => s.text), ["Landing at 5."]);
    }, { matcher: boom });
  });
});

describe("the constants this relies on", () => {
  test("the interim and indicator constants are the ones the tests move", () => {
    assert.equal(INTERIM_DELAY_MS, 12_000);
    assert.equal(INTERIM_RETIRE_MS, 120_000);
    assert.equal(WORKING_CAP_MS, 5 * 60_000);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("a send frame with a long run of blanks does not hold the relay's loop (#878)", () => {
  // Through the real connector, on every platform. Before #878 each of these held the loop for 8 to 50 seconds
  // (looksLikeAQuestion on "x?" and spaces; the heading and table patterns of the web and WhatsApp converters).
  const spaces = (n: number) => " ".repeat(n);
  const frames: Array<[string, string]> = [
    ["a question mark, 100 000 spaces, a letter", `x?${spaces(100_000)}y`],
    ["a heading with 3 000 spaces inside it", `# a${spaces(3_000)}x`],
    ["a table row with two runs of 3 000 spaces", `|${spaces(3_000)}-${spaces(3_000)}x`],
    ["60 000 characters of spaces and a letter", `${spaces(60_000)}x`],
    ["60 000 newlines then a notice-looking line", `${"\n".repeat(60_000)}⚠️ x`],
  ];
  for (const [name, content] of frames) {
    test(name, async () => {
      await withRig(async (rig) => {
        for (const chat of [TG_DM, WA_DM, WEB_ROOM]) {
          const started = performance.now();
          await rig.reply(chat, content);
          const elapsed = performance.now() - started;
          console.log(`EVIDENCE send frame (${name}) to ${chat.slice(0, 6)}: round trip ${elapsed.toFixed(0)} ms`);
          assert.ok(elapsed < 1500, `${chat.slice(0, 6)}: ${elapsed.toFixed(0)} ms`);
        }
      });
    });
  }
});
