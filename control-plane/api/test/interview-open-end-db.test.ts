/**
 * "No end date yet" through the real relay (docs/specs/sprint-10/x-backpacker-open-end.md, AC-1, AC-3, AC-5, AC-7, AC-8,
 * AC-9). A real database, the real burst path (`flushSettledInboundBursts`) and the real tap path (`applyDecision`),
 * with a reader that fails the way a runner fails (as a value), reads, or is not there at all.
 *
 * Every test seeds two interviews and asserts the other one was not touched, because a single-chat test passes just
 * as happily against code that ignores the chat id. Fixtures only: no trip here is a real one.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { applyMigrations } from "../src/migrations.js";
import { issueEnrollment } from "../src/enrollment.js";
import { conflictCallbackData, startFromDeepLink } from "../src/chat-router.js";
import { setFeatureSwitch } from "../src/feature-switches.js";
import {
  INTAKE_QUESTIONS,
  answersForChat,
  buildRecap,
  confirmIntakeForChat,
  getSessionForChat,
  markAwaitingMachine,
  queueInboundMessage,
} from "../src/interview.js";
import { advanceRouterOwnedQuestions, applyDecision, flushSettledInboundBursts } from "../src/relay/poller.js";
import { DEFAULT_STRINGS } from "../src/relay/dispatch.js";
import { setInterpretPath, type ProposedAnswer } from "../src/interpret.js";
import { gateDocumentProposals } from "../src/document-gate.js";
import { openConflict } from "../src/answer-provenance.js";
import { uiString } from "../src/intake-copy.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const SKIP = !testDatabaseUrl();
const dbOptions = { skip: SKIP ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false };
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const testId = (prefix: string) => `${prefix}_${randomBytes(16).toString("hex")}`;
const OPEN_TAP = "a:return_date:open";

interface Chat { chatId: string; sessionId: string; tripId: string }

async function seedInterview(pool: pg.Pool, chatId: string, opts: { switchOn: boolean }): Promise<Chat> {
  const userId = testId("user");
  const tripId = testId("trip");
  await pool.query("INSERT INTO control_plane.users(id, status, display_name) VALUES ($1, 'active', 'Owner')", [userId]);
  await pool.query("INSERT INTO control_plane.trips(id, slug, title, lifecycle_state) VALUES ($1, $2, $3, 'draft')", [
    tripId, tripId.replace(/_/g, "-"), "Fixture trip",
  ]);
  await pool.query(
    "INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1, $2, $3, 'owner', 'active')",
    [testId("memb"), tripId, userId],
  );
  const enrollment = await issueEnrollment(pool, userId, tripId, { enrollmentTtlSeconds: 3600 });
  assert.ok(enrollment.ok, "enrollment issued");
  // The session is started FIRST and the switch turned on after, so the snapshot in `ui_state` never carries it: this is
  // the session of a person who was already in the interview when the switch went on (AC-10).
  const started = await startFromDeepLink(pool, chatId, enrollment.token);
  assert.equal(started.kind, "started");
  if (opts.switchOn) {
    const set = await setFeatureSwitch(pool, { switch: "backpacker_trips", scope: "trip", trip: tripId, enabled: true });
    assert.ok(set.ok, JSON.stringify(set));
  }
  return { chatId, sessionId: started.kind === "started" ? started.sessionId : "", tripId };
}

async function withTwoInterviews(
  opts: { switchOn: boolean },
  fn: (fix: { pool: pg.Pool; a: Chat; b: Chat }) => Promise<void>,
): Promise<void> {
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
    const a = await seedInterview(pool, "850000001", opts);
    const b = await seedInterview(pool, "850000002", opts);
    await fn({ pool, a, b });
  } finally {
    await pool.end();
  }
}

const ROSTER_STAND_IN = { kind: "structured", schema_version: 3, data: [{ name: "x" }] };

/** Every required question answered but `leaveOpen`, which is then what the router is waiting for. A real departure day is held. */
async function openAt(pool: pg.Pool, chat: Chat, leaveOpen: string, language = "en"): Promise<void> {
  for (const q of INTAKE_QUESTIONS.filter((x) => x.required && x.id !== leaveOpen)) {
    const value = q.id === "travelers" ? ROSTER_STAND_IN
      : q.id === "departure_date" ? { kind: "text", schema_version: 3, text: "2027-03-01" }
      : q.type === "choice" ? { kind: "choice", schema_version: 3, option_id: q.options![0]!.id, other_text: null }
      : { kind: "text", schema_version: 3, text: "x" };
    await pool.query(
      `UPDATE control_plane.intake_sessions
          SET answers = answers || jsonb_build_object($2::text, $3::jsonb)
        WHERE telegram_chat_id = $1`,
      [chat.chatId, q.id, JSON.stringify(value)],
    );
  }
  await pool.query("UPDATE control_plane.intake_sessions SET language = $2 WHERE telegram_chat_id = $1", [chat.chatId, language]);
  await setInterpretPath(pool, chat.chatId, true);
  const view = await getSessionForChat(pool, chat.chatId);
  assert.ok(view.ok);
  assert.equal(view.view.nextQuestion?.id, leaveOpen, `the question the router is waiting for is ${leaveOpen}`);
}

