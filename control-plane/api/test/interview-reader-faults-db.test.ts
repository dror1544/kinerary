/**
 * The interview says the truth when its reader is down
 * (docs/specs/sprint-10/x-interview-reader-faults.md, AC-6 to AC-10).
 *
 * On 2026-12-19 a production interview failed to read six typed answers in a row because the reading model's CLI
 * was answering "Credit balance is too low". Each time the organizer was told the interview had not understood and
 * was asked the same question again. These tests drive the real burst path (`flushSettledInboundBursts`) against a
 * real database, with a runner that fails the way a runner fails: a value, never a throw.
 *
 * Every test seeds two interviews and asserts the other one was not touched, because a single-chat test passes just
 * as happily against code that ignores the chat id.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { applyMigrations } from "../src/migrations.js";
import { issueEnrollment } from "../src/enrollment.js";
import { startFromDeepLink } from "../src/chat-router.js";
import {
  INTAKE_QUESTIONS,
  answersForChat,
  appendKeptReaderText,
  getSessionForChat,
  keptReaderTextForChat,
  queueInboundMessage,
  READER_KEPT_MAX_BURSTS,
  READER_KEPT_MAX_CHARS,
} from "../src/interview.js";
import { advanceRouterOwnedQuestions, applyDecision, flushSettledInboundBursts } from "../src/relay/poller.js";
import { DEFAULT_STRINGS } from "../src/relay/dispatch.js";
import { uiString } from "../src/intake-copy.js";
import { setInterpretPath } from "../src/interpret.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const databaseUrl = testDatabaseUrl();
const SKIP = !databaseUrl;
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const OPS_CHAT = "-100777000111";

const testId = (prefix: string) => `${prefix}_${randomBytes(16).toString("hex")}`;

interface Chat { chatId: string; sessionId: string; tripId: string }

async function seedInterview(pool: pg.Pool, chatId: string, title: string): Promise<Chat> {
  const userId = testId("user");
  const tripId = testId("trip");
  await pool.query("INSERT INTO control_plane.users(id, status, display_name) VALUES ($1, 'active', 'Owner')", [userId]);
  await pool.query("INSERT INTO control_plane.trips(id, slug, title, lifecycle_state) VALUES ($1, $2, $3, 'draft')", [
    tripId, tripId.replace(/_/g, "-"), title,
  ]);
  await pool.query(
    "INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1, $2, $3, 'owner', 'active')",
    [testId("memb"), tripId, userId],
  );
  const enrollment = await issueEnrollment(pool, userId, tripId, { enrollmentTtlSeconds: 3600 });
  assert.ok(enrollment.ok, "enrollment issued");
  const started = await startFromDeepLink(pool, chatId, enrollment.token);
  assert.equal(started.kind, "started");
  return { chatId, sessionId: started.kind === "started" ? started.sessionId : "", tripId };
}

async function withTwoInterviews(fn: (fix: { pool: pg.Pool; a: Chat; b: Chat }) => Promise<void>): Promise<void> {
  const pool = testPool();
  const client = await pool.connect();
  try {
    await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
    await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
    await applyMigrations(client, migrationsDir);
  } finally {
    client.release();
  }
  try {
    const a = await seedInterview(pool, "840000001", "The Secret Title Of Trip A");
    const b = await seedInterview(pool, "840000002", "The Secret Title Of Trip B");
    await fn({ pool, a, b });
  } finally {
    await pool.end();
  }
}

const ROSTER_STAND_IN = { kind: "structured", schema_version: 3, data: [{ name: "x" }] };

/** Every required question answered but `leaveOpen`, which is then what the router is waiting for. */
async function openAt(pool: pg.Pool, chat: Chat, leaveOpen: string, language = "en"): Promise<void> {
  for (const q of INTAKE_QUESTIONS.filter((x) => x.required && x.id !== leaveOpen)) {
    await pool.query(
      `UPDATE control_plane.intake_sessions
          SET answers = answers || jsonb_build_object($2::text, $3::jsonb)
        WHERE telegram_chat_id = $1`,
      [chat.chatId, q.id, JSON.stringify(q.id === "travelers" ? ROSTER_STAND_IN : { kind: "text", schema_version: 3, text: "x" })],
    );
  }
  await pool.query("UPDATE control_plane.intake_sessions SET language = $2 WHERE telegram_chat_id = $1", [chat.chatId, language]);
  await setInterpretPath(pool, chat.chatId, true);
  const view = await getSessionForChat(pool, chat.chatId);
  assert.ok(view.ok);
  assert.equal(view.view.nextQuestion?.id, leaveOpen, `the question the router is waiting for is ${leaveOpen}`);
}

