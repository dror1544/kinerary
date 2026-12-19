import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { applyMigrations } from "../src/migrations.js";
import { signApprovalAction } from "../src/approval-action.js";
import { digestTelegramId, type VerifiedTelegramIdentity } from "../src/identity.js";
import { startSignup } from "../src/signup.js";
import { askText } from "../src/intake-copy.js";
import { INTAKE_QUESTIONS } from "../src/interview.js";
import { issueEnrollment } from "../src/enrollment.js";
import {
  answerCallbackData,
  CONFIRM_CALLBACK_DATA,
  KEEP_PLANNING_CALLBACK_DATA,
  otherCallbackData,
  skipCallbackData,
  startFromDeepLink,
} from "../src/chat-router.js";
import {
  answersForChat,
  claimFloor,
  finalizeMultiChoiceForChat,
  getSessionForChat,
  saveSuggestionsForChat,
  submitAnswerForChat,
  toggleMultiChoiceForChat,
} from "../src/interview.js";
import { submitArgsFor } from "../src/interpret.js";
import type { StructuredModelRunner } from "../src/model-runner.js";
import { dispatchUpdate, DEFAULT_STRINGS } from "../src/relay/dispatch.js";
import { applyDecision, startTripBotPoller,
  combineBurst,
  foldItineraryFromDocument,
  STEP_RETRY_MAX_ATTEMPTS,
  stepRetryDelayMs,
  suggestionConfirmedText,
} from "../src/relay/poller.js";
import { gateDocumentProposals } from "../src/document-gate.js";
import type { TelegramUpdate } from "../src/relay/normalize.js";
import type { WireMessageEvent } from "../src/relay/protocol.js";
import type { BotSelf, ChatInfo, SendResult, TelegramClient } from "../src/relay/telegram-api.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const databaseUrl = testDatabaseUrl();
const SKIP = !databaseUrl;
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));

function testId(prefix: string): string {
  return `${prefix}_${randomBytes(16).toString("hex")}`;
}

// ── Fakes ────────────────────────────────────────────────────────────────────

interface SentMessage {
  chatId: string;
  text: string;
  hasButtons: boolean;
  buttonData: string[];
}

/**
 * Records what the poller would have sent. Deliberately a recorder rather than
 * a mock with expectations: the assertions worth making are about what the
 * organizer ends up seeing, not about call order.
 */
class FakeTelegram implements TelegramClient {
  readonly sent: SentMessage[] = [];
  readonly answered: { callbackQueryId: string; text?: string }[] = [];
  webhookCleared = false;
  /** Queued getUpdates responses; each poll shifts one, then returns []. */
  queued: unknown[][] = [];
  polls = 0;

  async sendMessage(params: {
    chatId: string;
    text: string;
    replyMarkup?: { inline_keyboard: { text: string; callback_data: string }[][] };
  }): Promise<SendResult> {
    this.sent.push({
      chatId: params.chatId,
      text: params.text,
      hasButtons: Boolean(params.replyMarkup),
      buttonData: (params.replyMarkup?.inline_keyboard ?? []).flat().map((b) => b.callback_data),
    });
    return { ok: true, messageId: String(this.sent.length) };
  }
  /** Lets a test act at the exact moment the router edits a message. */
  onEdit: (() => Promise<void>) | null = null;
  /** Edits in order: what a message was turned into, and the buttons it kept. */
  readonly edited: { text: string; buttonData: string[] }[] = [];
  async editMessageText(params?: {
    text?: string;
    replyMarkup?: { inline_keyboard: { text: string; callback_data: string }[][] };
  }): Promise<SendResult> {
    this.edited.push({
      text: params?.text ?? "",
      buttonData: (params?.replyMarkup?.inline_keyboard ?? []).flat().map((b) => b.callback_data),
    });
    if (this.onEdit) await this.onEdit();
    return { ok: true };
  }
  async sendChatAction(): Promise<void> { /* no-op */ }
  async answerCallbackQuery(params: { callbackQueryId: string; text?: string }): Promise<void> {
    this.answered.push(params);
  }
  async getChatInfo(): Promise<ChatInfo | null> { return null; }
  async getMe(): Promise<BotSelf | null> { return { id: "7000000001", username: "KineraryTestBot" }; }
  async getUpdates(): Promise<unknown[]> {
    this.polls += 1;
    return this.queued.shift() ?? [];
  }
  async deleteWebhookIfPresent(): Promise<void> { this.webhookCleared = true; }

  get lastSent(): SentMessage | undefined { return this.sent[this.sent.length - 1]; }
}

class FakeConnector {
  readonly pushed: WireMessageEvent[] = [];
  constructor(private readonly deliver = true) {}
  pushInbound(event: WireMessageEvent): boolean {
    this.pushed.push(event);
    return this.deliver;
  }
}

interface Fixture {
  pool: pg.Pool;
  tripId: string;
  userId: string;
  telegram: FakeTelegram;
  connector: FakeConnector;
}

async function withFixture(fn: (fix: Fixture) => Promise<void>, deliver = true): Promise<void> {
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
    const userId = testId("user");
    const tripId = testId("trip");
    await pool.query(
      "INSERT INTO control_plane.users(id, status, display_name) VALUES ($1, 'active', 'Owner')",
      [userId],
    );
    await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state) VALUES ($1, $2, 'draft')", [
      tripId,
      tripId.replace(/_/g, "-"),
    ]);
    await pool.query(
      "INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1, $2, $3, 'owner', 'active')",
      [testId("memb"), tripId, userId],
    );
    await fn({ pool, tripId, userId, telegram: new FakeTelegram(), connector: new FakeConnector(deliver) });
  } finally {
    await pool.end();
  }
}

function tap(chatId: string, data: string): TelegramUpdate {
  return {
    update_id: 2,
    callback_query: {
      id: "cbq_1",
      data,
      from: { id: 777 },
      message: { message_id: 7, chat: { id: chatId, type: "private" } },
    },
  };
}

function msg(chatId: string, text: string): TelegramUpdate {
  return {
    update_id: 1,
    message: { message_id: 7, from: { id: 777, first_name: "Dror" }, chat: { id: chatId, type: "private" }, text },
  };
}

/** Runs one update all the way through: dispatch decides, applyDecision acts. */
async function turn(fix: Fixture, update: TelegramUpdate, modelRunner?: StructuredModelRunner): Promise<void> {
  const decision = await dispatchUpdate(fix.pool, update);
  await applyDecision(decision, { db: fix.pool, telegram: fix.telegram, connector: fix.connector, modelRunner });
}

/** Gets an interview going in `chatId` and returns its session id. */
async function beginInterview(fix: Fixture, chatId: string): Promise<string> {
  const issued = await issueEnrollment(fix.pool, fix.userId, fix.tripId, { enrollmentTtlSeconds: 3600 });
  assert.ok(issued.ok);
  const started = await startFromDeepLink(fix.pool, chatId, issued.token);
  assert.equal(started.kind, "started");
  return started.kind === "started" ? started.sessionId : "";
}

// ── What a tap owes the organizer ────────────────────────────────────────────