async function hold(pool: pg.Pool, chatId: string, questionId: string, answer: unknown): Promise<void> {
  await pool.query(
    "UPDATE control_plane.intake_sessions SET answers = answers || jsonb_build_object($2::text, $3::jsonb) WHERE telegram_chat_id = $1",
    [chatId, questionId, JSON.stringify(answer)],
  );
}

interface Sent { chatId: string; text: string; buttons: string[] }
class Recorder {
  readonly sent: Sent[] = [];
  readonly edits: string[] = [];
  async sendMessage(p: { chatId: string; text: string; replyMarkup?: { inline_keyboard: { callback_data?: string }[][] } }) {
    const buttons = (p.replyMarkup?.inline_keyboard ?? []).flat().map((b) => b.callback_data ?? "");
    this.sent.push({ chatId: p.chatId, text: p.text, buttons });
    return { ok: true as const, messageId: String(this.sent.length) };
  }
  async editMessageText(p: { text?: string }) { this.edits.push(p.text ?? ""); return { ok: true as const }; }
  async sendChatAction() {}
  async answerCallbackQuery() {}
  async getChatInfo() { return null; }
  async getMe() { return { id: "7000000001", username: "T" }; }
  async getUpdates() { return []; }
  async deleteWebhookIfPresent() {}
  to(chatId: string) { return this.sent.filter((m) => m.chatId === chatId); }
}

type Failure = "RATE_LIMITED" | "FAILED" | "TIMED_OUT" | "UPSTREAM_ERROR" | "UNAUTHORIZED" | "NOT_CONFIGURED" | "BAD_OUTPUT";
const REASONS: Failure[] = ["RATE_LIMITED", "FAILED", "TIMED_OUT", "UPSTREAM_ERROR", "UNAUTHORIZED", "NOT_CONFIGURED", "BAD_OUTPUT"];

/** A runner that fails as a runner does: as a value. */
function failing(reason: Failure) {
  const prompts: string[] = [];
  return {
    prompts,
    describe: () => ({ provider: "claude", model: "m" }),
    async run(req: { prompt: string }) {
      prompts.push(req.prompt);
      return { ok: false as const, reason, detail: "", attempts: 1, ms: 1 };
    },
  };
}

/** A runner that reads and proposes exactly `proposal`, quoting `evidence`. */
function proposing(proposal: Record<string, unknown>) {
  const prompts: string[] = [];
  return {
    prompts,
    describe: () => ({ provider: "claude", model: "m" }),
    async run<T>(req: { prompt: string; parse: (raw: unknown) => T | null }) {
      prompts.push(req.prompt);
      const value = req.parse({ proposals: [proposal], unclear: [] });
      return value
        ? { ok: true as const, value, attempts: 1, ms: 1 }
        : { ok: false as const, reason: "BAD_OUTPUT" as const, attempts: 1, ms: 1 };
    },
  };
}