class Recorder {
  readonly sent: { chatId: string; text: string; buttons: number }[] = [];
  /** A chat id this recorder refuses to send to, as a bot that was removed from a group does. */
  failFor: string | null = null;
  async sendMessage(p: { chatId: string; text: string; replyMarkup?: { inline_keyboard: unknown[][] } }) {
    if (this.failFor && p.chatId === this.failFor) throw new Error("Forbidden: bot is not a member of the chat");
    this.sent.push({ chatId: p.chatId, text: p.text, buttons: (p.replyMarkup?.inline_keyboard ?? []).flat().length });
    return { ok: true as const, messageId: String(this.sent.length) };
  }
  async editMessageText() { return { ok: true as const }; }
  async sendChatAction() {}
  async answerCallbackQuery() {}
  async getChatInfo() { return null; }
  async getMe() { return { id: "7000000001", username: "T" }; }
  async getUpdates() { return []; }
  async deleteWebhookIfPresent() {}
  to(chatId: string) { return this.sent.filter((m) => m.chatId === chatId); }
}

type Failure = "RATE_LIMITED" | "FAILED" | "TIMED_OUT" | "UPSTREAM_ERROR" | "UNAUTHORIZED" | "NOT_CONFIGURED" | "BAD_OUTPUT";

/** A runner that fails as a runner does: as a value. `provider` is what `describe` says it is. */
function failing(reason: Failure, detail = "", provider = "claude") {
  const prompts: string[] = [];
  return {
    prompts,
    describe: () => ({ provider, model: "m" }),
    async run(req: { prompt: string }) {
      prompts.push(req.prompt);
      return { ok: false as const, reason, detail, attempts: 1, ms: 1 };
    },
  };
}

/** A runner that reads: proposes one answer, quoting `evidence`. */
function reading(questionId: string, text: string, evidence: string) {
  const prompts: string[] = [];
  return {
    prompts,
    describe: () => ({ provider: "claude", model: "m" }),
    async run<T>(req: { prompt: string; parse: (raw: unknown) => T | null }) {
      prompts.push(req.prompt);
      const value = req.parse({
        proposals: [{ questionId, value: { kind: "text", text }, confidence: 0.95, evidence }],
        unclear: [],
      });
      return value
        ? { ok: true as const, value, attempts: 1, ms: 1 }
        : { ok: false as const, reason: "BAD_OUTPUT" as const, attempts: 1, ms: 1 };
    },
  };
}

let seq = 0;
interface Turn { lines: string[]; events: Record<string, unknown>[] }

/** One typed message through the real burst path. `deps` carries what production wires: the log, and the ops chat when given. */
async function say(
  pool: pg.Pool,
  chatId: string,
  text: string,
  telegram: Recorder,
  modelRunner: unknown,
  extra: { opsChatId?: string } = {},
  allLines: string[] = [],
): Promise<Turn> {
  seq += 1;
  const lines: string[] = [];
  const log = (line: string) => { lines.push(line); allLines.push(line); };
  await queueInboundMessage(pool, chatId, { text, message_id: `rf${seq}` } as never);
  await flushSettledInboundBursts(
    { db: pool, telegram, connector: { pushInbound: () => true }, modelRunner, log, ...extra } as never,
    log,
    0,
  );
  return { lines, events: lines.map((l) => JSON.parse(l) as Record<string, unknown>) };
}

const eventsNamed = (turn: Turn, name: string) => turn.events.filter((e) => e.event === name);

async function uiStateOf(pool: pg.Pool, chatId: string): Promise<Record<string, unknown>> {
  const row = await pool.query<{ ui_state: Record<string, unknown> }>(
    "SELECT ui_state FROM control_plane.intake_sessions WHERE telegram_chat_id = $1", [chatId]);
  return row.rows[0]!.ui_state;
}