describe("a multi-select waits for Done", () => {
  test("ticking an option does not answer the question", { skip: SKIP }, async () => {
    // 2026-09-12, first organizer-run interview on the VM: "the first click
    // triggers the next question without waiting for finish button click".
    //
    // Every tick has to be WRITTEN — Telegram keeps no selection state, so the
    // ticks are redrawn from what we stored — and writing an answer is what
    // made the question answered. One tap, and the set the organizer was
    // halfway through choosing was final.
    await withFixture(async (fix) => {
      const chatId = "700100201";
      await beginInterview(fix, chatId);

      const first = await toggleMultiChoiceForChat(fix.pool, chatId, "dietary", "vegetarian");
      assert.ok(first.ok);
      assert.deepEqual(first.view.selections.dietary, ["vegetarian"], "the tick is remembered");
      assert.ok(
        first.view.optionalRemaining.some((q) => q.id === "dietary"),
        "still a question the interview has to come back to",
      );

      const second = await toggleMultiChoiceForChat(fix.pool, chatId, "dietary", "gluten_free");
      assert.ok(second.ok);
      assert.deepEqual(
        [...(second.view.selections.dietary ?? [])].sort(),
        ["gluten_free", "vegetarian"],
        "a multi-select answer is the whole set, not the last tap",
      );
      assert.ok(
        second.view.optionalRemaining.some((q) => q.id === "dietary"),
        "two taps, still not finished",
      );

      const done = await finalizeMultiChoiceForChat(fix.pool, chatId, "dietary");
      assert.ok(done.ok);
      assert.ok(
        !done.view.optionalRemaining.some((q) => q.id === "dietary"),
        "Done is what ends it",
      );
      assert.deepEqual(
        [...(done.view.selections.dietary ?? [])].sort(),
        ["gluten_free", "vegetarian"],
        "and the set survives finishing",
      );
    });
  });

  test("skipping mid-selection finishes it too, rather than leaving it open", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const chatId = "700100202";
      await beginInterview(fix, chatId);
      await toggleMultiChoiceForChat(fix.pool, chatId, "dietary", "vegan");
      await turn(fix, tap(chatId, skipCallbackData("dietary")));
      const after = await getSessionForChat(fix.pool, chatId);
      assert.ok(after.ok);
      assert.ok(
        !after.view.optionalRemaining.some((q) => q.id === "dietary"),
        "a skipped question does not come back because it was mid-tick",
      );
    });
  });
});

describe("a choice's Other button", () => {
  test("turns the next typed message into the literal custom answer", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const chatId = "700100204";
      await beginInterview(fix, chatId);

      await turn(fix, tap(chatId, otherCallbackData("trip_type")));
      const awaitingText = await getSessionForChat(fix.pool, chatId);
      assert.ok(awaitingText.ok);
      assert.equal(awaitingText.view.otherPending?.id, "trip_type");
      assert.equal(fix.telegram.edited.at(-1)?.buttonData.length, 0, "the choice keyboard is retired while typing");

      const reviewer: StructuredModelRunner = {
        async run(req) {
          const value = req.parse({
            proposals: [{
              questionId: "trip_type",
              value: { kind: "choice_other", otherText: "a reunion with the cousins" },
              confidence: 1,
              evidence: "a reunion with the cousins",
            }],
            unclear: [],
          });
          assert.ok(value, "the review proposal must satisfy the bounded interpreter schema");
          return { ok: true, value, attempts: 1, ms: 0 };
        },
      };
      // Not "extended family reunion": words that name one of the options are that option since the Other path resolves
      // them (AC-3, docs/specs/sprint-10/x-interview-solo-and-backpacking.md, relay-other-text-db.test.ts).
      await turn(fix, msg(chatId, "a reunion with the cousins"), reviewer);
      const answers = await answersForChat(fix.pool, chatId);
      assert.equal(answers?.answers.trip_type?.kind, "choice_other");
      assert.equal(answers?.answers.trip_type?.other_text, "a reunion with the cousins");
      const recorded = await getSessionForChat(fix.pool, chatId);
      assert.ok(recorded.ok);
      assert.equal(recorded.view.otherPending, null, "the custom-text state clears after it is recorded");
    });
  });
});

describe("a tap is always answered", () => {
  test("even when the scan takes the floor mid-send", { skip: SKIP }, async () => {
    // 2026-09-12: Skip on the last optional question recorded the skip and
    // collapsed the keyboard to "(דילגו)" — then silence, until the organizer
    // typed "לא" two minutes later and the recap appeared.
    //
    // The tap had the floor: `applyDecision` marks the machine as owing the
    // next message the moment an update arrives. What it did not have was the
    // floor by the time it spoke — the interpret path's scan runs every couple
    // of seconds and ends by handing the floor back whenever the question is
    // already on screen, and `claimFloor` failing was a bare `return false`.
    // `onEdit` reproduces it exactly: the scan's claim, while the keyboard
    // collapses.
    await withFixture(async (fix) => {
      const chatId = "700100203";
      await beginInterview(fix, chatId);
      fix.telegram.onEdit = async () => { await claimFloor(fix.pool, chatId); };

      const before = fix.telegram.sent.length;
      await turn(fix, tap(chatId, skipCallbackData("planning_help")));

      assert.ok(
        fix.telegram.sent.length > before,
        "the organizer tapped and the router owes them the next step",
      );
    });
  });
});