/** A runner that reads and finds nothing it can answer: the reader's own "unclear". */
function unclearReader() {
  const prompts: string[] = [];
  return {
    prompts,
    describe: () => ({ provider: "claude", model: "m" }),
    async run<T>(req: { prompt: string; parse: (raw: unknown) => T | null }) {
      prompts.push(req.prompt);
      const value = req.parse({ proposals: [], unclear: [{ questionId: "return_date", reason: "not clear" }] });
      return value
        ? { ok: true as const, value, attempts: 1, ms: 1 }
        : { ok: false as const, reason: "BAD_OUTPUT" as const, attempts: 1, ms: 1 };
    },
  };
}

let seq = 0;
/** One typed message through the real burst path. `modelRunner` undefined is "no runner configured". */
async function say(pool: pg.Pool, chatId: string, text: string, telegram: Recorder, modelRunner: unknown): Promise<string[]> {
  seq += 1;
  const lines: string[] = [];
  await queueInboundMessage(pool, chatId, { text, message_id: `oe${seq}` } as never);
  await flushSettledInboundBursts(
    { db: pool, telegram, connector: { pushInbound: () => true }, modelRunner, log: (l: string) => lines.push(l) } as never,
    (l: string) => lines.push(l),
    0,
  );
  return lines;
}

const depsFor = (pool: pg.Pool, telegram: Recorder) =>
  ({ db: pool, telegram, connector: { pushInbound: () => true }, log: () => {} }) as never;

async function ask(pool: pg.Pool, chatId: string, telegram: Recorder): Promise<void> {
  await markAwaitingMachine(pool, chatId);
  await advanceRouterOwnedQuestions(depsFor(pool, telegram), DEFAULT_STRINGS, () => {});
}

async function tap(pool: pg.Pool, chat: Chat, telegram: Recorder, data: string): Promise<void> {
  await applyDecision(
    { kind: "interview_callback", chatId: chat.chatId, callbackQueryId: "cq", data, sessionId: chat.sessionId, messageId: "1" } as never,
    depsFor(pool, telegram),
  );
}

async function returnOf(pool: pg.Pool, chatId: string) {
  return (await answersForChat(pool, chatId))?.answers.return_date;
}
const isOpen = (a: unknown): boolean => {
  const x = a as { kind?: string; option_id?: string } | undefined;
  return x?.kind === "choice" && x.option_id === "open";
};
const dayOf = (a: unknown): string | undefined => {
  const x = a as { kind?: string; text?: string } | undefined;
  return x?.kind === "text" ? x.text : undefined;
};
const lastMessage = (telegram: Recorder, chatId: string) => telegram.to(chatId).at(-1);