async function awaitingOf(pool: pg.Pool, chatId: string): Promise<string> {
  const row = await pool.query<{ awaiting: string }>(
    "SELECT awaiting FROM control_plane.intake_sessions WHERE telegram_chat_id = $1", [chatId]);
  return row.rows[0]!.awaiting;
}

const FAULT_KEYS = ["reader_kept", "reader_failures", "reader_still_down_told"];
async function resetFaultState(pool: pg.Pool, chatId: string): Promise<void> {
  await pool.query(
    "UPDATE control_plane.intake_sessions SET ui_state = ui_state - 'reader_kept' - 'reader_failures' - 'reader_still_down_told' WHERE telegram_chat_id = $1",
    [chatId],
  );
}

const REASONS: Failure[] = ["RATE_LIMITED", "FAILED", "TIMED_OUT", "UPSTREAM_ERROR", "UNAUTHORIZED", "NOT_CONFIGURED", "BAD_OUTPUT"];

describe("AC-6: a reader that cannot answer is said to be OUR fault, not 'I didn't understand'", { skip: SKIP ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  test("every runner failure reason is answered with readerDown, never the restatement, and the question's buttons come back", async () => {
    await withTwoInterviews(async ({ pool, a, b }) => {
      await openAt(pool, a, "bot_gender");
      await openAt(pool, b, "bot_gender");
      let expectedButtons = 0;

      for (const reason of REASONS) {
        await resetFaultState(pool, a.chatId);
        const telegram = new Recorder();
        const turn = await say(pool, a.chatId, "something typed", telegram, failing(reason));

        const reply = telegram.to(a.chatId).at(-1);
        assert.ok(reply, `${reason}: the organizer is answered, not left in silence`);
        assert.ok(reply.text.includes(uiString("readerDown", "en")), `${reason}: says it is our side - got ${reply.text}`);
        assert.ok(!reply.text.includes(uiString("didNotFollow", "en")), `${reason}: does NOT say it did not follow`);
        assert.ok(reply.buttons > 0, `${reason}: the buttons of the question on screen are sent again with it`);
        expectedButtons ||= reply.buttons;
        assert.equal(reply.buttons, expectedButtons, `${reason}: the same buttons every time`);
        assert.equal(telegram.to(b.chatId).length, 0, `${reason}: the other interview heard nothing`);

        const told = eventsNamed(turn, "trip_bot.reader_unavailable_told");
        assert.equal(told.length, 1, `${reason}: one trip_bot.reader_unavailable_told`);
        assert.equal(told[0]!.session_id, a.sessionId);
        assert.equal(told[0]!.reason, reason);
        assert.equal(eventsNamed(turn, "trip_bot.expectation_restated").length, 0, `${reason}: trip_bot.expectation_restated is not logged for that turn`);
      }
    });
  });

  test("in the session's language: Hebrew copy for a Hebrew interview", async () => {
    await withTwoInterviews(async ({ pool, a }) => {
      await openAt(pool, a, "destination", "he");
      const telegram = new Recorder();
      await say(pool, a.chatId, "פורטוגל", telegram, failing("FAILED"));
      const reply = telegram.to(a.chatId).at(-1)!;
      assert.ok(reply.text.includes(uiString("readerDown", "he")), `got: ${reply.text}`);
      assert.ok(!reply.text.includes(uiString("didNotFollow", "he")));
    });
  });

  test("a failure of the read leaves the turn with the person, so nothing re-asks behind it", async () => {
    await withTwoInterviews(async ({ pool, a }) => {
      await openAt(pool, a, "destination");
      const telegram = new Recorder();
      await say(pool, a.chatId, "Lisbon", telegram, failing("RATE_LIMITED"));
      assert.equal(await awaitingOf(pool, a.chatId), "person");
      const before = telegram.sent.length;
      await advanceRouterOwnedQuestions(
        { db: pool, telegram, connector: { pushInbound: () => true }, modelRunner: failing("RATE_LIMITED"), log: () => {} } as never,
        DEFAULT_STRINGS,
        () => {},
      );
      assert.equal(telegram.sent.length, before, "the periodic scan says nothing more");
    });
  });

  test("the copy is exactly the spec's, in both languages", () => {
    assert.equal(uiString("readerDown", "en"), "I can't read typed answers right now. It's a problem on our side, not your answer. Tap an option if there is one, or try again in a few minutes.");
    assert.equal(uiString("readerDown", "he"), "כרגע אין לי אפשרות לקרוא תשובות מוקלדות. התקלה אצלנו, לא בתשובה. אפשר ללחוץ על אחת האפשרויות אם יש, או לנסות שוב בעוד כמה דקות.");
    assert.equal(uiString("readerStillDown", "en"), "I still can't read typed answers. I kept what you wrote and will pick it up when this is fixed. No need to type it again.");
    assert.equal(uiString("readerStillDown", "he"), "עדיין אין לי אפשרות לקרוא תשובות מוקלדות. שמרתי את מה שנכתב ואמשיך מזה כשהתקלה תתוקן. אין צורך לכתוב שוב.");
  });
});