describe("the itinerary a document describes", () => {
  // `extract_itinerary` — the pass built to turn a plan document into a
  // day-by-day — has been unreachable from a chat interview since it was
  // written: it is a token-scoped MCP tool, and the interpret path has no agent
  // to call tools. The general extraction that DOES run answers the interview's
  // questions, and asking one prompt to do both is how a five-day Tokyo leg
  // came back with one day in it (2026-09-12).
  const dayOn = (date: string) => ({ date, items: [{ time: null, text: { he: "משהו", en: "Something" } }] });

  async function phasesFor(fix: Fixture, chatId: string) {
    const store = await answersForChat(fix.pool, chatId);
    const answer = store?.answers.phases;
    return answer?.kind === "structured" ? (answer.data as Record<string, unknown>[]) : [];
  }

  test("the router runs it itself, and the days land on the right phase", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const chatId = "700100301";
      await beginInterview(fix, chatId);
      await submitAnswerForChat(fix.pool, chatId, "phases", null, undefined, [
        { name: "Tokyo", start: "2026-09-19", end: "2026-09-21" },
        { name: "Kyoto", start: "2026-09-22", end: "2026-09-23" },
      ]);

      await foldItineraryFromDocument(
        {
          db: fix.pool, telegram: fix.telegram, connector: fix.connector,
          extractItinerary: async () => ({
            ok: true,
            warnings: [],
            venueLinksDeferred: [],
            phases: [
              { name: "Tokyo", phaseIndex: 0, days: [dayOn("2026-09-19"), dayOn("2026-09-20")], venues: [] },
              { name: "Kyoto", phaseIndex: 1, days: [dayOn("2026-09-22")], venues: [] },
            ],
          }),
        },
        { chatId, sessionId: "sess_test" },
        "Day 1: Tokyo. Day 2: Tokyo. Day 4: Kyoto.",
        () => {},
      );

      const phases = await phasesFor(fix, chatId);
      assert.equal((phases[0]?.days as unknown[])?.length, 2);
      assert.equal((phases[1]?.days as unknown[])?.length, 1);
    });
  });

  test("venues still owed a URL are parked, not dropped", { skip: SKIP }, async () => {
    // The MCP tool has always parked these; this path computed the same list
    // and discarded it. Since the agentless path is the default, no venue was
    // ever owed a link, the background drain had nothing to retry, and
    // enrich_config's back-fill correctly found nothing to fill (#113).
    await withFixture(async (fix) => {
      const chatId = "700100311";
      await beginInterview(fix, chatId);
      await submitAnswerForChat(fix.pool, chatId, "destination", "Japan");
      await submitAnswerForChat(fix.pool, chatId, "phases", null, undefined, [
        { name: "Tokyo", start: "2026-09-19", end: "2026-09-21" },
      ]);

      await foldItineraryFromDocument(
        {
          db: fix.pool, telegram: fix.telegram, connector: fix.connector,
          extractItinerary: async () => ({
            ok: true,
            warnings: [],
            venueLinksDeferred: ["Tokyo Skytree", "TeamLab Planets"],
            phases: [{ name: "Tokyo", phaseIndex: 0, days: [dayOn("2026-09-19")], venues: [] }],
          }),
        },
        { chatId, sessionId: "sess_test" },
        "Day 1: Skytree, then TeamLab Planets.",
        () => {},
      );

      const parked = await fix.pool.query<{ venue_name: string; url: string | null; source: string }>(
        "SELECT venue_name, url, source FROM control_plane.venue_links WHERE destination = $1 ORDER BY venue_name",
        ["japan"],
      );
      assert.deepEqual(parked.rows.map((r) => r.venue_name).sort(), ["teamlab planets", "tokyo skytree"]);
      for (const row of parked.rows) {
        assert.equal(row.url, null, "parked rows carry no URL yet — the drain fills them");
        assert.equal(row.source, "deferred");
      }
    });
  });

  test("a phase that already has an itinerary is left alone", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const chatId = "700100302";
      await beginInterview(fix, chatId);
      await submitAnswerForChat(fix.pool, chatId, "phases", null, undefined, [
        { name: "Tokyo", days: [dayOn("2026-09-19")] },
      ]);
      let called = false;

      await foldItineraryFromDocument(
        {
          db: fix.pool, telegram: fix.telegram, connector: fix.connector,
          extractItinerary: async () => { called = true; return { ok: true, warnings: [], venueLinksDeferred: [], phases: [] }; },
        },
        { chatId, sessionId: "sess_test" },
        "a document",
        () => {},
      );

      assert.equal(called, false, "nothing to do, so nothing is spent asking a model");
      const phases = await phasesFor(fix, chatId);
      assert.equal((phases[0]?.days as unknown[])?.length, 1);
    });
  });

  // Built in the background now, so the organizer can answer — and change the
  // stops — while it runs. Days filed against a list that has since changed
  // would land on the wrong phase, or undo the change.
  test("stops that changed while the plan was being built are not overwritten", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const chatId = "700100304";
      await beginInterview(fix, chatId);
      await submitAnswerForChat(fix.pool, chatId, "phases", null, undefined, [{ name: "Tokyo" }, { name: "Kyoto" }]);

      await foldItineraryFromDocument(
        {
          db: fix.pool, telegram: fix.telegram, connector: fix.connector,
          extractItinerary: async () => {
            await submitAnswerForChat(fix.pool, chatId, "phases", null, undefined, [{ name: "Osaka" }]);
            return {
              ok: true, warnings: [], venueLinksDeferred: [],
              phases: [{ name: "Tokyo", phaseIndex: 0, days: [dayOn("2026-09-19")], venues: [] }],
            };
          },
        },
        { chatId, sessionId: "sess_test" },
        "Day 1: Tokyo.",
        () => {},
      );

      assert.deepEqual(await phasesFor(fix, chatId), [{ name: "Osaka" }], "the organizer's change stands");
    });
  });

  test("an extraction that fails leaves the interview exactly as it was", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const chatId = "700100303";
      await beginInterview(fix, chatId);
      await submitAnswerForChat(fix.pool, chatId, "phases", null, undefined, [{ name: "Tokyo" }]);

      await foldItineraryFromDocument(
        {
          db: fix.pool, telegram: fix.telegram, connector: fix.connector,
          extractItinerary: async () => { throw new Error("the model is down"); },
        },
        { chatId, sessionId: "sess_test" },
        "a document",
        () => {},
      );

      const phases = await phasesFor(fix, chatId);
      assert.deepEqual(phases, [{ name: "Tokyo" }], "no days, no damage, no message to the organizer");
    });
  });
});

// ── The organizer flow ───────────────────────────────────────────────────────

describe("the organizer's first taps are recorded", () => {
  test("a deep link opens with the document offer, then the first question", { skip: SKIP }, async () => {
    // The whole point of the router owning /start. Hermes's gateway discards
    // every /start before an agent sees it, which is what made one-tap
    // onboarding structurally impossible.
    //
    // The opening message is the offer to read a document, not the first
    // question: asking someone to type a trip they already have written down
    // is the biggest waste of their patience the interview can commit, and
    // run 5 did exactly that.
    await withFixture(async (fix) => {
      const issued = await issueEnrollment(fix.pool, fix.userId, fix.tripId, { enrollmentTtlSeconds: 3600 });
      assert.ok(issued.ok);
      await turn(fix, msg("700100001", `/start ${issued.token}`));

      const offer = fix.telegram.lastSent;
      assert.ok(offer, "the organizer gets an immediate reply");
      assert.deepEqual(offer.buttonData, ["c:nodoc"], "one way past the offer, and no question yet");

      // Declining it starts the questions, tap-answerable as before.
      await turn(fix, tap("700100001", "c:nodoc"));
      const question = fix.telegram.lastSent;
      assert.ok(question?.hasButtons, "the first intake question is tap-answerable");
      assert.ok(
        // `trip_type` sets allowsOther, so its keyboard carries an Other button
        // alongside its options. The claim is that every button belongs to the
        // question that was asked — not that the question has no Other.
        question!.buttonData.every((d) => d.startsWith("a:trip_type:") || d === "o:trip_type"),
        `the buttons answer the question that was asked, got: ${question?.buttonData}`,
      );
    });
  });

  test("a tapped button is written to the session and the next question follows", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await beginInterview(fix, "700100002");
      await turn(fix, tap("700100002", answerCallbackData("trip_type", "family")));

      const session = await getSessionForChat(fix.pool, "700100002");
      assert.ok(session.ok);
      assert.equal(
        session.ok && session.view.nextQuestion?.id,
        "destination",
        "the answer landed, so the interview advanced",
      );

      // The tap is acknowledged — otherwise Telegram spins the button forever.
      assert.equal(fix.telegram.answered.length, 1);
      // What the organizer reads is `ask`, never the interviewer's field spec
      // in `prompt` — that spec carries examples and schema instructions, and
      // it was being read out verbatim in a live interview.
      assert.equal(
        fix.telegram.lastSent?.text,
        askText(INTAKE_QUESTIONS.find((q) => q.id === "destination")!),
      );
      assert.equal(fix.telegram.lastSent?.hasButtons, false, "a text question carries no keyboard");
    });
  });

  test("the answer is recorded against the chat's OWN session, never the payload's", { skip: SKIP }, async () => {
    // A forged or replayed callback_data claims only WHICH option was tapped.
    // Which session it lands in is resolved from the chat, inside the same
    // transaction that writes it.
    await withFixture(async (fix) => {
      await beginInterview(fix, "700100003");
      const stranger = "700100004";
      await turn(fix, tap(stranger, answerCallbackData("trip_type", "couple")));

      const victim = await getSessionForChat(fix.pool, "700100003");
      assert.ok(victim.ok);
      assert.equal(
        victim.ok && victim.view.nextQuestion?.id,
        "trip_type",
        "the untouched interview is still on its first question",
      );
      // An interview-shaped tap from a chat with no interview is stale, and is
      // dropped rather than answered — there is no session to narrate, and it
      // must not fall through to the approval path.
      assert.equal(fix.telegram.sent.length, 0);
    });
  });

  test("an unknown option is refused rather than recorded", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await beginInterview(fix, "700100005");
      await turn(fix, tap("700100005", answerCallbackData("trip_type", "spelunking")));

      const session = await getSessionForChat(fix.pool, "700100005");
      assert.equal(session.ok && session.view.nextQuestion?.id, "trip_type", "nothing was written");
      assert.ok(fix.telegram.answered[0]?.text, "the organizer is told, not left guessing");
    });
  });
});

// ── Written answers ──────────────────────────────────────────────────────────