describe("AC-1: the button is drawn on every ask of the return question, only with the switch on", dbOptions, () => {
  test("first ask: one extra row whose callback is a:return_date:open; the other interview is not asked", async () => {
    await withTwoInterviews({ switchOn: true }, async ({ pool, a, b }) => {
      await openAt(pool, a, "return_date");
      await openAt(pool, b, "destination");
      const telegram = new Recorder();
      await ask(pool, a.chatId, telegram);
      const asked = telegram.to(a.chatId);
      assert.equal(asked.length, 1, JSON.stringify(telegram.sent));
      assert.deepEqual(asked[0]!.buttons, [OPEN_TAP], "the one row the return question gets");
      assert.equal(telegram.to(b.chatId).length, 0);
    });
  });

  test("re-ask after an unclear reading carries the button too", async () => {
    await withTwoInterviews({ switchOn: true }, async ({ pool, a }) => {
      await openAt(pool, a, "return_date");
      const telegram = new Recorder();
      await ask(pool, a.chatId, telegram);
      await say(pool, a.chatId, "don't know yet", telegram, unclearReader());
      const reply = lastMessage(telegram, a.chatId)!;
      assert.ok(reply.buttons.includes(OPEN_TAP), `the re-ask offers the choice: ${JSON.stringify(reply)}`);
      assert.equal(isOpen(await returnOf(pool, a.chatId)), false, "'don't know yet' is not an open-ended trip");
      assert.equal(await returnOf(pool, a.chatId), undefined);
    });
  });

  test("switch off: no button, and the question's words are the same as with it on", async () => {
    let off = "";
    await withTwoInterviews({ switchOn: false }, async ({ pool, a }) => {
      await openAt(pool, a, "return_date");
      const telegram = new Recorder();
      await ask(pool, a.chatId, telegram);
      assert.deepEqual(telegram.to(a.chatId)[0]!.buttons, []);
      off = telegram.to(a.chatId)[0]!.text;
    });
    await withTwoInterviews({ switchOn: true }, async ({ pool, a }) => {
      await openAt(pool, a, "return_date");
      const telegram = new Recorder();
      await ask(pool, a.chatId, telegram);
      assert.equal(telegram.to(a.chatId)[0]!.text, off, "only the keyboard differs");
    });
  });

  test("the tap records open, collapses the question to the recap label, and the interview moves on", async () => {
    await withTwoInterviews({ switchOn: true }, async ({ pool, a, b }) => {
      await openAt(pool, a, "return_date");
      await openAt(pool, b, "return_date");
      const telegram = new Recorder();
      await ask(pool, a.chatId, telegram);
      await tap(pool, a, telegram, OPEN_TAP);
      assert.ok(isOpen(await returnOf(pool, a.chatId)), "stored as the choice open");
      assert.equal(await returnOf(pool, b.chatId), undefined, "the other interview kept its question");
      assert.ok(telegram.edits.some((e) => e.includes(uiString("noEndDateYet", "en"))), `collapsed to the label: ${JSON.stringify(telegram.edits)}`);
      const view = await getSessionForChat(pool, a.chatId);
      assert.ok(view.ok);
      assert.notEqual(view.view.nextQuestion?.id, "return_date");
    });
  });

  test("a stale tap after the switch was turned off is refused, nothing is stored", async () => {
    await withTwoInterviews({ switchOn: true }, async ({ pool, a }) => {
      await openAt(pool, a, "return_date");
      const telegram = new Recorder();
      await ask(pool, a.chatId, telegram);
      await setFeatureSwitch(pool, { switch: "backpacker_trips", scope: "trip", trip: a.tripId, enabled: false });
      await tap(pool, a, telegram, OPEN_TAP);
      assert.equal(await returnOf(pool, a.chatId), undefined);
    });
  });
});

describe("AC-5: a typed phrase records open with the reader failing or absent", dbOptions, () => {
  test("every runner failure reason, and no runner at all: open is recorded, the reader is never asked, the next question is asked", async () => {
    for (const runner of [undefined, ...REASONS.map((r) => failing(r))]) {
      await withTwoInterviews({ switchOn: true }, async ({ pool, a, b }) => {
        await openAt(pool, a, "return_date");
        await openAt(pool, b, "return_date");
        const telegram = new Recorder();
        await ask(pool, a.chatId, telegram);
        await say(pool, a.chatId, "No end date yet.", telegram, runner);
        assert.ok(isOpen(await returnOf(pool, a.chatId)), `recorded (runner ${runner ? "failing" : "absent"})`);
        assert.equal(runner?.prompts.length ?? 0, 0, "the matcher is deterministic: the reader is not called");
        assert.equal(await returnOf(pool, b.chatId), undefined, "the other interview is untouched");
        assert.equal(telegram.to(b.chatId).length, 0);
        const view = await getSessionForChat(pool, a.chatId);
        assert.ok(view.ok);
        assert.notEqual(view.view.nextQuestion?.id, "return_date", "the interview moved on");
      });
    }
  });

  test("a working reader is not asked either, and Hebrew works the same", async () => {
    await withTwoInterviews({ switchOn: true }, async ({ pool, a }) => {
      await openAt(pool, a, "return_date", "he");
      const telegram = new Recorder();
      await ask(pool, a.chatId, telegram);
      const reader = unclearReader();
      await say(pool, a.chatId, "אין עדיין תאריך חזרה", telegram, reader);
      assert.ok(isOpen(await returnOf(pool, a.chatId)));
      assert.equal(reader.prompts.length, 0);
    });
  });

  test("'don't know yet' is not on the list: it is not recorded, and the re-ask shows the button", async () => {
    await withTwoInterviews({ switchOn: true }, async ({ pool, a }) => {
      await openAt(pool, a, "return_date");
      const telegram = new Recorder();
      await ask(pool, a.chatId, telegram);
      await say(pool, a.chatId, "not sure yet", telegram, failing("FAILED"));
      assert.equal(await returnOf(pool, a.chatId), undefined);
      const reply = lastMessage(telegram, a.chatId)!;
      assert.ok(reply.buttons.includes(OPEN_TAP), JSON.stringify(reply));
    });
  });

  test("switch off: the same phrase is not recorded", async () => {
    await withTwoInterviews({ switchOn: false }, async ({ pool, a }) => {
      await openAt(pool, a, "return_date");
      const telegram = new Recorder();
      await ask(pool, a.chatId, telegram);
      await say(pool, a.chatId, "no end date yet", telegram, failing("FAILED"));
      assert.equal(await returnOf(pool, a.chatId), undefined);
    });
  });

  test("another question on screen: the phrase answers nothing", async () => {
    await withTwoInterviews({ switchOn: true }, async ({ pool, a }) => {
      await openAt(pool, a, "destination");
      const telegram = new Recorder();
      await ask(pool, a.chatId, telegram);
      await say(pool, a.chatId, "no end date yet", telegram, failing("FAILED"));
      assert.equal(isOpen(await returnOf(pool, a.chatId)), false);
    });
  });
});