describe("AC-7: what they typed is kept and read with their next message", { skip: SKIP ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  test("kept text reaches the next read BEFORE the new message, in order, is understood, and is then cleared", async () => {
    await withTwoInterviews(async ({ pool, a, b }) => {
      await openAt(pool, a, "destination");
      await openAt(pool, b, "destination");
      const telegram = new Recorder();
      const allLines: string[] = [];

      await say(pool, a.chatId, "I think Lisbon", telegram, failing("RATE_LIMITED"), {}, allLines);
      await say(pool, a.chatId, "maybe in May", telegram, failing("RATE_LIMITED"), {}, allLines);
      assert.deepEqual(await keptReaderTextForChat(pool, a.chatId), ["I think Lisbon", "maybe in May"]);
      assert.deepEqual(await keptReaderTextForChat(pool, b.chatId), [], "the other interview kept nothing");

      // The reader is back. The proposal quotes the FIRST message, which is only in what was kept: it is accepted
      // only if the kept text is part of what the answer is checked against, not just what the model was shown.
      const back = reading("destination", "Lisbon", "I think Lisbon");
      await say(pool, a.chatId, "yes, that one", telegram, back, {}, allLines);

      assert.equal(back.prompts.length >= 1, true);
      const prompt = back.prompts[0]!;
      const first = prompt.indexOf("I think Lisbon");
      const second = prompt.indexOf("maybe in May");
      const third = prompt.indexOf("yes, that one");
      assert.ok(first >= 0 && second > first && third > second, `kept text first, in order, then the new message: ${first} ${second} ${third}`);

      const recorded = await answersForChat(pool, a.chatId);
      const destination = recorded?.answers.destination;
      assert.equal(destination?.kind === "text" ? destination.text : undefined, "Lisbon", "an answer evidenced by kept text is accepted");

      assert.deepEqual(await keptReaderTextForChat(pool, a.chatId), [], "after a successful read the kept text is cleared");
      const ui = await uiStateOf(pool, a.chatId);
      for (const key of FAULT_KEYS) assert.equal(key in ui, false, `${key} is gone after a successful read`);

      assert.ok(!allLines.some((l) => l.includes("I think Lisbon") || l.includes("maybe in May")), "kept text is never logged");
    });
  });

  test("a read that fails keeps the burst; a read that SUCCEEDS with nothing to say still counts as a read and clears", async () => {
    await withTwoInterviews(async ({ pool, a }) => {
      await openAt(pool, a, "destination");
      const telegram = new Recorder();
      await say(pool, a.chatId, "first words", telegram, failing("FAILED"));
      assert.deepEqual(await keptReaderTextForChat(pool, a.chatId), ["first words"]);
      const empty = { describe: () => null, async run<T>(req: { parse: (raw: unknown) => T | null }) {
        return { ok: true as const, value: req.parse({ proposals: [], unclear: [] }) as T, attempts: 1, ms: 1 };
      } };
      await say(pool, a.chatId, "more words", telegram, empty);
      assert.deepEqual(await keptReaderTextForChat(pool, a.chatId), []);
    });
  });

  test("bounded: at most 5 bursts and 4000 characters in total, oldest dropped first", async () => {
    assert.equal(READER_KEPT_MAX_BURSTS, 5);
    assert.equal(READER_KEPT_MAX_CHARS, 4000);
    // by count
    let kept: string[] = [];
    for (let i = 1; i <= 7; i += 1) kept = appendKeptReaderText(kept, `m${i}`);
    assert.deepEqual(kept, ["m3", "m4", "m5", "m6", "m7"]);
    // by size: A + B is over 4000, so the oldest goes
    const A = "a".repeat(2500);
    const B = "b".repeat(2500);
    const C = "c".repeat(1000);
    kept = appendKeptReaderText(appendKeptReaderText([], A), B);
    assert.deepEqual(kept, [B]);
    kept = appendKeptReaderText(kept, C);
    assert.deepEqual(kept, [B, C]);
    assert.ok(kept.join("").length <= 4000);
    // one burst larger than the whole allowance is cut to it, not dropped
    const huge = appendKeptReaderText([], "z".repeat(6000));
    assert.equal(huge.length, 1);
    assert.equal(huge[0]!.length, 4000);
    // nothing typed is nothing to keep
    assert.deepEqual(appendKeptReaderText(["x"], "   "), ["x"]);
  });

  test("bounded in the database too: seven failed bursts keep the last five", async () => {
    await withTwoInterviews(async ({ pool, a }) => {
      await openAt(pool, a, "destination");
      const telegram = new Recorder();
      for (let i = 1; i <= 7; i += 1) await say(pool, a.chatId, `typed ${i}`, telegram, failing("FAILED"));
      assert.deepEqual(await keptReaderTextForChat(pool, a.chatId), ["typed 3", "typed 4", "typed 5", "typed 6", "typed 7"]);
    });
  });
});