describe("written answers say what is actually true", () => {
  test("typing while a CHOICE question is pending points at the buttons", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await beginInterview(fix, "700100010");
      await turn(fix, msg("700100010", "it's a family trip"));
      assert.equal(fix.telegram.lastSent?.text, DEFAULT_STRINGS.tapAnOption);
    });
  });

  test("answering a TEXT question in writing admits it cannot be recorded", { skip: SKIP }, async () => {
    // The organizer did exactly as asked — "Where are you going?" has no
    // buttons to tap. Telling them to tap one would be nonsense, and a cheerful
    // "got it!" for something nothing stored would be worse: they would only
    // find out at the recap.
    await withFixture(async (fix) => {
      await beginInterview(fix, "700100011");
      await turn(fix, tap("700100011", answerCallbackData("trip_type", "family")));
      await turn(fix, msg("700100011", "Japan"));

      assert.equal(fix.telegram.lastSent?.text, DEFAULT_STRINGS.writtenAnswerUnsupported);
      const session = await getSessionForChat(fix.pool, "700100011");
      assert.equal(
        session.ok && session.view.nextQuestion?.id,
        "destination",
        "nothing was silently recorded",
      );
    });
  });
});

// ── Confirmation ─────────────────────────────────────────────────────────────

describe("the confirm button is a real confirmation", () => {
  /** Answers every required question directly, leaving the session at the confirm step. */
  async function fillRequired(fix: Fixture, chatId: string): Promise<void> {
    const answers = {
      trip_type: { kind: "choice", option_id: "family", schema_version: 2, other_text: null },
      destination: { kind: "text", schema_version: 2, text: "Japan" },
      group_size: { kind: "choice", option_id: "3_to_5", schema_version: 2, other_text: null },
      trip_duration: { kind: "choice", option_id: "week", schema_version: 2, other_text: null },
      departure_date: { kind: "text", schema_version: 2, text: "2026-09-06" },
      return_date: { kind: "text", schema_version: 2, text: "2026-09-13" },
      travelers: { kind: "structured", schema_version: 2, data: [{ name: "Dror" }] },
      phases: { kind: "structured", schema_version: 2, data: [{ name: "Tokyo" }] },
      bot_name: { kind: "text", schema_version: 2, text: "Rio" },
      bot_gender: { kind: "choice", option_id: "neutral", schema_version: 2, other_text: null },
      bot_tone: { kind: "choice", option_id: "warm", schema_version: 2, other_text: null },
      organizer_identity: { kind: "text", schema_version: 2, text: "Dror" },
    };
    await fix.pool.query(
      "UPDATE control_plane.intake_sessions SET answers = $1, state = 'awaiting_confirmation' WHERE telegram_chat_id = $2",
      [JSON.stringify(answers), chatId],
    );
  }

  test("tapping Confirm creates the immutable intake version", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await beginInterview(fix, "700100020");
      await fillRequired(fix, "700100020");
      await turn(fix, tap("700100020", CONFIRM_CALLBACK_DATA));

      const versions = await fix.pool.query(
        "SELECT version FROM control_plane.intake_versions WHERE trip_id = $1",
        [fix.tripId],
      );
      assert.equal(versions.rowCount, 1, "a labelled button satisfies the literal-CONFIRM rule");
      const trip = await fix.pool.query("SELECT lifecycle_state FROM control_plane.trips WHERE id = $1", [
        fix.tripId,
      ]);
      assert.equal(trip.rows[0].lifecycle_state, "intake_confirmed");
    });
  });

  test("a double-tap confirms once and still reads as success", { skip: SKIP }, async () => {
    // The second tap arrives after the session is already confirmed. Locating
    // it must not exclude confirmed sessions, or a successful confirmation
    // would report NOT_FOUND back to the organizer.
    await withFixture(async (fix) => {
      await beginInterview(fix, "700100021");
      await fillRequired(fix, "700100021");
      await turn(fix, tap("700100021", CONFIRM_CALLBACK_DATA));
      const afterFirst = fix.telegram.lastSent?.text;

      await turn(fix, tap("700100021", CONFIRM_CALLBACK_DATA));

      const versions = await fix.pool.query(
        "SELECT version FROM control_plane.intake_versions WHERE trip_id = $1",
        [fix.tripId],
      );
      assert.equal(versions.rowCount, 1, "no duplicate version");
      assert.ok(afterFirst && afterFirst.length > 0 && !/wrong|couldn't/i.test(afterFirst));
    });
  });

  test("#543: repeat taps on Confirm, one after another, say the confirmation once and are not errors", { skip: SKIP }, async () => {
    // Pins behaviour that was already right (it passes on the tree before #543):
    // once the session is confirmed it is no longer a live interview, so
    // `dispatchUpdate` drops a later tap as a stale interview button.
    await withFixture(async (fix) => {
      await beginInterview(fix, "700100024");
      await fillRequired(fix, "700100024");
      await turn(fix, tap("700100024", CONFIRM_CALLBACK_DATA));
      await turn(fix, tap("700100024", CONFIRM_CALLBACK_DATA));
      await turn(fix, tap("700100024", CONFIRM_CALLBACK_DATA));

      const said = fix.telegram.sent.filter((m) => /everything|זהו, יש לי הכול/.test(m.text));
      assert.equal(said.length, 1, `the confirmation is sent once - sent: ${JSON.stringify(fix.telegram.sent.map((m) => m.text))}`);
      assert.equal(fix.telegram.sent.filter((m) => /couldn't|wrong/i.test(m.text)).length, 0, "and the repeat taps are not errors");
    });
  });

  test("#543: two Confirm taps handled at the same time say the confirmation once", { skip: SKIP }, async () => {
    // The case the sequential test cannot reach: both taps were dispatched while
    // the session was still live (two relay processes during a restart, a
    // redelivered callback). `confirmIntakeVia` answers the second as the
    // idempotent success it is - and the branch used to send the confirmation
    // message again on that answer. FAILS on the tree before #543 (two messages).
    await withFixture(async (fix) => {
      await beginInterview(fix, "700100025");
      await fillRequired(fix, "700100025");
      await Promise.all([
        turn(fix, tap("700100025", CONFIRM_CALLBACK_DATA)),
        turn(fix, tap("700100025", CONFIRM_CALLBACK_DATA)),
      ]);

      const said = fix.telegram.sent.filter((m) => /everything|זהו, יש לי הכול/.test(m.text));
      assert.equal(said.length, 1, `sent: ${JSON.stringify(fix.telegram.sent.map((m) => m.text))}`);
      const versions = await fix.pool.query("SELECT version FROM control_plane.intake_versions WHERE trip_id = $1", [fix.tripId]);
      assert.equal(versions.rowCount, 1, "and one intake version exists");
      assert.equal(fix.telegram.answered.length, 2, "both taps are answered, so neither button is left spinning");
    });
  });

  test("Confirm before the required questions are done refuses and says so", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await beginInterview(fix, "700100022");
      await turn(fix, tap("700100022", CONFIRM_CALLBACK_DATA));

      const versions = await fix.pool.query(
        "SELECT version FROM control_plane.intake_versions WHERE trip_id = $1",
        [fix.tripId],
      );
      assert.equal(versions.rowCount, 0);
      assert.match(fix.telegram.lastSent?.text ?? "", /still a few things/);
    });
  });

  test("Keep planning leaves the intake unconfirmed", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await beginInterview(fix, "700100023");
      await fillRequired(fix, "700100023");
      await turn(fix, tap("700100023", KEEP_PLANNING_CALLBACK_DATA));

      const versions = await fix.pool.query(
        "SELECT version FROM control_plane.intake_versions WHERE trip_id = $1",
        [fix.tripId],
      );
      assert.equal(versions.rowCount, 0);
      const trip = await fix.pool.query("SELECT lifecycle_state FROM control_plane.trips WHERE id = $1", [
        fix.tripId,
      ]);
      assert.notEqual(trip.rows[0].lifecycle_state, "intake_confirmed");
    });
  });
});

// ── Gateway hand-off ─────────────────────────────────────────────────────────

