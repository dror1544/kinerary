/**
 * "One moment, checking..." (relay/interim.ts, wired in connector.ts): the relay's own short word to a member whose companion turn
 * is slow. Telegram and the notice's rules; the WhatsApp half is in relay-whatsapp.test.ts and the web room's in web-chat-relay.test.ts.
 *
 * Time is moved by a scheduler the connector is handed (`options.interim.scheduler`), never by mocking the global `setTimeout`: the
 * WebSocket harness waits on real timers. The 12 s is pinned separately, as the constant the production scheduler is given.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { WebSocket } from "ws";
import type { ReplyObserver } from "../src/analytics/emitter.js";
import { RelayConnector } from "../src/relay/connector.js";
import { INTERIM_DELAY_MS, INTERIM_RETIRE_MS, INTERIM_WORDS, InterimNotices, interimText, WORKING_CAP_MS, WORKING_FAILURES_MAX, WORKING_RENEW_MS, type InterimScheduler } from "../src/relay/interim.js";
import type { ScopeRoute } from "../src/relay/outbound-scope.js";
import { makeUpgradeToken, type WireMessageEvent } from "../src/relay/protocol.js";
import { SILENCE_SENTINEL } from "../src/relay/stay-silent.js";
import { SESSION_RESET_WIRE_TEXT } from "../src/relay/start-fresh.js";
import type { ChatInfo, SendResult, TelegramClient } from "../src/relay/telegram-api.js";

const SECRET = "interim-test-secret";
const PROFILE = "gw_1";

class ManualScheduler implements InterimScheduler {
  private next = 1;
  readonly timers = new Map<number, { fn: () => void; ms: number }>();
  set(fn: () => void, ms: number): unknown { const id = this.next++; this.timers.set(id, { fn, ms }); return id; }
  clear(handle: unknown): void { this.timers.delete(handle as number); }
  get live(): number { return this.timers.size; }
  /** The notice's own two timers (the 12 s delay and the 120 s ceiling): what these older tests counted before the working indicator added a cap and a ticker. */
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
  readonly sent: Array<{ id: string; chatId: string; text: string; replyTo?: string; parseMode?: string }> = [];
  readonly deleted: Array<{ chatId: string; messageId: string }> = [];
  private n = 700;
  /** Holds every sendMessage until released, to put a notice "in flight". */
  hold: Promise<void> | null = null;
  deleteFails = false;
  async sendMessage(p: { chatId: string; text: string; replyTo?: string; parseMode?: string }): Promise<SendResult> {
    if (this.hold) await this.hold;
    const id = String(this.n++);
    this.sent.push({ id, ...p });
    return { ok: true, messageId: id };
  }
  async deleteMessage(p: { chatId: string; messageId: string }): Promise<boolean> {
    if (this.deleteFails) throw new Error("delete refused");
    this.deleted.push(p);
    return true;
  }
  async editMessageText(): Promise<SendResult> { return { ok: true }; }
  /** Every typing action that reached Telegram, whichever call made it. */
  readonly actions: string[] = [];
  actionFails = false;
  /** Holds every action until released, to put a tick "in the air". */
  actionHold: Promise<void> | null = null;
  async sendChatAction(p: { chatId: string }): Promise<void> { this.actions.push(p.chatId); }
  async sendChatActionChecked(p: { chatId: string }): Promise<boolean> {
    if (this.actionHold) await this.actionHold;
    if (this.actionFails) return false;
    this.actions.push(p.chatId);
    return true;
  }
  async answerCallbackQuery(): Promise<void> {}
  async getChatInfo(): Promise<ChatInfo | null> { return { name: "Trip", type: "group" }; }
  async getUpdates(): Promise<unknown[]> { return []; }
  async deleteWebhookIfPresent(): Promise<void> {}
}

/** The same client with no delete route: an older fake, or a client that predates it. */
/** A client that predates the checked action: the keep-alive falls back to `sendChatAction`, and only a throw counts as a failure. */
class UncheckedTelegram extends FakeTelegram {
  override sendChatActionChecked = undefined as unknown as FakeTelegram["sendChatActionChecked"];
}