describe("AC-8: after two failures in a row it stops restating and says once that it kept what was written", { skip: SKIP ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  test("failures 1 and 2 say readerDown, failure 3 says readerStillDown, 4 and later say nothing - and a success resets the count", async () => {
    await withTwoInterviews(async ({ pool, a, b }) => {
      await openAt(pool, a, "destination");
      await openAt(pool, b, "destination");
      const telegram = new Recorder();
      const dead = failing("RATE_LIMITED");
      const said = () => telegram.to(a.chatId).map((m) => m.text);

      await say(pool, a.chatId, "one", telegram, dead);
      await say(pool, a.chatId, "two", telegram, dead);
      assert.equal(said().length, 2);
      assert.ok(said().every((t) => t.includes(uiString("readerDown", "en"))), "the first two failures say readerDown");

      const third = await say(pool, a.chatId, "three", telegram, dead);
      assert.equal(said().length, 3);
      assert.equal(said()[2], uiString("readerStillDown", "en"), "the third says it kept what was written - and only that");
      assert.equal(eventsNamed(third, "trip_bot.reader_unavailable_told").length, 1);
      assert.equal(eventsNamed(third, "trip_bot.expectation_restated").length, 0);

      await say(pool, a.chatId, "four", telegram, dead);
      await say(pool, a.chatId, "five", telegram, dead);
      assert.equal(said().length, 3, "from the fourth failure on, nothing more is sent");
      assert.deepEqual(await keptReaderTextForChat(pool, a.chatId), ["one", "two", "three", "four", "five"], "kept text still accumulates");
      assert.equal(await awaitingOf(pool, a.chatId), "person", "and the turn is the person's, so nothing re-asks behind the silence");

      const before = telegram.sent.length;
      await advanceRouterOwnedQuestions(
        { db: pool, telegram, connector: { pushInbound: () => true }, modelRunner: dead, log: () => {} } as never,
        DEFAULT_STRINGS,
        () => {},
      );
      assert.equal(telegram.sent.length, before, "the periodic scan stays silent too");
      assert.equal(telegram.to(b.chatId).length, 0, "the other interview is untouched");

      // The reader comes back: the count is reset...
      const empty = { describe: () => null, async run<T>(req: { parse: (raw: unknown) => T | null }) {
        return { ok: true as const, value: req.parse({ proposals: [], unclear: [] }) as T, attempts: 1, ms: 1 };
      } };
      await say(pool, a.chatId, "six", telegram, empty);
      const afterRead = telegram.to(a.chatId).length;
      // ...so the next failure begins again with readerDown, not readerStillDown.
      await say(pool, a.chatId, "seven", telegram, dead);
      const next = telegram.to(a.chatId);
      assert.equal(next.length, afterRead + 1);
      assert.ok(next.at(-1)!.text.includes(uiString("readerDown", "en")));
      assert.ok(!next.at(-1)!.text.includes(uiString("readerStillDown", "en")));
    });
  });
});