describe("turns handed to the gateway", () => {
  test("a bound chat's message reaches the gateway stamped with its profile", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await fix.pool.query(
        "INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, hermes_profile) VALUES ('tcb_' || md5(random()::text), $1, $2, $3)",
        ["700100030", fix.tripId, "companion-japan"],
      );
      await turn(fix, msg("700100030", "what time is our flight?"));

      assert.equal(fix.connector.pushed.length, 1);
      assert.equal(fix.connector.pushed[0]?.source.profile, "companion-japan");
      assert.equal(fix.telegram.sent.length, 0, "a routed turn is answered by the agent, not by us");
    });
  });

  test("a turn the gateway cannot take is admitted, not silently dropped", { skip: SKIP }, async () => {
    // Nothing queues. Staying silent would leave the organizer waiting on an
    // answer that is never coming.
    await withFixture(async (fix) => {
      await fix.pool.query(
        "INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, hermes_profile) VALUES ('tcb_' || md5(random()::text), $1, $2, $3)",
        ["700100031", fix.tripId, "companion-japan"],
      );
      await turn(fix, msg("700100031", "are we there yet?"));
      assert.equal(fix.telegram.lastSent?.text, DEFAULT_STRINGS.gatewayUnavailable);
    }, /* deliver */ false);
  });
});

// ── The loop ─────────────────────────────────────────────────────────────────

describe("the poll loop", () => {
  test("clears a webhook, subscribes to both update types, and advances its offset", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const issued = await issueEnrollment(fix.pool, fix.userId, fix.tripId, { enrollmentTtlSeconds: 3600 });
      assert.ok(issued.ok);
      fix.telegram.queued = [[msg("700100040", `/start ${issued.token}`)]];

      const stop = startTripBotPoller(
        { db: fix.pool, telegram: fix.telegram, connector: fix.connector },
        { longPollSeconds: 0, maxBackoffMs: 10 },
      );
      // Let the loop drain the queued batch and settle into backoff.
      await new Promise((resolve) => setTimeout(resolve, 300));
      stop();

      assert.equal(fix.telegram.webhookCleared, true, "getUpdates fails while a webhook is registered");
      assert.ok(fix.telegram.sent.length >= 1, "the queued update was actually dispatched");
      assert.ok(fix.telegram.lastSent?.hasButtons);
    });
  });

  test("the group judge reaches the router through the poll loop: a judged-yes group message is pushed to the companion, marked", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await fix.pool.query(
        "INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, hermes_profile) VALUES ('tcb_' || md5(random()::text), $1, $2, $3)",
        ["-1700100050", fix.tripId, "companion-japan"],
      );
      await fix.pool.query("UPDATE control_plane.trips SET assistant_names = $2 WHERE id = $1", [fix.tripId, ["Rio"]]);
      const asked: string[] = [];
      const groupJudge = {
        model: () => "fake/judge",
        judge: async (input: { text: string }) => {
          asked.push(input.text);
          return { kind: "yes" as const, confidence: 0.9, ms: 120, model: "fake/judge" };
        },
      };
      fix.telegram.queued = [[{
        update_id: 9,
        message: { message_id: 3, from: { id: 777, first_name: "Dror" }, chat: { id: "-1700100050", type: "supergroup" }, text: "what time is check-in?" },
      }]];
      const stop = startTripBotPoller(
        { db: fix.pool, telegram: fix.telegram, connector: fix.connector, groupJudge },
        { longPollSeconds: 0, maxBackoffMs: 10 },
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      stop();
      assert.deepEqual(asked, ["what time is check-in?"]);
      assert.equal(fix.connector.pushed.length, 1);
      assert.match(fix.connector.pushed[0]!.text, /not addressed to you by name/);
      assert.ok(fix.connector.pushed[0]!.text.endsWith("what time is check-in?"));
    });
  });

  test("a poisoned update cannot wedge the loop behind it", { skip: SKIP }, async () => {
    // The offset advances BEFORE handling. Telegram redelivers everything at or
    // after the offset until it moves, so an update that throws every time
    // would otherwise silence the bot permanently.
    await withFixture(async (fix) => {
      const exploding = { update_id: 5, message: { chat: { get id() { throw new Error("boom"); } } } };
      fix.telegram.queued = [[exploding], [msg("700100041", "hello?")]];

      const stop = startTripBotPoller(
        { db: fix.pool, telegram: fix.telegram, connector: fix.connector },
        { longPollSeconds: 0, maxBackoffMs: 10 },
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      stop();

      assert.equal(
        fix.telegram.lastSent?.text,
        DEFAULT_STRINGS.unbound,
        "the update after the poisoned one was still processed",
      );
    });
  });
});

// ── Subsuming the signup poller ──────────────────────────────────────────────