describe("AC-3: an open return is a settled answer", dbOptions, () => {
  test("confirmIntake accepts an intake whose return is open, and the stored version says open", async () => {
    await withTwoInterviews({ switchOn: true }, async ({ pool, a }) => {
      await openAt(pool, a, "return_date");
      const telegram = new Recorder();
      await ask(pool, a.chatId, telegram);
      await tap(pool, a, telegram, OPEN_TAP);
      const confirmed = await confirmIntakeForChat(pool, a.chatId);
      assert.ok(confirmed.ok, JSON.stringify(confirmed));
      const stored = await pool.query<{ data: Record<string, { kind: string; option_id?: string }> }>(
        "SELECT data FROM control_plane.intake_versions WHERE id = $1", [confirmed.intakeVersionId]);
      assert.equal(stored.rows[0]!.data.return_date!.kind, "choice");
      assert.equal(stored.rows[0]!.data.return_date!.option_id, "open");
      assert.equal(stored.rows[0]!.data.departure_date!.kind, "text", "the departure is kept as the day it was");
    });
  });

  test("an open answer stays satisfied when the switch is turned off later", async () => {
    await withTwoInterviews({ switchOn: true }, async ({ pool, a }) => {
      await openAt(pool, a, "return_date");
      const telegram = new Recorder();
      await ask(pool, a.chatId, telegram);
      await tap(pool, a, telegram, OPEN_TAP);
      await setFeatureSwitch(pool, { switch: "backpacker_trips", scope: "trip", trip: a.tripId, enabled: false });
      const confirmed = await confirmIntakeForChat(pool, a.chatId);
      assert.ok(confirmed.ok, JSON.stringify(confirmed));
    });
  });
});