class NoDeleteTelegram extends FakeTelegram {
  override deleteMessage = undefined as unknown as FakeTelegram["deleteMessage"];
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, label: string, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for: ${label}`);
    await wait(5);
  }
}

const dm = (messageId: string | undefined, text = "when do we land?"): WireMessageEvent => ({
  text, message_type: "text", ...(messageId ? { message_id: messageId } : {}),
  source: { platform: "telegram", chat_id: "900", chat_type: "dm", chat_name: null, user_id: "777", user_name: "Maya", thread_id: null, chat_topic: null, profile: PROFILE },
});
const group = (messageId: string, chatId = "901"): WireMessageEvent => ({
  text: "@bot where is the hotel?", message_type: "text", message_id: messageId,
  source: { platform: "telegram", chat_id: chatId, chat_type: "group", chat_name: "Trip", user_id: "777", user_name: "Maya", thread_id: null, chat_topic: null, profile: PROFILE },
});

interface Rig {
  connector: RelayConnector;
  telegram: FakeTelegram;
  scheduler: ManualScheduler;
  lines: string[];
  push(event: WireMessageEvent, turn?: { explicit?: boolean }): boolean;
  /** The companion's `send`, as the gateway makes it; resolves with the connector's answer. */
  reply(chatId: string, content: string, replyTo?: string): Promise<Record<string, unknown>>;
  /** Any outbound action, as the gateway makes it (Hermes' own `typing` ping, for one). */
  act(action: Record<string, unknown>): Promise<Record<string, unknown>>;
  calls: { expects: boolean[]; renewed: string[]; events: string[] };
}

async function withRig(
  fn: (rig: Rig) => Promise<void>,
  options: {
    telegram?: FakeTelegram;
    language?: "he" | "en";
    route?: (chatId: string) => Promise<ScopeRoute>;
    guard?: (replyTo: string | undefined) => { kind: "deliver" } | { kind: "suppress"; reason: string };
  } = {},
): Promise<void> {
  const telegram = options.telegram ?? new FakeTelegram();
  const scheduler = new ManualScheduler();
  const lines: string[] = [];
  const calls = { expects: [] as boolean[], renewed: [] as string[], events: [] as string[] };
  const observer: ReplyObserver = { replySent: (_chat, delivery) => { calls.events.push(delivery); } };
  const connector = new RelayConnector({
    gatewaySecrets: [SECRET], telegram, port: 0, log: (l) => lines.push(l),
    resolveRoute: options.route ?? (async () => ({ kind: "companion", tripId: "trip-1", hermesProfile: PROFILE, assistantNames: [], platform: "telegram" }) as ScopeRoute),
    languageOf: async () => options.language ?? "en",
    interim: { scheduler },
    setExpectsReply: async (_c, e) => { calls.expects.push(e); },
    renewConversation: async (c) => { calls.renewed.push(c); },
    assistantEvents: observer,
    ...(options.guard ? { outboundGuard: (_chat, replyTo) => options.guard!(replyTo) } : {}),
  });
  await connector.listen();
  const ws = new WebSocket(`ws://127.0.0.1:${connector.address}/relay`, { headers: { authorization: `Bearer ${makeUpgradeToken(PROFILE, SECRET, 300)}` } });
  const frames: Record<string, unknown>[] = [];
  ws.on("message", (raw) => { for (const line of String(raw).split("\n")) if (line.trim()) frames.push(JSON.parse(line)); });
  await new Promise<void>((resolve, reject) => { ws.once("open", () => resolve()); ws.once("error", reject); });
  await until(() => connector.connectedGateways === 1, "gateway connected");
  let n = 0;
  const rig: Rig = {
    connector, telegram, scheduler, lines, calls,
    push: (event, turn) => connector.pushInbound(event, turn),
    async reply(chatId, content, replyTo) {
      return rig.act({ op: "send", chat_id: chatId, content, ...(replyTo ? { reply_to: replyTo } : {}) });
    },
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

/** Lets the notice's own async work (route lookup, language, send) finish after a timer is fired. */
const settled = (rig: Rig, count: number) => until(() => rig.telegram.sent.length >= count, `${count} notice(s) sent`);

describe("the constant", () => {
  test("12 seconds to the notice, and a ceiling past which a turn that got no send is retired", () => {
    assert.equal(INTERIM_DELAY_MS, 12_000);
    assert.equal(INTERIM_RETIRE_MS, 120_000);
  });
});

describe("the words", () => {
  test("a fixed list per language, short, with no tool name, identifier or number; the same turn always reads the same", () => {
    for (const language of ["he", "en"] as const) {
      assert.ok(INTERIM_WORDS[language].length >= 2);
      for (const text of INTERIM_WORDS[language]) {
        assert.ok(text.length <= 40, text);
        assert.ok(!/[_`\d[\]]/.test(text), `no identifier in: ${text}`);
        assert.ok(!/search|tool|fetch|query|mcp|trip_/i.test(text), text);
      }
      assert.equal(interimText(language, "4141"), interimText(language, "4141"));
    }
    // across turns every wording is reachable, so the list is used and not one line repeated
    for (const language of ["he", "en"] as const) {
      const seen = new Set<string>();
      for (let i = 0; i < 60; i += 1) seen.add(interimText(language, String(4000 + i)));
      assert.equal(seen.size, INTERIM_WORDS[language].length);
    }
  });
  test("Hebrew carries no first-person masculine or feminine verb: the relay cannot read the companion's assigned gender", () => {
    for (const text of INTERIM_WORDS.he) assert.ok(!/בודק(?!ים)|בודקת|מחפש|מחפשת|עובד|עובדת/u.test(text), text);
  });
});

describe("which turns arm a notice", () => {
  test("a private turn arms it: one notice after 12 s, a plain line with no reply target, in the trip's language", async () => {
    await withRig(async (rig) => {
      assert.equal(rig.push(dm("4141"), { explicit: false }), true);
      assert.deepEqual(rig.scheduler.delays().sort((a, b) => a - b).filter((ms) => ms !== WORKING_RENEW_MS.telegram), [INTERIM_DELAY_MS, INTERIM_RETIRE_MS, WORKING_CAP_MS], "the notice's two timers and the working indicator's cap (its ticker is a third, once the chat is read)");
      assert.equal(rig.telegram.sent.length, 0, "nothing before the delay");
      assert.equal(rig.scheduler.fire(INTERIM_DELAY_MS), true);
      await settled(rig, 1);
      const [notice] = rig.telegram.sent;
      assert.equal(notice!.chatId, "900");
      assert.equal(notice!.replyTo, undefined, "a private chat gets a plain line");
      assert.equal(notice!.parseMode, undefined, "plain text, never the companion's MarkdownV2 path");
      assert.ok(INTERIM_WORDS.en.includes(notice!.text), notice!.text);
      // at most ONE per turn: the same timer cannot go twice, and arming the same turn again changes nothing
      assert.equal(rig.scheduler.fire(INTERIM_DELAY_MS), false);
      rig.push(dm("4141"), { explicit: false });
      assert.equal(rig.scheduler.fire(INTERIM_DELAY_MS), false);
      await wait(20);
      assert.equal(rig.telegram.sent.length, 1);
    });
  });

  test("the trip's language picks the words (Hebrew)", async () => {
    await withRig(async (rig) => {
      rig.push(dm("4142"), { explicit: false });
      rig.scheduler.fire(INTERIM_DELAY_MS);
      await settled(rig, 1);
      assert.ok(INTERIM_WORDS.he.includes(rig.telegram.sent[0]!.text), rig.telegram.sent[0]!.text);
    }, { language: "he" });
  });

  test("a group turn that explicitly addressed the companion arms it, and the notice is a reply to the member's message", async () => {
    await withRig(async (rig) => {
      rig.push(group("5151"), { explicit: true });
      rig.scheduler.fire(INTERIM_DELAY_MS);
      await settled(rig, 1);
      assert.equal(rig.telegram.sent[0]!.chatId, "901");
      assert.equal(rig.telegram.sent[0]!.replyTo, "5151");
    });
  });

  test("NEVER: an overheard or window/judge group turn (explicit false), a push with no turn (the interview's), a turn with no id, a trip-moment turn, a /new", async () => {
    await withRig(async (rig) => {
      rig.push(group("5151"), { explicit: false });
      rig.push(group("5152"));
      rig.push(dm("4143"));
      rig.push(dm(undefined), { explicit: false });
      rig.push(group("kmoment-abc"), { explicit: true });
      rig.push(group("ksave-abc"), { explicit: true });
      rig.push(dm("4144", SESSION_RESET_WIRE_TEXT), { explicit: false });
      assert.equal(rig.scheduler.live, 0, "no timer was started for any of them");
      assert.equal(rig.connector.pushInbound(dm("4145"), { explicit: false }), true, "and a real one still is");
      assert.equal(rig.scheduler.noticeLive, 2);
    });
  });

  test("a turn no gateway took (the push returns false) arms nothing", async () => {
    await withRig(async (rig) => {
      const orphan = { ...dm("4146"), source: { ...dm("4146").source, profile: "no-such-gateway" } };
      assert.equal(rig.push(orphan, { explicit: false }), false);
      assert.equal(rig.scheduler.live, 0);
    });
  });

  test("the route is read when the time is up: a chat that is not a companion chat then, or one whose lookup fails, gets nothing and no throw", async () => {
    for (const route of [
      async () => ({ kind: "interview", sessionId: "s", tripId: "t" }) as ScopeRoute,
      async (): Promise<ScopeRoute> => { throw new Error("db down"); },
      async () => ({ kind: "unbound" }) as ScopeRoute,
    ]) {
      await withRig(async (rig) => {
        rig.push(dm("4147"), { explicit: false });
        // the harness's scope check would refuse an outbound here, so only the notice is under test
        rig.scheduler.fire(INTERIM_DELAY_MS);
        await wait(40);
        assert.equal(rig.telegram.sent.length, 0);
        assert.equal(rig.scheduler.fire(INTERIM_DELAY_MS), false);
        assert.ok(!rig.lines.some((l) => l.includes("relay.interim_notice") && l.includes('"shown"')), "nothing went out, so nothing is logged as shown");
      }, { route });
    }
  });
});

describe("what ends it: the first send for the turn, whatever became of that send", () => {
  const turnArmed = (rig: Rig) => { rig.push(dm("4141"), { explicit: false }); assert.equal(rig.scheduler.noticeLive, 2); };

  test("a delivered answer, before the delay: both timers go, nothing was ever sent, nothing deleted", async () => {
    await withRig(async (rig) => {
      turnArmed(rig);
      assert.equal((await rig.reply("900", "Landing at 5.", "4141")).success, true);
      assert.equal(rig.scheduler.live, 0, "no timer is left behind");
      assert.equal(rig.scheduler.fire(INTERIM_DELAY_MS), false);
      assert.equal(rig.telegram.sent.length, 1, "only the answer");
      assert.equal(rig.telegram.sent[0]!.text, "Landing at 5.");
      assert.deepEqual(rig.telegram.deleted, []);
    });
  });

  test("the silence sentinel", async () => {
    await withRig(async (rig) => {
      turnArmed(rig);
      await rig.reply("900", SILENCE_SENTINEL, "4141");
      assert.equal(rig.scheduler.live, 0);
      assert.deepEqual(rig.telegram.sent, []);
    });
  });

  test("a content leak the connector suppresses", async () => {
    await withRig(async (rig) => {
      turnArmed(rig);
      await rig.reply("900", "I'll call submit_answer_for_chat with that.", "4141");
      assert.equal(rig.scheduler.live, 0);
      assert.deepEqual(rig.telegram.sent, []);
    });
  });

  test("a Hermes gateway notice does NOT end it: the turn is still running (#807), and the real answer then does", async () => {
    await withRig(async (rig) => {
      turnArmed(rig);
      for (const notice of [
        "\u{1F4EC} No home channel is set for telegram. Type /sethome to make this chat your home channel, or ignore to skip.",
        "↪ Redirected current run. I'll adjust using your correction.",
        "⏳ Working — 3 min — web_search",
      ]) {
        await rig.reply("900", notice, "4141");
        assert.equal(rig.scheduler.noticeLive, 2, notice);
      }
      rig.scheduler.fire(INTERIM_DELAY_MS);
      await settled(rig, 1);
      await rig.reply("900", "Landing at 5.", "4141");
      assert.equal(rig.scheduler.live, 0);
    });
  });

  test("the moments guard holding the reply back", async () => {
    await withRig(async (rig) => {
      turnArmed(rig);
      await rig.reply("900", "Saved it.", "4141");
      assert.equal(rig.scheduler.live, 0);
      assert.deepEqual(rig.telegram.sent, []);
    }, { guard: () => ({ kind: "suppress", reason: "moment_draft_only" }) });
  });

  test("a /new reply the relay replaces with its own line", async () => {
    await withRig(async (rig) => {
      turnArmed(rig);
      // The marker is made by a forwarded `/new`; here it is enough that the send reaches the same top-of-handler settle.
      rig.connector.pendingResets.note("900", "777", "4141");
      await rig.reply("900", "✨ Session reset! Model: gpt-6.1 via openai-codex. Tip: …", "4141");
      assert.equal(rig.scheduler.live, 0);
    });
  });

  test("a send that names no turn, or one the relay does not hold, ends every turn of the chat (an interim left up is the worse mistake)", async () => {
    await withRig(async (rig) => {
      rig.push(group("5151"), { explicit: true });
      rig.push(group("5152"), { explicit: true });
      rig.push(group("5153", "902"), { explicit: true });
      assert.equal(rig.scheduler.noticeLive, 6);
      await rig.reply("901", "Here you go.");
      assert.equal(rig.scheduler.noticeLive, 2, "the other chat's turn is still waiting");
      await rig.reply("902", "Here you go.", "no-such-turn");
      assert.equal(rig.scheduler.live, 0);
    });
  });

  test("a send that names one turn leaves another turn of the same group waiting", async () => {
    await withRig(async (rig) => {
      rig.push(group("5151"), { explicit: true });
      rig.push(group("5152"), { explicit: true });
      await rig.reply("901", "For Maya.", "5151");
      assert.equal(rig.scheduler.noticeLive, 2, "5152 is still being waited on");
      rig.scheduler.fire(INTERIM_DELAY_MS);
      await settled(rig, 2);
      assert.equal(rig.telegram.sent.at(-1)!.replyTo, "5152");
    });
  });

  test("once it is up, the answer takes it back: ONE delete, of the notice's own id, and the answer is still delivered", async () => {
    await withRig(async (rig) => {
      turnArmed(rig);
      rig.scheduler.fire(INTERIM_DELAY_MS);
      await settled(rig, 1);
      const noticeId = rig.telegram.sent[0]!.id;
      assert.equal(rig.scheduler.noticeLive, 1, "only the ceiling is left");
      const result = await rig.reply("900", "Landing at 5.", "4141");
      assert.equal(result.success, true);
      await until(() => rig.telegram.deleted.length === 1, "the notice deleted");
      assert.deepEqual(rig.telegram.deleted, [{ chatId: "900", messageId: noticeId }]);
      assert.equal(rig.telegram.sent.length, 2);
      assert.equal(rig.telegram.sent[1]!.text, "Landing at 5.");
      assert.equal(rig.scheduler.live, 0);
      await rig.reply("900", "And one more thing.", "4141");
      await wait(20);
      assert.equal(rig.telegram.deleted.length, 1, "never a second delete");
    });
  });

  test("the answer overtakes the notice while it is being sent: it is deleted the moment it exists, never left up", async () => {
    await withRig(async (rig) => {
      turnArmed(rig);
      let release!: () => void;
      rig.telegram.hold = new Promise<void>((resolve) => { release = resolve; });
      rig.scheduler.fire(INTERIM_DELAY_MS);
      await wait(30);
      assert.equal(rig.telegram.sent.length, 0, "the notice is in flight");
      const answer = rig.reply("900", "Landing at 5.", "4141");
      await wait(30);
      release();
      assert.equal((await answer).success, true);
      await until(() => rig.telegram.deleted.length === 1, "the late notice deleted");
      assert.equal(rig.telegram.deleted[0]!.messageId, rig.telegram.sent.find((s) => s.text !== "Landing at 5.")!.id);
    });
  });

  test("a turn that never gets a send: the NOTICE is taken back at the ceiling, the turn itself (and its indicator) lives to the cap, and then nothing is left", async () => {
    await withRig(async (rig) => {
      turnArmed(rig);
      rig.scheduler.fire(INTERIM_DELAY_MS);
      await settled(rig, 1);
      assert.equal(rig.scheduler.fire(INTERIM_RETIRE_MS), true);
      await until(() => rig.telegram.deleted.length === 1, "retired notice deleted");
      assert.equal(rig.scheduler.noticeLive, 0);
      assert.equal(rig.connector.pendingInterims, 1, "the turn is still held: a late answer must still find it");
      assert.equal(rig.scheduler.fire(WORKING_CAP_MS), true);
      await until(() => rig.scheduler.live === 0, "everything is gone at the cap");
      assert.equal(rig.connector.pendingInterims, 0);
    });
  });

  test("a delete that fails, or a client with no delete route, costs nothing: the answer still goes and nothing throws", async () => {
    const failing = new FakeTelegram();
    failing.deleteFails = true;
    await withRig(async (rig) => {
      turnArmed(rig);
      rig.scheduler.fire(INTERIM_DELAY_MS);
      await settled(rig, 1);
      assert.equal((await rig.reply("900", "Landing at 5.", "4141")).success, true);
      await until(() => rig.lines.some((l) => l.includes("relay.interim_notice") && l.includes("failed")), "the failure is logged by a fixed word");
    }, { telegram: failing });
    await withRig(async (rig) => {
      turnArmed(rig);
      rig.scheduler.fire(INTERIM_DELAY_MS);
      await settled(rig, 1);
      assert.equal((await rig.reply("900", "Landing at 5.", "4141")).success, true);
      assert.equal(rig.scheduler.live, 0);
      const outcomes = rig.lines.filter((l) => l.includes("relay.interim_notice")).map((l) => JSON.parse(l).outcome);
      assert.deepEqual(outcomes, ["shown"], "it went out, so the log says shown even though there is nothing to take back");
    }, { telegram: new NoDeleteTelegram() });
  });

  test("shutdown: no timer is left, and a notice that is up is taken back", async () => {
    const rigs: { scheduler?: ManualScheduler; telegram?: FakeTelegram } = {};
    await withRig(async (rig) => {
      rig.push(dm("4141"), { explicit: false });
      rig.push(dm("4142"), { explicit: false });
      rig.scheduler.fire(INTERIM_DELAY_MS);
      await settled(rig, 1);
      rigs.scheduler = rig.scheduler;
      rigs.telegram = rig.telegram;
    });
    // withRig's finally closed the connector
    assert.equal(rigs.scheduler!.live, 0, "close() cleared every timer");
    assert.equal(rigs.telegram!.deleted.length, 1, "the notice that was up was taken back");
  });
});

describe("the notice is not an answer: none of the answer's bookkeeping runs for it", () => {
  test("no '?' window, no conversation renewal, no assistant event, no exchange record, and a reply TO the notice is not a recorded answer", async () => {
    await withRig(async (rig) => {
      rig.push(group("5151"), { explicit: true });
      rig.scheduler.fire(INTERIM_DELAY_MS);
      await settled(rig, 1);
      await wait(30);
      assert.deepEqual(rig.calls.expects, []);
      assert.deepEqual(rig.calls.renewed, []);
      assert.deepEqual(rig.calls.events, []);
      const noticeId = rig.telegram.sent[0]!.id;
      assert.equal(rig.connector.groupExchanges.replyBySent("901", "trip-1", noticeId), null, "a member quoting the notice is quoting nothing the relay recorded");
      assert.equal(rig.connector.groupExchanges.recent("901", "trip-1", "someone-else").length, 0);
      // the answer, by contrast, is bookkept as an answer
      await rig.reply("901", "It is the Hotel Lumiere.", "5151");
      assert.deepEqual(rig.calls.events, ["delivered"]);
      assert.equal(rig.calls.renewed.length, 1);
    });
  });
});

describe("InterimNotices on its own", () => {
  test("a transport that throws costs the notice and nothing else; a null (nothing to take back) is fine", async () => {
    const scheduler = new ManualScheduler();
    const log: string[] = [];
    const notices = new InterimNotices({
      scheduler, deliver: async () => { throw new Error("boom"); }, log: (e) => log.push(e),
    });
    notices.arm({ chatId: "c", messageId: "1", group: false });
    scheduler.fire(INTERIM_DELAY_MS);
    await wait(10);
    assert.deepEqual(log, ["failed"]);
    await notices.settle("c", "1");
    assert.equal(notices.pending, 0);
    const quiet = new InterimNotices({ scheduler, deliver: async () => null, log: (e) => log.push(e) });
    quiet.arm({ chatId: "c", messageId: "2", group: true });
    scheduler.fire(INTERIM_DELAY_MS);
    await wait(10);
    await quiet.settle("c");
    assert.deepEqual(log, ["failed", "skipped"], "a transport that sent nothing is 'skipped', not 'shown'");
    assert.equal(quiet.pending, 0);
    assert.equal(scheduler.live, 0);
  });

  test("shutdown is bounded by its wait even when a retract hangs, and arms nothing afterwards", async () => {
    const scheduler = new ManualScheduler();
    const notices = new InterimNotices({ scheduler, deliver: async () => ({ retract: () => new Promise<void>(() => {}) }) });
    notices.arm({ chatId: "c", messageId: "1", group: false });
    scheduler.fire(INTERIM_DELAY_MS);
    await wait(10);
    const done = notices.shutdown(5_000);
    await wait(10);
    assert.equal(scheduler.fire(5_000), true, "the bound is a timer of its own");
    await done;
    notices.arm({ chatId: "c", messageId: "2", group: false });
    assert.equal(notices.pending, 0, "a stopped registry arms nothing");
    assert.equal(scheduler.live, 0);
  });
});

// ── the working indicator: the relay keeps "typing..." up itself ────────────────────────────────────────────

describe("the working indicator (Telegram): typing is kept alive from the turn's start until its first send", () => {
  const TICK = WORKING_RENEW_MS.telegram!;
  /** The turn has been handed over and the first tick has gone out and the next is waiting. */
  const ticking = async (rig: Rig, count = 1) => {
    await until(() => rig.telegram.actions.length >= count && rig.scheduler.delays().includes(TICK), `${count} typing action(s) and the next tick scheduled`);
  };

  test("the constants: five minutes, one constant; renewed inside Telegram's five seconds and inside WhatsApp's twenty-five", () => {
    assert.equal(WORKING_CAP_MS, 5 * 60_000);
    assert.equal(WORKING_RENEW_MS.telegram, 3_000);
    assert.equal(WORKING_RENEW_MS.whatsapp, 8_000);
    assert.equal(WORKING_RENEW_MS.web, undefined, "the web room has no ticker: the browser draws its own from the rows' state");
    assert.equal(WORKING_FAILURES_MAX, 3);
  });

  test("it starts at once, renews every few seconds, one tick at a time, and a private turn is the same as an addressed group turn", async () => {
    await withRig(async (rig) => {
      rig.push(dm("4141"), { explicit: false });
      await ticking(rig, 1);
      assert.deepEqual(rig.telegram.actions, ["900"], "first tick straight after the turn is handed over, before any notice");
      assert.equal(rig.telegram.sent.length, 0);
      for (let n = 2; n <= 4; n += 1) {
        assert.equal(rig.scheduler.fire(TICK), true);
        await ticking(rig, n);
        assert.equal(rig.scheduler.delays().filter((ms) => ms === TICK).length, 1, "chained: never two ticks waiting");
      }
      assert.deepEqual(rig.telegram.actions, ["900", "900", "900", "900"]);
      rig.push(group("5151"), { explicit: true });
      await until(() => rig.telegram.actions.includes("901"), "the group's own ticker");
    });
  });

  test("it ends with the turn's first send, however the send ends: delivered, silence, a leak; and nothing is left behind", async () => {
    for (const content of ["Landing at 5.", SILENCE_SENTINEL, "I'll call submit_answer_for_chat with that."]) {
      await withRig(async (rig) => {
        rig.push(dm("4141"), { explicit: false });
        await ticking(rig);
        assert.equal((await rig.reply("900", content, "4141")).success, true);
        assert.equal(rig.scheduler.live, 0, content);
        assert.equal(rig.scheduler.fire(TICK), false);
        await wait(20);
        assert.equal(rig.telegram.actions.length, 1, "not one more after the send");
      });
    }
  });

  test("a Hermes gateway notice does not end it: the turn is still running", async () => {
    await withRig(async (rig) => {
      rig.push(dm("4141"), { explicit: false });
      await ticking(rig);
      await rig.reply("900", "Redirected current run", "4141");
      assert.equal(rig.scheduler.delays().includes(TICK), true, "still ticking");
      await rig.reply("900", "Landing at 5.", "4141");
      assert.equal(rig.scheduler.live, 0);
    });
  });

  test("one ticker per chat: two turns of one group share it (one timer, not two)", async () => {
    await withRig(async (rig) => {
      rig.push(group("5151"), { explicit: true });
      rig.push(group("5152"), { explicit: true });
      await ticking(rig);
      await wait(30);
      assert.equal(rig.scheduler.delays().filter((ms) => ms === TICK).length, 1);
      assert.deepEqual(rig.telegram.actions, ["901"], "one tick for the chat, not one per turn");
    });
  });

  test("ANY real send takes the chat's ticker down, even with another turn unanswered by name (an interrupted or folded-in message): and Hermes' pings carry on from there", async () => {
    await withRig(async (rig) => {
      rig.push(dm("4141"), { explicit: false });
      rig.push(dm("4142", "and what about the hotel?"), { explicit: false });
      await ticking(rig);
      await rig.reply("900", "Landing at 5, and the hotel is on Rue de la Paix.", "4142");
      assert.equal(rig.scheduler.delays().includes(TICK), false, "no ticker left for the message that was folded into the answer");
      assert.equal(rig.connector.pendingInterims, 1, "its notice and cap are still held: only the ticker went");
      assert.equal(rig.scheduler.noticeLive, 2);
      const seen = rig.telegram.actions.length;
      assert.deepEqual(await rig.act({ op: "typing", chat_id: "900" }), { success: true });
      assert.equal(rig.telegram.actions.length, seen + 1, "Hermes' own ping is forwarded again");
      assert.equal(rig.lines.filter((l) => l.includes('"phase":"stopped"')).length, 1);
      // the leftover is bounded by the cap, quietly
      assert.equal(rig.scheduler.fire(WORKING_CAP_MS), true);
      await until(() => rig.connector.pendingInterims === 0, "the folded-in turn's entry goes at the cap");
    });
  });

  test("the cap: everything stops quietly (no message, no delete beyond the notice), and a LATE answer is still delivered normally", async () => {
    await withRig(async (rig) => {
      rig.push(dm("4141"), { explicit: false });
      await ticking(rig);
      assert.equal(rig.scheduler.fire(WORKING_CAP_MS), true);
      await until(() => rig.scheduler.live === 0, "every timer gone at the cap");
      const before = rig.telegram.actions.length;
      assert.deepEqual(rig.telegram.sent, [], "quietly: nothing said at the cap");
      await rig.reply("900", "Sorry for the wait: landing at 5.", "4141");
      assert.equal(rig.telegram.sent.at(-1)!.text, "Sorry for the wait: landing at 5.");
      assert.deepEqual(rig.calls.events, ["delivered"], "the late answer is bookkept as the answer it is");
      assert.equal(rig.telegram.actions.length, before, "and starts no indicator of its own");
      assert.ok(rig.lines.some((l) => l.includes("relay.working_indicator") && l.includes('"reason":"cap"')));
    });
  });

  test("the notice's own ceiling does not stop it: the indicator goes on to the cap", async () => {
    await withRig(async (rig) => {
      rig.push(dm("4141"), { explicit: false });
      await ticking(rig);
      rig.scheduler.fire(INTERIM_RETIRE_MS);
      await wait(10);
      assert.equal(rig.scheduler.fire(TICK), true);
      await ticking(rig, 2);
    });
  });

  test("failures: a refused tick counts, three in a row stop it with ONE warning, and the turn is untouched (the answer still goes)", async () => {
    const telegram = new FakeTelegram();
    telegram.actionFails = true;
    await withRig(async (rig) => {
      rig.push(dm("4141"), { explicit: false });
      await until(() => rig.scheduler.delays().includes(TICK), "first failed tick, next scheduled");
      rig.scheduler.fire(TICK);
      await until(() => rig.scheduler.delays().includes(TICK), "second failed tick, next scheduled");
      rig.scheduler.fire(TICK);
      await until(() => rig.lines.some((l) => l.includes("relay.working_indicator") && l.includes('"reason":"failures"')), "stopped for its failures");
      assert.equal(rig.scheduler.delays().includes(TICK), false, "no further tick");
      const stops = rig.lines.filter((l) => l.includes("relay.working_indicator") && l.includes('"phase":"stopped"'));
      assert.equal(stops.length, 1);
      assert.equal(JSON.parse(stops[0]!).level, "warn");
      assert.equal((await rig.reply("900", "Landing at 5.", "4141")).success, true);
      assert.equal(rig.lines.filter((l) => l.includes("relay.working_indicator") && l.includes('"phase":"stopped"')).length, 1, "and the settle does not say it again");
    }, { telegram });
  });

  test("a success resets the count: failures that are not in a row never stop it", async () => {
    const telegram = new FakeTelegram();
    await withRig(async (rig) => {
      rig.push(dm("4141"), { explicit: false });
      await ticking(rig, 1);
      for (let round = 0; round < 3; round += 1) {
        telegram.actionFails = true;
        rig.scheduler.fire(TICK); await until(() => rig.scheduler.delays().includes(TICK), "failed tick");
        rig.scheduler.fire(TICK); await until(() => rig.scheduler.delays().includes(TICK), "failed tick");
        telegram.actionFails = false;
        const seen = telegram.actions.length;
        rig.scheduler.fire(TICK); await until(() => telegram.actions.length > seen && rig.scheduler.delays().includes(TICK), "a good tick");
      }
      assert.ok(!rig.lines.some((l) => l.includes('"phase":"stopped"')));
    }, { telegram });
  });

  test("a client that predates the checked call is still kept alive, and a throw counts as a failure", async () => {
    const telegram = new UncheckedTelegram();
    await withRig(async (rig) => {
      rig.push(dm("4141"), { explicit: false });
      await ticking(rig, 1);
      telegram.sendChatAction = async () => { throw new Error("blocked"); };
      for (let n = 0; n < 3; n += 1) { rig.scheduler.fire(TICK); await wait(15); }
      await until(() => rig.lines.some((l) => l.includes('"reason":"failures"')), "three throws stop it");
    }, { telegram });
  });

  test("never for what the companion is not bound to answer: an overheard or judge-let-in group turn, no turn, no id, a trip-moment turn, a /new, a chat that is not a companion chat", async () => {
    await withRig(async (rig) => {
      rig.push(group("5151"), { explicit: false });
      rig.push(group("5152"));
      rig.push(dm("4143"));
      rig.push(dm(undefined), { explicit: false });
      rig.push(group("kmoment-abc"), { explicit: true });
      rig.push(dm("4144", SESSION_RESET_WIRE_TEXT), { explicit: false });
      await wait(60);
      assert.deepEqual(rig.telegram.actions, []);
      assert.equal(rig.scheduler.live, 0);
    });
    for (const route of [async () => ({ kind: "unbound" }) as ScopeRoute, async (): Promise<ScopeRoute> => { throw new Error("db down"); }]) {
      await withRig(async (rig) => {
        rig.push(dm("4147"), { explicit: false });
        await wait(60);
        assert.deepEqual(rig.telegram.actions, []);
        assert.ok(!rig.scheduler.delays().includes(TICK));
        assert.ok(!rig.lines.some((l) => l.includes("relay.working_indicator")));
      }, { route });
    }
  });

  test("it is not an answer: no '?' window, no conversation renewal, no assistant event, and the room's `replied` is never touched", async () => {
    await withRig(async (rig) => {
      rig.push(group("5151"), { explicit: true });
      await ticking(rig);
      rig.scheduler.fire(TICK);
      await ticking(rig, 2);
      assert.deepEqual(rig.calls.expects, []);
      assert.deepEqual(rig.calls.renewed, []);
      assert.deepEqual(rig.calls.events, []);
      assert.equal(rig.telegram.sent.length, 0);
      assert.equal(rig.connector.groupExchanges.recent("901", "trip-1", "someone-else").length, 0);
    });
  });

  test("Hermes' own typing ping is acknowledged and NOT forwarded while the relay's ticker is live, and forwarded again once it is not", async () => {
    await withRig(async (rig) => {
      rig.push(dm("4141"), { explicit: false });
      await ticking(rig, 1);
      assert.deepEqual(await rig.act({ op: "typing", chat_id: "900" }), { success: true });
      assert.equal(rig.telegram.actions.length, 1, "not forwarded");
      await rig.reply("900", "Landing at 5.", "4141");
      assert.deepEqual(await rig.act({ op: "typing", chat_id: "900" }), { success: true });
      assert.equal(rig.telegram.actions.length, 2, "forwarded once the turn is over, as before");
    });
  });

  test("if the relay's ticker gave up, Hermes' pings go through again", async () => {
    const telegram = new FakeTelegram();
    telegram.actionFails = true;
    await withRig(async (rig) => {
      rig.push(dm("4141"), { explicit: false });
      await until(() => rig.scheduler.delays().includes(TICK), "first");
      rig.scheduler.fire(TICK); await until(() => rig.scheduler.delays().includes(TICK), "second");
      rig.scheduler.fire(TICK);
      await until(() => rig.lines.some((l) => l.includes('"reason":"failures"')), "gave up");
      telegram.actionFails = false;
      const seen = telegram.actions.length;
      await rig.act({ op: "typing", chat_id: "900" });
      assert.equal(telegram.actions.length, seen + 1);
    }, { telegram });
  });

  test("a tick in the air when the answer arrives never leaves a timer behind", async () => {
    await withRig(async (rig) => {
      let release!: () => void;
      rig.telegram.actionHold = new Promise<void>((resolve) => { release = resolve; });
      rig.push(dm("4141"), { explicit: false });
      await wait(30);
      await rig.reply("900", "Landing at 5.", "4141");
      release();
      await wait(30);
      assert.equal(rig.scheduler.live, 0);
    });
  });

  test("shutdown: no timer is left and nothing is sent afterwards", async () => {
    const rigs: { scheduler?: ManualScheduler; telegram?: FakeTelegram } = {};
    await withRig(async (rig) => {
      rig.push(dm("4141"), { explicit: false });
      rig.push(group("5151"), { explicit: true });
      await ticking(rig);
      rigs.scheduler = rig.scheduler;
      rigs.telegram = rig.telegram;
    });
    const seen = rigs.telegram!.actions.length;
    assert.equal(rigs.scheduler!.live, 0, "close() cleared every timer");
    await wait(20);
    assert.equal(rigs.telegram!.actions.length, seen);
  });

  test("the logs carry the platform and the trip id, and nothing else a person could be found by (no chat id, no text, no name)", async () => {
    await withRig(async (rig) => {
      rig.push(dm("4141", "when do we land? it is Maya's birthday"), { explicit: false });
      await ticking(rig);
      rig.scheduler.fire(INTERIM_DELAY_MS);
      await settled(rig, 1);
      await rig.reply("900", "Landing at 5.", "4141");
      await until(() => rig.telegram.deleted.length === 1, "retracted");
      await until(() => rig.lines.some((l) => l.includes('"outcome":"retracted"')), "retracted is logged");
      const notice = rig.lines.filter((l) => l.includes("relay.interim_notice")).map((l) => JSON.parse(l));
      assert.deepEqual(notice.map((l) => l.outcome), ["shown", "retracted"]);
      for (const line of notice) { assert.equal(line.platform, "telegram"); assert.equal(line.trip_id, "trip-1"); }
      const working = rig.lines.filter((l) => l.includes("relay.working_indicator")).map((l) => JSON.parse(l));
      assert.deepEqual(working.map((l) => [l.phase, l.reason ?? null]), [["started", null], ["stopped", "settled"]]);
      for (const line of working) { assert.equal(line.platform, "telegram"); assert.equal(line.trip_id, "trip-1"); assert.equal(typeof line.pulses, "number"); }
      assert.equal(working[1].pulses, 1);
      const all = rig.lines.filter((l) => l.includes("relay.interim_notice") || l.includes("relay.working_indicator")).join("\n");
      assert.ok(!/900|4141|Maya|birthday|land/i.test(all), all);
    });
  });
});

describe("the indicator on its own (InterimNotices)", () => {
  const ctx = { platform: "whatsapp" as const, tripId: "trip-9" };

  test("a tick in the air at settle is followed by ONE more stop, after it lands; ticks never overlap", async () => {
    const scheduler = new ManualScheduler();
    const events: string[] = [];
    let release!: () => void;
    let inFlight = 0;
    let peak = 0;
    const notices = new InterimNotices({
      scheduler, deliver: async () => null, resolve: async () => ctx,
      pulse: async () => {
        inFlight += 1; peak = Math.max(peak, inFlight); events.push("pulse");
        await new Promise<void>((resolve) => { release = resolve; });
        inFlight -= 1;
        return "ok";
      },
      stopPulse: async () => { events.push("stop"); },
    });
    notices.arm({ chatId: "c", messageId: "1", group: false });
    await wait(10);
    assert.deepEqual(events, ["pulse"]);
    await notices.settle("c", "1");
    assert.deepEqual(events, ["pulse", "stop"], "stopped at once");
    release();
    await wait(10);
    assert.deepEqual(events, ["pulse", "stop", "stop"], "and again after the tick that was in the air");
    assert.equal(peak, 1);
    assert.equal(scheduler.live, 0);
  });

  test("a pulse that throws counts as a failure and never escapes", async () => {
    const scheduler = new ManualScheduler();
    const log: string[] = [];
    const notices = new InterimNotices({
      scheduler, deliver: async () => null, resolve: async () => ctx,
      pulse: async () => { throw new Error("bridge down"); },
      logWorking: (event, info) => log.push(`${event}:${info.reason ?? ""}`),
    });
    notices.arm({ chatId: "c", messageId: "1", group: false });
    await wait(10);
    scheduler.fire(WORKING_RENEW_MS.whatsapp!); await wait(10);
    scheduler.fire(WORKING_RENEW_MS.whatsapp!); await wait(10);
    assert.deepEqual(log, ["started:", "stopped:failures"]);
    await notices.shutdown();
    assert.equal(scheduler.live, 0);
  });

  test("a platform with no renewal (the web room) is never ticked, and a turn settled before its chat was read joins nothing", async () => {
    const scheduler = new ManualScheduler();
    let pulses = 0;
    const web = new InterimNotices({
      scheduler, deliver: async () => null, resolve: async () => ({ platform: "web", tripId: "t" }), pulse: async () => { pulses += 1; return "ok"; },
    });
    web.arm({ chatId: "w", messageId: "1", group: true });
    await wait(10);
    assert.equal(pulses, 0);
    assert.equal(web.workingFor("w"), false);
    let release!: (value: typeof ctx) => void;
    const slow = new InterimNotices({
      scheduler, deliver: async () => null, resolve: () => new Promise((resolve) => { release = resolve; }), pulse: async () => { pulses += 1; return "ok"; },
    });
    slow.arm({ chatId: "s", messageId: "1", group: false });
    await slow.settle("s");
    release(ctx);
    await wait(10);
    assert.equal(pulses, 0);
    assert.equal(slow.workingFor("s"), false);
    await web.shutdown();
  });
});
