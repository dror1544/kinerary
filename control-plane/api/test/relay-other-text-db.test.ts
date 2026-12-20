/**
 * AC-3 to AC-6 (docs/specs/sprint-10/x-interview-solo-and-backpacking.md): what a person typed after pressing a choice's
 * Other button. Driven the way the relay drives it: an inbound Telegram update through `dispatchUpdate`, then
 * `applyDecision` with a fake reader, against the real session in the test database. Nothing here calls the branch directly.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { startFromDeepLink, otherCallbackData } from "../src/chat-router.js";
import { issueEnrollment } from "../src/enrollment.js";
import { uiString } from "../src/intake-copy.js";
import { answersForChat, getSessionForChat } from "../src/interview.js";
import { applyMigrations } from "../src/migrations.js";
import type { RunnerResult, StructuredModelRequest, StructuredModelRunner } from "../src/model-runner.js";
import { dispatchUpdate } from "../src/relay/dispatch.js";
import type { TelegramUpdate } from "../src/relay/normalize.js";
import { applyDecision } from "../src/relay/poller.js";
import type { BotSelf, ChatInfo, SendResult, TelegramClient } from "../src/relay/telegram-api.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const SKIP = !testDatabaseUrl();
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const testId = (prefix: string) => `${prefix}_${randomBytes(16).toString("hex")}`;

interface Sent { text: string; buttonData: string[] }

class FakeTelegram implements TelegramClient {
  readonly sent: Sent[] = [];
  async sendMessage(params: { chatId: string; text: string; replyMarkup?: { inline_keyboard: { text: string; callback_data: string }[][] } }): Promise<SendResult> {
    this.sent.push({ text: params.text, buttonData: (params.replyMarkup?.inline_keyboard ?? []).flat().map((b) => b.callback_data) });
    return { ok: true, messageId: String(this.sent.length) };
  }
  async editMessageText(): Promise<SendResult> { return { ok: true }; }
  async sendChatAction(): Promise<void> { /* no-op */ }
  async answerCallbackQuery(): Promise<void> { /* no-op */ }
  async getChatInfo(): Promise<ChatInfo | null> { return null; }
  async getMe(): Promise<BotSelf | null> { return { id: "7000000001", username: "KineraryTestBot" }; }
  async getUpdates(): Promise<unknown[]> { return []; }
  async deleteWebhookIfPresent(): Promise<void> { /* no-op */ }
}

const connector = { pushInbound: () => true };

/** A reader that answers ok with these proposals for trip_type (or none). */
function reader(proposals: { questionId: string; value: unknown }[], calls: { n: number } = { n: 0 }): StructuredModelRunner {
  return {
    async run<T>(req: StructuredModelRequest<T>): Promise<RunnerResult<T>> {
      calls.n += 1;
      const value = req.parse({
        proposals: proposals.map((p) => ({ ...p, confidence: 0.9, evidence: "x" })),
        unclear: [],
      });
      assert.ok(value, "the proposal must satisfy the interpreter schema");
      return { ok: true, value, attempts: 1, ms: 0 };
    },
  };
}

function failingReader(reason: "FAILED" | "RATE_LIMITED" | "TIMED_OUT" | "UPSTREAM_ERROR" | "UNAUTHORIZED" | "NOT_CONFIGURED", calls: { n: number } = { n: 0 }): StructuredModelRunner {
  return {
    async run<T>(): Promise<RunnerResult<T>> {
      calls.n += 1;
      return { ok: false, reason, attempts: 1, ms: 0 } as RunnerResult<T>;
    },
  };
}

async function withSession(fn: (ctx: { pool: pg.Pool; telegram: FakeTelegram; chatId: string; turn: (update: TelegramUpdate, runner?: StructuredModelRunner) => Promise<void> }) => Promise<void>): Promise<void> {
  const pool = testPool();
  const client = await pool.connect();
  try {
    await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
    await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
    await applyMigrations(client, migrationsDir);
  } finally { client.release(); }
  try {
    const userId = testId("user");
    const tripId = testId("trip");
    await pool.query("INSERT INTO control_plane.users(id, status, display_name) VALUES ($1, 'active', 'Owner')", [userId]);
    await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state) VALUES ($1, $2, 'draft')", [tripId, tripId.replace(/_/g, "-")]);
    await pool.query("INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1, $2, $3, 'owner', 'active')", [testId("memb"), tripId, userId]);
    const chatId = String(710000000 + Math.floor(Math.random() * 1000000));
    const issued = await issueEnrollment(pool, userId, tripId, { enrollmentTtlSeconds: 3600 });
    assert.ok(issued.ok);
    const started = await startFromDeepLink(pool, chatId, issued.token);
    assert.equal(started.kind, "started");
    const telegram = new FakeTelegram();
    const turn = async (update: TelegramUpdate, runner?: StructuredModelRunner) => {
      const decision = await dispatchUpdate(pool, update);
      await applyDecision(decision, { db: pool, telegram, connector, modelRunner: runner });
    };
    await fn({ pool, telegram, chatId, turn });
  } finally {
    await pool.end();
  }
}