describe("AC-7: open replaces a held day, and a day replaces open", dbOptions, () => {
  test("a held day is replaced by a tap", async () => {
    await withTwoInterviews({ switchOn: true }, async ({ pool, a, b }) => {
      await openAt(pool, a, "return_date");
      await openAt(pool, b, "return_date");
      await hold(pool, a.chatId, "return_date", { kind: "text", schema_version: 3, text: "2027-03-20" });
      await hold(pool, b.chatId, "return_date", { kind: "text", schema_version: 3, text: "2027-03-20" });
      const telegram = new Recorder();
      await tap(pool, a, telegram, OPEN_TAP);
      assert.ok(isOpen(await returnOf(pool, a.chatId)), "replaced");
      assert.equal(dayOf(await returnOf(pool, b.chatId)), "2027-03-20", "the other interview kept its day");
    });
  });

  test("a held day is replaced by a typed phrase while the return question is what the person last saw", async () => {
    await withTwoInterviews({ switchOn: true }, async ({ pool, a }) => {
      await openAt(pool, a, "return_date");
      const telegram = new Recorder();
      await ask(pool, a.chatId, telegram);
      // The card seeded a day after the question was drawn (or an earlier answer set it): the phrase still replaces it.
      await hold(pool, a.chatId, "return_date", { kind: "text", schema_version: 3, text: "2027-03-20" });
      await pool.query("UPDATE control_plane.intake_sessions SET ui_state = ui_state || '{\"last_prompt\":\"q:return_date\"}'::jsonb WHERE telegram_chat_id = $1", [a.chatId]);
      await say(pool, a.chatId, "open-ended", telegram, failing("FAILED"));
      assert.ok(isOpen(await returnOf(pool, a.chatId)), JSON.stringify(await returnOf(pool, a.chatId)));
    });
  });

  test("a day typed afterwards replaces open", async () => {
    await withTwoInterviews({ switchOn: true }, async ({ pool, a }) => {
      await openAt(pool, a, "return_date");
      const telegram = new Recorder();
      await ask(pool, a.chatId, telegram);
      await tap(pool, a, telegram, OPEN_TAP);
      assert.ok(isOpen(await returnOf(pool, a.chatId)));
      const reader = proposing({
        questionId: "return_date", value: { kind: "text", text: "2027-06-01" }, confidence: 0.95, evidence: "2027-06-01",
      });
      await say(pool, a.chatId, "actually I fly home on 2027-06-01", telegram, reader);
      assert.equal(dayOf(await returnOf(pool, a.chatId)), "2027-06-01", JSON.stringify(await returnOf(pool, a.chatId)));
    });
  });
});

describe("AC-8: a document never writes a day over a held open", dbOptions, () => {
  test("the gate keeps open and raises the disagreement, so the organizer decides", () => {
    const text = "Return flight XY 102 Fri 23 JUL 2027 13:30 Coast - Home";
    const proposal: ProposedAnswer = {
      questionId: "return_date",
      value: { kind: "text", text: "2027-07-23" },
      confidence: 0.95,
      evidence: "XY 102 Fri 23 JUL 2027 13:30",
      sourceMessageId: "",
    };
    const held = { return_date: { kind: "choice", schema_version: 3, option_id: "open", other_text: null } };
    const gated = gateDocumentProposals(
      [{ documentId: "doc-flights", text, payload: { proposals: [proposal], unclear: [] } as never }],
      { outstanding: [], answered: ["return_date"], held, questions: INTAKE_QUESTIONS },
    );
    assert.ok(!gated.decisions.accepted.some((x) => x.questionId === "return_date"), "never written over");
    assert.equal(gated.decisions.conflicts.length, 1, `the disagreement is raised, not dropped: ${JSON.stringify(gated.decisions)}`);
    assert.equal(gated.decisions.conflicts[0]!.proposal, proposal, "traceable to its own document");
    assert.deepEqual(gated.decisions.rejected.map((r) => r.reason), ["ALREADY_ANSWERED"]);
  });

  test("the organizer is asked in words, never with the stored option id, and 'Use' replaces open with the day", async () => {
    for (const language of ["en", "he"] as const) {
      await withTwoInterviews({ switchOn: true }, async ({ pool, a, b }) => {
        await openAt(pool, a, "return_date", language);
        await openAt(pool, b, "return_date", language);
        const open = { kind: "choice", schema_version: 3, option_id: "open", other_text: null };
        await hold(pool, a.chatId, "return_date", open);
        const documentId = testId("doc");
        await pool.query(
          `INSERT INTO control_plane.trip_documents(id, trip_id, content_digest, byte_size, mime, ingest_state) VALUES ($1, $2, $3, 10, 'application/pdf', 'unstored')`,
          [documentId, a.tripId, "sha256:" + "a".repeat(64)],
        );
        const { conflict } = await openConflict(pool, {
          tripId: a.tripId, questionId: "return_date", entryKey: "", path: "", held: open,
          incoming: { kind: "text", text: "2027-07-23" }, documentId,
        });
        const telegram = new Recorder();
        await markAwaitingMachine(pool, a.chatId);
        await advanceRouterOwnedQuestions(depsFor(pool, telegram), DEFAULT_STRINGS, () => {});
        const asked = telegram.to(a.chatId);
        assert.equal(asked.length, 1, JSON.stringify(telegram.sent));
        assert.ok(asked[0]!.text.includes(uiString("noEndDateYet", language)), `${language}: held shown in words: ${asked[0]!.text}`);
        assert.ok(!/\bopen\b/.test(asked[0]!.text), `${language}: the stored id is not shown: ${asked[0]!.text}`);
        assert.equal(telegram.to(b.chatId).length, 0);

        await tap(pool, a, telegram, conflictCallbackData(conflict.id, "replace"));
        assert.equal(dayOf(await returnOf(pool, a.chatId)), "2027-07-23", JSON.stringify(await returnOf(pool, a.chatId)));
      });
    }
  });
});