describe("when the trip bot IS the signup bot", () => {
  // Telegram hands each update to exactly one getUpdates caller and answers a
  // second concurrent one with 409, so when the two bots are one bot this loop
  // has to carry the approval callbacks too rather than run beside
  // telegram-poller.ts. server.ts stands its own poller down on the same
  // comparison of resolved tokens.

  const APPROVAL_CONFIG = {
    superAdminSubjectDigest: "sha256:" + "0".repeat(64),
    actionSecret: "test-action-secret",
    actionTtlSeconds: 3600,
    messagingAdapter: "fake",
    signupRateLimitCooldownSeconds: 3600,
  };

  /** An approval-shaped callback: no interview session in this chat. */
  function approvalTap(data: string): TelegramUpdate {
    return {
      update_id: 3,
      callback_query: { id: "cbq_appr", data, from: { id: 391627336 } },
    };
  }

  test("an approval callback is answered when the config is present", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const decision = await dispatchUpdate(fix.pool, approvalTap("not-a-real-signed-token"));
      assert.equal(decision.kind, "approval_callback");

      await applyDecision(decision, {
        db: fix.pool,
        telegram: fix.telegram,
        connector: fix.connector,
        approvals: { config: APPROVAL_CONFIG },
      });

      // The tap is always answered, even on refusal — otherwise Telegram spins
      // the button forever and the admin cannot tell refusal from a hang.
      assert.equal(fix.telegram.answered.length, 1);
      assert.equal(fix.telegram.answered[0]?.text, "Could not process this action");
    });
  });

  describe("every approval outcome leaves one info line (#37)", () => {
    // Before, only the error outcome was logged, so "the admin tapped Approve
    // and nothing happened" and "nobody tapped" looked the same in the log.
    const ADMIN_TELEGRAM_ID = 391627336;
    const config = { ...APPROVAL_CONFIG, superAdminSubjectDigest: digestTelegramId(String(ADMIN_TELEGRAM_ID)) };
    const noNotification = { async sendApprovalRequest() {}, async sendMessage() {} };

    async function pendingRequest(fix: Fixture): Promise<string> {
      const organizer: VerifiedTelegramIdentity = {
        provider: "telegram", providerSubjectDigest: digestTelegramId("200000777"),
        providerSubjectId: "200000777", displayName: "Applicant",
      };
      const started = await startSignup(fix.pool, organizer, "Japan 2026", config, noNotification);
      assert.equal(started.status, "awaiting_approval");
      return (started as { requestId: string }).requestId;
    }

    async function tapAndCollect(fix: Fixture, data: string): Promise<string[]> {
      const lines: string[] = [];
      const decision = await dispatchUpdate(fix.pool, approvalTap(data));
      assert.equal(decision.kind, "approval_callback");
      await applyDecision(decision, {
        db: fix.pool, telegram: fix.telegram, connector: fix.connector, approvals: { config }, log: (l) => lines.push(l),
      });
      return lines;
    }

    const processed = (lines: string[]) =>
      lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((e) => e.event === "trip_bot.approval_processed");

    test("approved, rejected and already_decided each log one info line carrying the outcome", { skip: SKIP }, async () => {
      await withFixture(async (fix) => {
        const approveId = await pendingRequest(fix);
        const approve = signApprovalAction(approveId, "approve", config.actionSecret).token;
        const first = processed(await tapAndCollect(fix, approve));
        assert.equal(first.length, 1);
        assert.equal(first[0]!.level, "info");
        assert.equal(first[0]!.outcome, "approved");

        // The same tap again: the request is decided, and the log says so.
        const replay = processed(await tapAndCollect(fix, approve));
        assert.equal(replay.length, 1);
        assert.equal(replay[0]!.outcome, "already_decided");
        assert.equal(replay[0]!.level, "info");
      });
      await withFixture(async (fix) => {
        const rejectId = await pendingRequest(fix);
        const reject = signApprovalAction(rejectId, "reject", config.actionSecret).token;
        const lines = await tapAndCollect(fix, reject);
        const rejected = processed(lines);
        assert.equal(rejected.length, 1);
        assert.equal(rejected[0]!.outcome, "rejected");
        assert.equal(rejected[0]!.level, "info");
        // No identifier of the request, the sender or the applicant in the line.
        assert.ok(!lines.join("").includes(rejectId));
        assert.ok(!lines.join("").includes(String(ADMIN_TELEGRAM_ID)));
        assert.ok(!lines.join("").includes("200000777"));
        assert.ok(!lines.join("").includes(reject));
      });
    });

    test("the error outcome keeps its safe_error_code and is still one line", { skip: SKIP }, async () => {
      await withFixture(async (fix) => {
        const lines = await tapAndCollect(fix, "not-a-real-signed-token");
        const errors = processed(lines);
        assert.equal(errors.length, 1);
        assert.equal(errors[0]!.outcome, "error");
        assert.equal(errors[0]!.safe_error_code, "INVALID_SIGNATURE");
        assert.equal(lines.length, 1, "no second line for the same tap");
      });
    });
  });

  test("without the config the callback is dropped, not acted on", { skip: SKIP }, async () => {
    // The tokens are different, so this update cannot be ours. Acting on it
    // would mean deciding an approval this process was never configured for.
    await withFixture(async (fix) => {
      const decision = await dispatchUpdate(fix.pool, approvalTap("not-a-real-signed-token"));
      await applyDecision(decision, {
        db: fix.pool,
        telegram: fix.telegram,
        connector: fix.connector,
      });
      assert.equal(fix.telegram.answered.length, 0);
      assert.equal(fix.telegram.sent.length, 0);
    });
  });

  test("an interview tap is never mistaken for an approval", { skip: SKIP }, async () => {
    // The two share one update stream now, so the branch that tells them apart
    // is load-bearing: an interview button must reach the interview even with
    // approval handling configured.
    await withFixture(async (fix) => {
      await beginInterview(fix, "700100050");
      const decision = await dispatchUpdate(
        fix.pool,
        tap("700100050", answerCallbackData("trip_type", "family")),
      );
      assert.equal(decision.kind, "interview_callback");

      await applyDecision(decision, {
        db: fix.pool,
        telegram: fix.telegram,
        connector: fix.connector,
        approvals: { config: APPROVAL_CONFIG },
      });

      const session = await getSessionForChat(fix.pool, "700100050");
      assert.equal(session.ok && session.view.nextQuestion?.id, "destination");
    });
  });
});

describe("combining a burst of messages into one turn", () => {
  // The pure part of flushSettledInboundBursts: what several inbound events
  // become when the organizer sends them in one go. Extracted so the shape can
  // be asserted without a database, a socket or a settle window.
  const ev = (text: string, files: string[] = []): WireMessageEvent => ({
    text,
    message_type: files.length ? "document" : "text",
    source: {
      platform: "telegram", chat_id: "391627336", chat_type: "dm", chat_name: null,
      user_id: "77", user_name: "Dror", thread_id: null, chat_topic: null, profile: "trip-intake",
    },
    ...(files.length
      ? {
          media_urls: files.map((f) => `http://127.0.0.1:4312/relay/media/${f}`),
          media: files.map((f) => ({ kind: "document" as const, mime: "text/markdown", size: 10, filename: `${f}.md` })),
        }
      : {}),
  });

  test("every uploaded file survives, in the order they were sent", () => {
    // 2026-09-07, live: the organizer uploaded five files describing their
    // trip. The combiner kept the media of the LAST event that had any and
    // discarded the rest, so the agent received one document and answered about
    // one document. From the organizer's side it read as the assistant
    // ignoring four files it had visibly accepted.
    const combined = combineBurst([
      ev("here is the plan", ["aaa"]),
      ev("", ["bbb"]),
      ev("", ["ccc"]),
      ev("and the flights", ["ddd"]),
      ev("", ["eee"]),
    ]);
    assert.equal(combined?.media_urls?.length, 5, "all five files reach the agent");
    assert.equal(combined?.media?.length, 5);
    assert.match(combined!.media_urls![0]!, /aaa$/, "and in upload order");
    assert.match(combined!.media_urls![4]!, /eee$/);
  });

  test("text from every message is kept, blank ones skipped", () => {
    const combined = combineBurst([ev("first"), ev(""), ev("second")]);
    assert.equal(combined?.text, "first\nsecond");
  });

  test("a burst with no files carries no media keys at all", () => {
    const combined = combineBurst([ev("just talking"), ev("more")]);
    assert.equal(combined?.media_urls, undefined);
    assert.equal(combined?.media, undefined);
  });

  test("a mix of files and plain messages keeps both", () => {
    const combined = combineBurst([ev("look at this", ["aaa"]), ev("what do you think?")]);
    assert.equal(combined?.media_urls?.length, 1);
    assert.equal(combined?.text, "look at this\nwhat do you think?");
  });

  test("an empty burst combines to nothing", () => {
    assert.equal(combineBurst([]), null);
  });

  test("the combined event keeps the LAST message's identity", () => {
    // message_id and reply context come from the most recent message: that is
    // the one the organizer is actually looking at.
    const combined = combineBurst([ev("older"), ev("newest", ["zzz"])]);
    assert.equal(combined?.source.chat_id, "391627336");
    assert.equal(combined?.message_type, "document");
  });
});

describe("#225 item 7: a confirmed reading's edit fits Telegram's limit, whatever the label is made of", () => {
  const destination = INTAKE_QUESTIONS.find((q) => q.id === "destination")!;
  const wellFormed = (s: string) => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

  test("an emoji-only label (two UTF-16 units each) stays under 4096 units and cuts on whole characters", () => {
    // 3000 emoji: counted in code points that is exactly the old 3000 budget,
    // and 6000 units on the wire - which Telegram refuses, for the whole edit.
    const label = "🎌".repeat(3000);
    for (const language of ["en", "he"] as const) {
      const text = suggestionConfirmedText(destination, label, language);
      assert.ok(text.length <= 4096, `${text.length} UTF-16 units`);
      assert.ok(wellFormed(text), "no half of a surrogate pair");
      assert.ok(text.startsWith(askText(destination, language)), "the question still leads");
      assert.ok(text.includes("✅ 🎌"), "and the reading follows");
    }
  });

  test("round 2 (R7c): an astral character straddling the 3000-unit boundary (an ODD offset) is left out whole, not split", () => {
    // One BMP character first puts every emoji on an odd offset, so unit 3000 is
    // the high half of one: a plain .slice(0, 3000) leaves a lone surrogate.
    const label = `a${"🎌".repeat(2000)}`;
    const text = suggestionConfirmedText(destination, label, "en");
    assert.ok(wellFormed(text), "no half of a surrogate pair");
    assert.ok(text.endsWith("🎌"), "the cut ends on a whole character");
    assert.ok(text.length <= 4096, String(text.length));
  });

  test("an ordinary label is shown whole", () => {
    assert.equal(suggestionConfirmedText(destination, "Japan", "en"), `${askText(destination, "en")}\n\n✅ Japan`);
    assert.equal(suggestionConfirmedText(destination, null, "en"), `${askText(destination, "en")}\n\n✅ `);
  });
});