const tap = (chatId: string, data: string): TelegramUpdate => ({
  update_id: 2,
  callback_query: { id: "cbq_1", data, from: { id: 777 }, message: { message_id: 7, chat: { id: chatId, type: "private" } } },
});
const msg = (chatId: string, text: string): TelegramUpdate => ({
  update_id: 1,
  message: { message_id: 7, from: { id: 777, first_name: "Dror" }, chat: { id: chatId, type: "private" }, text },
});

async function tripType(pool: pg.Pool, chatId: string) {
  return (await answersForChat(pool, chatId))?.answers.trip_type as { kind: string; option_id?: string | null; other_text?: string | null } | undefined;
}

describe("AC-3: Other, the reader answered ok", () => {
  test("words that name one option are that option", { skip: SKIP }, async () => {
    await withSession(async ({ pool, chatId, turn }) => {
      await turn(tap(chatId, otherCallbackData("trip_type")));
      await turn(msg(chatId, "a trip with friends"), reader([{ questionId: "trip_type", value: { kind: "choice_other", otherText: "a trip with friends" } }]));
      const answer = await tripType(pool, chatId);
      assert.equal(answer?.kind, "choice");
      assert.equal(answer?.option_id, "friends");
    });
  });

  test("words that name one option are that option even when the reader proposed nothing", { skip: SKIP }, async () => {
    await withSession(async ({ pool, chatId, turn }) => {
      await turn(tap(chatId, otherCallbackData("trip_type")));
      await turn(msg(chatId, "solo"), reader([]));
      assert.equal((await tripType(pool, chatId))?.option_id, "solo");
    });
  });

  test("any proposal for trip_type records the person's own trimmed text; the reader's wording is never stored", { skip: SKIP }, async () => {
    for (const value of [
      { kind: "choice_other", otherText: "Annual cousins reunion (family-ish)" },
      { kind: "choice", optionId: "couple" },
      { kind: "text", text: "something the reader made up" },
    ]) {
      await withSession(async ({ pool, chatId, turn }) => {
        await turn(tap(chatId, otherCallbackData("trip_type")));
        await turn(msg(chatId, "  a reunion with the cousins  "), reader([{ questionId: "trip_type", value }]));
        const answer = await tripType(pool, chatId);
        assert.equal(answer?.kind, "choice_other", JSON.stringify(value));
        assert.equal(answer?.other_text, "a reunion with the cousins", "exactly what they typed, trimmed");
        const view = await getSessionForChat(pool, chatId);
        assert.ok(view.ok && view.view.otherPending === null, "the Other state clears once it is recorded");
      });
    }
  });

  test("a proposal for some OTHER question is not a proposal for this one", { skip: SKIP }, async () => {
    await withSession(async ({ pool, chatId, telegram, turn }) => {
      await turn(tap(chatId, otherCallbackData("trip_type")));
      await turn(msg(chatId, "a reunion with the cousins"), reader([{ questionId: "destination", value: { kind: "text", text: "Peru" } }]));
      assert.equal(await tripType(pool, chatId), undefined);
      assert.equal(telegram.sent.at(-1)?.text, uiString("otherDoesntFit", "en"));
    });
  });
});

describe("AC-4: Other, the reader answered ok and found nothing", () => {
  test("the first time: otherDoesntFit with the question's buttons; the second time: recorded as typed", { skip: SKIP }, async () => {
    await withSession(async ({ pool, chatId, telegram, turn }) => {
      await turn(tap(chatId, otherCallbackData("trip_type")));
      await turn(msg(chatId, "blorp flarn"), reader([]));
      const refusal = telegram.sent.at(-1)!;
      assert.equal(refusal.text, "I didn't catch what kind of trip this is. Pick one, or describe it in a few words.");
      for (const option of ["family", "group_of_families", "couple", "friends", "solo"]) {
        assert.ok(refusal.buttonData.includes(`a:trip_type:${option}`), `the question's button for ${option}`);
      }
      assert.ok(refusal.buttonData.includes(otherCallbackData("trip_type")), "and Other");
      assert.equal(await tripType(pool, chatId), undefined, "nothing recorded on the first refusal");

      await turn(msg(chatId, "blorp flarn two"), reader([]));
      const answer = await tripType(pool, chatId);
      assert.equal(answer?.kind, "choice_other");
      assert.equal(answer?.other_text, "blorp flarn two");
    });
  });

  test("a button tapped after the refusal answers the question and clears the once-only count", { skip: SKIP }, async () => {
    await withSession(async ({ pool, chatId, turn }) => {
      await turn(tap(chatId, otherCallbackData("trip_type")));
      await turn(msg(chatId, "blorp flarn"), reader([]));
      await turn(tap(chatId, "a:trip_type:friends"));
      assert.equal((await tripType(pool, chatId))?.option_id, "friends");
      const view = await getSessionForChat(pool, chatId);
      assert.ok(view.ok && view.view.otherPending === null && view.view.otherRefusedOnce === false);
    });
  });

  test("tapping Other again is a new try: it is refused once more", { skip: SKIP }, async () => {
    await withSession(async ({ pool, chatId, telegram, turn }) => {
      await turn(tap(chatId, otherCallbackData("trip_type")));
      await turn(msg(chatId, "blorp flarn"), reader([]));
      await turn(tap(chatId, otherCallbackData("trip_type")));
      await turn(msg(chatId, "blorp flarn again"), reader([]));
      assert.equal(await tripType(pool, chatId), undefined, "a fresh Other gets its own one refusal");
      assert.equal(telegram.sent.at(-1)?.text, uiString("otherDoesntFit", "en"));
    });
  });
});