describe("AC-9: the recap reads 'No end date yet' and a correction can set open or replace it", dbOptions, () => {
  test("the recap line, English and Hebrew", async () => {
    await withTwoInterviews({ switchOn: true }, async ({ pool, a }) => {
      await openAt(pool, a, "return_date");
      await hold(pool, a.chatId, "return_date", { kind: "choice", schema_version: 3, option_id: "open", other_text: null });
      const held = (await answersForChat(pool, a.chatId))!.answers;
      const en = buildRecap(held, INTAKE_QUESTIONS, "en").find((e) => e.questionId === "return_date");
      const he = buildRecap(held, INTAKE_QUESTIONS, "he").find((e) => e.questionId === "return_date");
      assert.equal(en?.answerLabel, "No end date yet");
      assert.equal(he?.answerLabel, "אין עדיין תאריך חזרה");
    });
  });

  test("at the recap a correction proposing open replaces a held day, and a day replaces open again", async () => {
    await withTwoInterviews({ switchOn: true }, async ({ pool, a, b }) => {
      await openAt(pool, a, "return_date");
      await openAt(pool, b, "return_date");
      await hold(pool, a.chatId, "return_date", { kind: "text", schema_version: 3, text: "2027-03-20" });
      await hold(pool, b.chatId, "return_date", { kind: "text", schema_version: 3, text: "2027-03-20" });
      const telegram = new Recorder();

      const toOpen = proposing({
        questionId: "return_date", value: { kind: "choice", optionId: "open" }, confidence: 0.95, evidence: "no end date",
      });
      await say(pool, a.chatId, "change the return to no end date", telegram, toOpen);
      assert.ok(isOpen(await returnOf(pool, a.chatId)), JSON.stringify(await returnOf(pool, a.chatId)));
      assert.equal(dayOf(await returnOf(pool, b.chatId)), "2027-03-20", "the other interview kept its day");

      const toDay = proposing({
        questionId: "return_date", value: { kind: "text", text: "2027-04-02" }, confidence: 0.95, evidence: "2027-04-02",
      });
      await say(pool, a.chatId, "no wait, back on 2027-04-02", telegram, toDay);
      assert.equal(dayOf(await returnOf(pool, a.chatId)), "2027-04-02", JSON.stringify(await returnOf(pool, a.chatId)));
    });
  });

  test("with the switch off the reader's 'open' is refused: nothing is written", async () => {
    await withTwoInterviews({ switchOn: false }, async ({ pool, a }) => {
      await openAt(pool, a, "return_date");
      await hold(pool, a.chatId, "return_date", { kind: "text", schema_version: 3, text: "2027-03-20" });
      const telegram = new Recorder();
      const toOpen = proposing({
        questionId: "return_date", value: { kind: "choice", optionId: "open" }, confidence: 0.95, evidence: "no end date",
      });
      await say(pool, a.chatId, "change the return to no end date", telegram, toOpen);
      assert.equal(dayOf(await returnOf(pool, a.chatId)), "2027-03-20");
    });
  });
});