describe("#225 item 9 (round 2, R7b): the step backoff, pinned", () => {
  test("2 s, doubling, capped at 60 s: 2, 4, 8, 16, 32, 60, 60 - and 8 failures in a row end it", () => {
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map(stepRetryDelayMs), [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]);
    assert.equal(STEP_RETRY_MAX_ATTEMPTS, 8);
    // What that adds up to before the step is left to the organizer: the waits
    // between 8 attempts (the round-2 figure for the relay-restart guard).
    const waited = [1, 2, 3, 4, 5, 6, 7].reduce((sum, n) => sum + stepRetryDelayMs(n), 0);
    assert.equal(waited, 182_000);
  });
});

describe("a document's unsure reading is asked about, not lost", () => {
  const text = (value: string) => {
    const args = submitArgsFor({ kind: "text", text: value });
    return { optionId: args.optionId, ...(args.otherText !== undefined ? { otherText: args.otherText } : {}) };
  };
  const destination = INTAKE_QUESTIONS.find((q) => q.id === "destination")!;

  /** An interview whose document suggested a destination, walked up to that question. */
  async function toDestination(fix: Fixture, chatId: string): Promise<void> {
    await beginInterview(fix, chatId);
    await saveSuggestionsForChat(fix.pool, chatId, { destination: text("Japan") });
    await turn(fix, tap(chatId, answerCallbackData("trip_type", "family")));
  }

  test("the question arrives with the reading, and Yes records it", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const chatId = "700100401";
      await toDestination(fix, chatId);
      const asked = fix.telegram.lastSent;
      assert.ok(asked?.text.startsWith(askText(destination)), `the question itself leads — got: ${asked?.text}`);
      assert.ok(asked?.text.includes("Japan"), "and the reading is shown");
      assert.deepEqual(asked?.buttonData, ["y:destination", "x:destination"]);

      await turn(fix, tap(chatId, "y:destination"));
      const store = await answersForChat(fix.pool, chatId);
      assert.ok(JSON.stringify(store?.answers.destination).includes("Japan"), "Yes wrote the answer");
      const after = await getSessionForChat(fix.pool, chatId);
      assert.ok(after.ok);
      assert.equal(after.ok && after.view.suggestions.destination, undefined, "nothing is left to ask about it");
      assert.notEqual(after.ok && after.view.nextQuestion?.id, "destination", "and the interview moved on");
      assert.ok(fix.telegram.edited.at(-1)?.text.includes("✅"), "the tapped message says what was recorded");
    });
  });

  // #339. A document's unsure reading of phases / travelers, when those are
  // already held, used to be stored as the reading alone — and Yes wrote it
  // wholesale over the held answer. Gate and storage are the poller's own
  // (`gateDocumentProposals`, `submitArgsFor`, `saveSuggestionsForChat`); the
  // tap is the real one.
  describe("held phases and travellers survive a Yes (#339)", () => {
    const STOPS = ["Tokyo", "Hakone", "Kyoto", "Osaka"].map((name) => ({ name }));
    const PEOPLE = [{ name: "Dana Levi" }, { name: "Omri Levi", age: 12 }, { name: "Yael Levi" }];
    const DOCUMENT = "Tokyo 2026-10-01 to 2026-10-04\nNagoya\nNoa Levi";

    /** What the poller does with a document read: gate against the held answers, keep what is unsure. */
    async function readUnsure(fix: Fixture, chatId: string, proposals: { questionId: string; data: unknown[]; evidence: string }[]) {
      const store = await answersForChat(fix.pool, chatId);
      assert.ok(store);
      const gated = gateDocumentProposals(
        [{
          documentId: "doc1",
          text: DOCUMENT,
          payload: {
            proposals: proposals.map((p) => ({
              questionId: p.questionId,
              value: { kind: "structured" as const, data: p.data },
              confidence: 0.3,
              evidence: p.evidence,
              sourceMessageId: "",
            })),
            unclear: [],
          } as never,
        }],
        { outstanding: [], answered: Object.keys(store.answers), held: store.answers },
      );
      const suggestions: Record<string, ReturnType<typeof submitArgsFor>> = {};
      for (const s of gated.decisions.suggested) suggestions[s.questionId] = submitArgsFor(s.proposal.value);
      if (Object.keys(suggestions).length > 0) await saveSuggestionsForChat(fix.pool, chatId, suggestions as never);
      return gated.decisions;
    }

    async function begin(fix: Fixture, chatId: string): Promise<void> {
      await beginInterview(fix, chatId);
      assert.ok((await submitAnswerForChat(fix.pool, chatId, "phases", null, undefined, STOPS)).ok);
      assert.ok((await submitAnswerForChat(fix.pool, chatId, "travelers", null, undefined, PEOPLE)).ok);
    }

    const namesOf = (answer: unknown) => ((answer as { data: { name: string }[] }).data).map((e) => e.name).sort();

    test("a reading that fills a date: Yes keeps all four stops and adds the date", { skip: SKIP }, async () => {
      await withFixture(async (fix) => {
        const chatId = "700100411";
        await begin(fix, chatId);
        const decisions = await readUnsure(fix, chatId, [
          { questionId: "phases", data: [{ name: "Tokyo", start: "2026-10-01", end: "2026-10-04" }], evidence: "Tokyo 2026-10-01 to 2026-10-04" },
        ]);
        assert.equal(decisions.suggested.length, 1, "the reading adds a date, so it is offered");

        await turn(fix, tap(chatId, "y:phases"));
        const store = await answersForChat(fix.pool, chatId);
        assert.deepEqual(namesOf(store?.answers.phases), ["Hakone", "Kyoto", "Osaka", "Tokyo"]);
        const tokyo = ((store?.answers.phases as { data: Record<string, unknown>[] }).data).find((e) => e.name === "Tokyo");
        assert.equal(tokyo?.start, "2026-10-01");
        assert.deepEqual(namesOf(store?.answers.travelers), ["Dana Levi", "Omri Levi", "Yael Levi"], "the other held answer is untouched");
      });
    });

    test("a reading naming only Tokyo adds nothing: nothing is offered, so there is nothing to tap", { skip: SKIP }, async () => {
      await withFixture(async (fix) => {
        const chatId = "700100412";
        await begin(fix, chatId);
        const decisions = await readUnsure(fix, chatId, [{ questionId: "phases", data: [{ name: "Tokyo" }], evidence: "Tokyo 2026-10-01" }]);
        assert.deepEqual(decisions.suggested, []);
        const view = await getSessionForChat(fix.pool, chatId);
        assert.deepEqual(view.ok && view.view.suggestions, {});

        await turn(fix, tap(chatId, "y:phases"));
        const store = await answersForChat(fix.pool, chatId);
        assert.deepEqual(namesOf(store?.answers.phases), ["Hakone", "Kyoto", "Osaka", "Tokyo"], "a stale tap changes nothing");
      });
    });

    test("a reading that adds a stop and a traveller: Yes records the union of each", { skip: SKIP }, async () => {
      await withFixture(async (fix) => {
        const chatId = "700100413";
        await begin(fix, chatId);
        await readUnsure(fix, chatId, [
          { questionId: "phases", data: [{ name: "Nagoya" }], evidence: "Nagoya" },
          { questionId: "travelers", data: [{ name: "Noa Levi" }], evidence: "Noa Levi" },
        ]);

        await turn(fix, tap(chatId, "y:phases"));
        await turn(fix, tap(chatId, "y:travelers"));
        const store = await answersForChat(fix.pool, chatId);
        assert.deepEqual(namesOf(store?.answers.phases), ["Hakone", "Kyoto", "Nagoya", "Osaka", "Tokyo"]);
        assert.deepEqual(namesOf(store?.answers.travelers), ["Dana Levi", "Noa Levi", "Omri Levi", "Yael Levi"]);
      });
    });
  });

  test("No turns the same message into the plain question, and sends nothing on top of it", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const chatId = "700100402";
      await toDestination(fix, chatId);
      const sentBefore = fix.telegram.sent.length;

      await turn(fix, tap(chatId, "x:destination"));

      assert.equal(fix.telegram.edited.at(-1)?.text, askText(destination));
      assert.equal(fix.telegram.sent.length, sentBefore);
      const after = await getSessionForChat(fix.pool, chatId);
      assert.equal(after.ok && after.view.nextQuestion?.id, "destination", "still the question to answer");
      assert.equal(after.ok && after.view.suggestions.destination, undefined);
      const store = await answersForChat(fix.pool, chatId);
      assert.equal(store?.answers.destination, undefined, "and nothing was recorded");
    });
  });

  test("answering it any other way drops the reading, and a stale Yes records nothing", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const chatId = "700100403";
      await toDestination(fix, chatId);
      const typed = text("Italy");
      await submitAnswerForChat(fix.pool, chatId, "destination", typed.optionId, typed.otherText);
      const after = await getSessionForChat(fix.pool, chatId);
      assert.equal(after.ok && after.view.suggestions.destination, undefined);

      await turn(fix, tap(chatId, "y:destination"));
      const store = await answersForChat(fix.pool, chatId);
      assert.ok(JSON.stringify(store?.answers.destination).includes("Italy"), "the typed answer stands");
      assert.equal(fix.telegram.answered.length, 2, "the stale tap is still acknowledged");
    });
  });

  test("a reading that no longer validates is not offered — the question is asked plainly", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const chatId = "700100404";
      await beginInterview(fix, chatId);
      await saveSuggestionsForChat(fix.pool, chatId, { trip_type: { optionId: "not_an_option" } });
      await turn(fix, tap(chatId, "c:nodoc"));
      const asked = fix.telegram.lastSent;
      assert.ok(
        asked?.buttonData.length
          && asked.buttonData.every((d) => d.startsWith("a:trip_type:") || d === "o:trip_type"),
        `got: ${asked?.buttonData}`,
      );
    });
  });
});