describe("AC-5: Other, the reader failed or there is none", () => {
  for (const reason of ["FAILED", "RATE_LIMITED", "TIMED_OUT", "UPSTREAM_ERROR", "UNAUTHORIZED", "NOT_CONFIGURED"] as const) {
    test(`a reader failure (${reason}) records the typed text and moves on`, { skip: SKIP }, async () => {
      await withSession(async ({ pool, chatId, telegram, turn }) => {
        await turn(tap(chatId, otherCallbackData("trip_type")));
        await turn(msg(chatId, "extended family reunion"), failingReader(reason));
        const answer = await tripType(pool, chatId);
        assert.equal(answer?.kind, "choice_other", "recorded as typed, even words that sound like an option");
        assert.equal(answer?.other_text, "extended family reunion");
        assert.ok(!telegram.sent.some((m) => m.text === uiString("otherNeedsReview", "en")), "otherNeedsReview is no longer sent");
        assert.ok(!telegram.sent.some((m) => m.text === uiString("otherDoesntFit", "en")));
      });
    });
  }

  test("a reader that throws is a failure too", { skip: SKIP }, async () => {
    await withSession(async ({ pool, chatId, turn }) => {
      await turn(tap(chatId, otherCallbackData("trip_type")));
      const throwing: StructuredModelRunner = { run: async () => { throw new Error("boom"); } };
      await turn(msg(chatId, "a reunion with the cousins"), throwing);
      assert.equal((await tripType(pool, chatId))?.other_text, "a reunion with the cousins");
    });
  });

  test("no runner configured records the typed text and moves on", { skip: SKIP }, async () => {
    await withSession(async ({ pool, chatId, telegram, turn }) => {
      await turn(tap(chatId, otherCallbackData("trip_type")));
      await turn(msg(chatId, "a reunion with the cousins"));
      const answer = await tripType(pool, chatId);
      assert.equal(answer?.kind, "choice_other");
      assert.equal(answer?.other_text, "a reunion with the cousins");
      assert.ok(!telegram.sent.some((m) => m.text === uiString("otherNeedsReview", "en")));
      const next = await getSessionForChat(pool, chatId);
      assert.ok(next.ok && next.view.nextQuestion?.id !== "trip_type", "the interview moved on");
    });
  });
});

describe("AC-6: too long, or hardly any letters", () => {
  test("refused as today, without calling the reader, and not counted as the one re-ask", { skip: SKIP }, async () => {
    await withSession(async ({ pool, chatId, telegram, turn }) => {
      await turn(tap(chatId, otherCallbackData("trip_type")));
      const calls = { n: 0 };
      await turn(msg(chatId, "x".repeat(121)), reader([], calls));
      await turn(msg(chatId, "7"), reader([], calls));
      await turn(msg(chatId, "-"), reader([], calls));
      assert.equal(calls.n, 0, "the reader is never asked about these");
      assert.equal(await tripType(pool, chatId), undefined);
      const refusals = telegram.sent.filter((m) => m.text === uiString("otherDoesntFit", "en"));
      assert.equal(refusals.length, 3);
      assert.ok(refusals.every((m) => m.buttonData.includes("a:trip_type:solo")));
      // None of those used up the one re-ask: a real attempt that the reader finds nothing in is still refused first.
      await turn(msg(chatId, "blorp flarn"), reader([], calls));
      assert.equal(await tripType(pool, chatId), undefined);
      assert.equal(telegram.sent.filter((m) => m.text === uiString("otherDoesntFit", "en")).length, 4);
      await turn(msg(chatId, "blorp flarn"), reader([], calls));
      assert.equal((await tripType(pool, chatId))?.other_text, "blorp flarn");
    });
  });

  test("exactly the question's maximum length (120) and two letters are accepted", { skip: SKIP }, async () => {
    await withSession(async ({ pool, chatId, turn }) => {
      await turn(tap(chatId, otherCallbackData("trip_type")));
      await turn(msg(chatId, "ab"), failingReader("FAILED"));
      assert.equal((await tripType(pool, chatId))?.other_text, "ab");
    });
    await withSession(async ({ pool, chatId, turn }) => {
      await turn(tap(chatId, otherCallbackData("trip_type")));
      const longest = "y".repeat(120);
      await turn(msg(chatId, longest), failingReader("FAILED"));
      assert.equal((await tripType(pool, chatId))?.other_text, longest);
    });
  });
});