describe("AC-9: the operator is told once an hour, without anything the organizer wrote", { skip: SKIP ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  const ledger = async (pool: pg.Pool) =>
    (await pool.query<{ id: string; state: string; payload: Record<string, unknown>; trip_id: string | null }>(
      "SELECT id, state, payload, trip_id FROM control_plane.notification_outbox WHERE notification_type = 'operator_reader_fault' ORDER BY created_at",
    )).rows;

  test("one notice per (task, reason) per hour, across sessions, naming task, runner kind and reason code", async () => {
    await withTwoInterviews(async ({ pool, a, b }) => {
      await openAt(pool, a, "destination");
      await openAt(pool, b, "destination");
      const telegram = new Recorder();
      const allLines: string[] = [];
      const ops = { opsChatId: OPS_CHAT };
      const opsMessages = () => telegram.to(OPS_CHAT);

      const turn = await say(pool, a.chatId, "my secret hotel is the Ritz", telegram, failing("RATE_LIMITED", "429 too many requests"), ops, allLines);
      assert.equal(opsMessages().length, 1, "one notice to the operator chat");
      const text = opsMessages()[0]!.text;
      assert.match(text, /interpret/);
      assert.match(text, /claude/);
      assert.match(text, /RATE_LIMITED/);
      assert.doesNotMatch(text, /out of credit/i, "an ordinary rate limit is not called out of credit");
      assert.equal(eventsNamed(turn, "interview.reader_fault_notice_queued").length, 1);

      // Nothing the organizer wrote, nothing about the trip: not the message, not the trip title, not a session or trip id.
      assert.ok(!text.includes("secret hotel") && !text.includes("Ritz"), "no organizer text");
      assert.ok(!text.includes("Secret Title"), "no trip title");
      assert.ok(!text.includes(a.tripId) && !text.includes(a.sessionId) && !text.includes(a.chatId), "no trip, session or chat id");
      assert.ok(!text.includes("429 too many requests"), "not the runner's own detail either");

      // The same fault again, from the same session and from ANOTHER one, in the same hour: no second notice.
      await say(pool, a.chatId, "again", telegram, failing("RATE_LIMITED"), ops, allLines);
      await say(pool, b.chatId, "from the other interview", telegram, failing("RATE_LIMITED"), ops, allLines);
      assert.equal(opsMessages().length, 1, "at most one notice per task and reason per hour, whichever session failed");

      // A different reason is a different notice.
      await say(pool, b.chatId, "another", telegram, failing("TIMED_OUT"), ops, allLines);
      assert.equal(opsMessages().length, 2);
      assert.match(opsMessages()[1]!.text, /TIMED_OUT/);

      // An hour later the same reason may be reported again (the window is read from the database, so it
      // survives a relay restart): age the ledger rows and try again.
      await pool.query("UPDATE control_plane.notification_outbox SET created_at = now() - interval '2 hours' WHERE notification_type = 'operator_reader_fault'");
      await say(pool, a.chatId, "an hour on", telegram, failing("RATE_LIMITED"), ops, allLines);
      assert.equal(opsMessages().length, 3);

      // The ledger carries no trip: nothing in it can name one, and the outbox dispatcher (which sends only rows
      // with a trip) never picks it up.
      const rows = await ledger(pool);
      assert.ok(rows.every((r) => r.trip_id === null), "no trip on the row");
      assert.ok(!JSON.stringify(rows).includes("secret hotel") && !JSON.stringify(rows).includes("Secret Title"));
      assert.ok(!allLines.some((l) => l.includes("secret hotel")), "organizer text is never logged");
    });
  });

  test("it says 'out of credit' when the runner's own text was a credit limit - and says nothing of the text", async () => {
    await withTwoInterviews(async ({ pool, a }) => {
      await openAt(pool, a, "destination");
      const telegram = new Recorder();
      await say(pool, a.chatId, "x", telegram, failing("RATE_LIMITED", "Credit balance is too low"), { opsChatId: OPS_CHAT });
      const text = telegram.to(OPS_CHAT)[0]!.text;
      assert.match(text, /out of credit/i);
      assert.ok(!text.includes("Credit balance is too low"));
    });
  });

  test("no operator chat configured: nothing is sent, nothing fails, and the organizer is still told", async () => {
    await withTwoInterviews(async ({ pool, a }) => {
      await openAt(pool, a, "destination");
      const telegram = new Recorder();
      const turn = await say(pool, a.chatId, "x", telegram, failing("FAILED"));
      assert.equal(telegram.sent.length, 1, "only the organizer's message");
      assert.ok(telegram.sent[0]!.text.includes(uiString("readerDown", "en")));
      assert.equal((await ledger(pool)).length, 0);
      assert.equal(eventsNamed(turn, "interview.reader_fault_notice_queued").length, 0);
    });
  });

  test("an operator chat that refuses the message does not cost the organizer theirs, and is logged", async () => {
    await withTwoInterviews(async ({ pool, a }) => {
      await openAt(pool, a, "destination");
      const telegram = new Recorder();
      telegram.failFor = OPS_CHAT;
      const turn = await say(pool, a.chatId, "x", telegram, failing("FAILED"), { opsChatId: OPS_CHAT });
      assert.ok(telegram.to(a.chatId).at(-1)!.text.includes(uiString("readerDown", "en")), "the organizer is told regardless");
      assert.equal(eventsNamed(turn, "interview.reader_fault_notice_failed").length, 1, "the failed notice is said, not swallowed");
    });
  });

  test("the notice path is Telegram only: its code (comments aside) never touches WhatsApp", () => {
    const source = readFileSync(fileURLToPath(new URL("../src/reader-fault-notice.ts", import.meta.url)), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    assert.doesNotMatch(source, /whatsapp/i);
    assert.match(source, /deps\.telegram\.sendMessage/, "it sends through the Telegram client it was handed");
  });
});

// AC-10 kept this branch out of the reader-fault path. Slice 1 (x-interview-solo-and-backpacking.md, AC-5) then changed it on
// purpose: after Other, a reader that fails no longer blocks the person, their words are recorded as typed. What still holds
// from AC-10: this branch never says the reader is down and never queues an operator notice.
describe("AC-10: the otherPending branch is not the reader-fault path", { skip: SKIP ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  test("a failed review of a custom (Other) answer records the words as typed, and is not reported as a reader fault", async () => {
    await withTwoInterviews(async ({ pool, a }) => {
      await openAt(pool, a, "trip_type");
      await pool.query(
        "UPDATE control_plane.intake_sessions SET ui_state = ui_state || '{\"other_pending\":\"trip_type\"}'::jsonb WHERE telegram_chat_id = $1",
        [a.chatId],
      );
      const telegram = new Recorder();
      const lines: string[] = [];
      await applyDecision(
        { kind: "interview_text", chatId: a.chatId, sessionId: a.sessionId, text: "a round-the-world trip" } as never,
        { db: pool, telegram, connector: { pushInbound: () => true }, modelRunner: failing("RATE_LIMITED"), log: (l: string) => lines.push(l) } as never,
      );
      const recorded = (await answersForChat(pool, a.chatId))?.answers.trip_type as { kind?: string; other_text?: string } | undefined;
      assert.equal(recorded?.kind, "choice_other");
      assert.equal(recorded?.other_text, "a round-the-world trip");
      assert.ok(!telegram.to(a.chatId).some((m) => m.text === uiString("otherNeedsReview", "en")), "otherNeedsReview is no longer sent");
      assert.ok(!telegram.to(a.chatId).some((m) => m.text === uiString("readerDown", "en")), "not told the reader is down");
      assert.ok(!lines.some((l) => l.includes("reader_unavailable_told") || l.includes("reader_fault_notice")), "not a reader fault");
    });
  });
});