// ── The organizer taps their own name ────────────────────────────────────────

describe("the organizer question is answered from the roster", () => {
  const ROSTER = [
    { name: "Nir", name_en: "Nir", age: 40, family: "Test" },
    { name: "Maya", name_en: "Maya", age: 38, family: "Test" },
  ];
  const organizerText = (answers: Record<string, unknown> | undefined) =>
    (answers?.organizer_identity as { text?: string } | undefined)?.text;

  test("a roster button records that traveller's own spelling", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const chatId = "700100301";
      await beginInterview(fix, chatId);
      await submitAnswerForChat(fix.pool, chatId, "travelers", null, undefined, ROSTER);
      const view = await getSessionForChat(fix.pool, chatId);
      const maya = view.ok ? view.view.choices?.organizer_identity?.find((c) => c.value === "Maya") : undefined;
      assert.ok(maya, "the roster is offered for the organizer question");

      await turn(fix, tap(chatId, answerCallbackData("organizer_identity", maya!.id)));

      const store = await answersForChat(fix.pool, chatId);
      assert.equal(organizerText(store?.answers), "Maya");
      assert.equal(fix.telegram.answered.at(-1)?.text, undefined, "a plain acknowledgement, not an error");
      assert.ok(fix.telegram.edited.some((e) => e.text.endsWith("✅ Maya")), "the tapped name is shown on the question");
    });
  });

  test("a button drawn before the roster changed records nobody", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const chatId = "700100302";
      await beginInterview(fix, chatId);
      await submitAnswerForChat(fix.pool, chatId, "travelers", null, undefined, ROSTER);
      const before = await getSessionForChat(fix.pool, chatId);
      const stale = before.ok ? before.view.choices?.organizer_identity?.[0] : undefined;
      assert.ok(stale);
      // The first position now belongs to someone else.
      await submitAnswerForChat(fix.pool, chatId, "travelers", null, undefined, [ROSTER[1], ROSTER[0]]);

      await turn(fix, tap(chatId, answerCallbackData("organizer_identity", stale!.id)));

      const store = await answersForChat(fix.pool, chatId);
      assert.equal(organizerText(store?.answers), undefined, "nobody was recorded");
      assert.match(fix.telegram.answered.at(-1)?.text ?? "", /list has changed/);
    });
  });
});

// ── Who a dietary need applies to ────────────────────────────────────────────

describe("the dietary scope is tapped, one need at a time", () => {
  // 2026-09-16, live: asked who a need applies to, the organizer answered "my
  // wife". It was read at low confidence, refused, then passed over — and an
  // empty scope means EVERYONE, so one person's allergy was recorded against
  // the whole family.
  const ROSTER = [
    { name: "אלה", name_en: "Ella", age: 44, family: "Test" },
    { name: "נגה", name_en: "Noga", age: 15, family: "Test" },
  ];

  test("a tapped name settles the need being asked about, and the next need is still open", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const chatId = "700100401";
      await beginInterview(fix, chatId);
      await submitAnswerForChat(fix.pool, chatId, "travelers", null, undefined, ROSTER);
      await submitAnswerForChat(fix.pool, chatId, "dietary", null, undefined, undefined, ["gluten_free", "vegan"]);

      const asking = await getSessionForChat(fix.pool, chatId);
      assert.ok(asking.ok);
      const first = asking.ok ? asking.view.choices?.dietary_scope : undefined;
      assert.deepEqual(first?.map((c) => c.value), ["everyone", "אלה", "נגה"]);
      assert.deepEqual(asking.ok ? asking.view.subjects?.dietary_scope : null,
        { fromQuestion: "dietary", optionId: "gluten_free" }, "it asks about one need at a time");

      const ella = first!.find((c) => c.value === "אלה")!;
      await turn(fix, tap(chatId, answerCallbackData("dietary_scope", ella.id)));

      const after = await answersForChat(fix.pool, chatId);
      assert.deepEqual((after?.answers.dietary_scope as { data?: unknown } | undefined)?.data, { gluten_free: ["אלה"] });
      const next = await getSessionForChat(fix.pool, chatId);
      assert.deepEqual(next.ok ? next.view.subjects?.dietary_scope : null,
        { fromQuestion: "dietary", optionId: "vegan" }, "the second ticked need is still to answer");
      assert.ok(next.ok && next.view.optionalRemaining.some((q) => q.id === "dietary_scope"),
        "so the question is still one the interview will ask");
    });
  });

  test("tapping everyone for the last need settles the question", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const chatId = "700100402";
      await beginInterview(fix, chatId);
      await submitAnswerForChat(fix.pool, chatId, "travelers", null, undefined, ROSTER);
      await submitAnswerForChat(fix.pool, chatId, "dietary", null, undefined, undefined, ["vegan"]);

      const asking = await getSessionForChat(fix.pool, chatId);
      const everyone = (asking.ok ? asking.view.choices?.dietary_scope : undefined)!.find((c) => c.value === "everyone")!;
      await turn(fix, tap(chatId, answerCallbackData("dietary_scope", everyone.id)));

      const after = await answersForChat(fix.pool, chatId);
      assert.deepEqual((after?.answers.dietary_scope as { data?: unknown } | undefined)?.data, { vegan: "everyone" });
      const done = await getSessionForChat(fix.pool, chatId);
      assert.ok(done.ok && !done.view.optionalRemaining.some((q) => q.id === "dietary_scope"),
        "every ticked need has an answer, so the question is done");
      assert.equal(done.ok ? done.view.subjects?.dietary_scope : "missing", undefined);
    });
  });
});
