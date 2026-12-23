/**
 * Owner dashboard F4, the relay half against a real database (docs/specs/sprint-10/x-owner-f4-strategy-profiles.md section 7, "Relay"):
 * the real limit gate over the real ledger table, the real switchable runner, and a reader that records whether it was ever asked.
 *
 *  - an interview answer over a limit gets the limit message ONCE, and counts no reader fault and sends no operator notice;
 *  - a document and a photo a limit stopped are told as the limit, not as "I couldn't read it";
 *  - a companion turn over a trip limit gets the notice once, then silence, and never reaches the gateway.
 *
 * Every interview test seeds two and asserts the other was not touched: a single-chat test passes just as happily against code that
 * ignores the person.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { startFromDeepLink } from "../src/chat-router.js";
import { issueEnrollment } from "../src/enrollment.js";
import { uiString } from "../src/intake-copy.js";
import { INTAKE_QUESTIONS, getSessionForChat, keptReaderTextForChat, queueInboundMessage } from "../src/interview.js";
import { setInterpretPath } from "../src/interpret.js";
import { applyMigrations } from "../src/migrations.js";
import { limitGate, profileChainsOf, type LimitGate } from "../src/model-limits.js";
import type { RunnerResult, StructuredModelRequest, StructuredModelRunner } from "../src/model-runner.js";
import { switchableRunner } from "../src/model-task-settings.js";
import { applyDecision, flushSettledInboundBursts, advanceRouterOwnedQuestions } from "../src/relay/poller.js";
import { DEFAULT_STRINGS } from "../src/relay/dispatch.js";
import { createGroupJudge } from "../src/relay/group-judge.js";
import { companionGate, type GateDeps, type GateOutcome, type InboundTurn } from "../src/relay/companion-gate.js";
import type { WireMessageEvent } from "../src/relay/protocol.js";
import { listLimitEvents, loadStrategy, saveProfile, type ProfileDocument, type StrategyLimit } from "../src/strategy-profiles.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const SKIP = !testDatabaseUrl();
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const OPS_CHAT = "-100777000111";
const WHO = `sha256:${"a".repeat(64)}`;
const testId = (prefix: string) => `${prefix}_${randomBytes(16).toString("hex")}`;

async function freshSchema(pool: pg.Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
    await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
    await applyMigrations(client, migrationsDir);
  } finally {
    client.release();
  }
}

// ── The limit, over a real ledger ────────────────────────────────────────────

const stop = (over: Partial<StrategyLimit> = {}): StrategyLimit => ({ service: "relay.interpret", subject: "user", unit: "tokens", period: "day", amount: 1000, atLimit: "stop", ...over });
const profile = (limits: StrategyLimit[]): ProfileDocument => ({ name: `Free ${randomBytes(3).toString("hex")}`, isDefault: true, unpricedUsdPerMillion: null, chains: {}, limits });

/** One row of usage today, as the ledger writes it. */
async function spend(pool: pg.Pool, row: { service: string; tokens: number; userId?: string; tripId?: string }): Promise<void> {
  await pool.query(
    `INSERT INTO control_plane.model_usage_events (id, occurred_at, trip_id, user_id, service, provider, model, total_tokens, outcome, calls)
     VALUES ($1, now(), $2, $3, $4, 'nobody', 'unpriced-model', $5, 'ok', 1)`,
    [`usg_${randomBytes(12).toString("hex")}`, row.tripId ?? null, row.userId ?? null, row.service, row.tokens],
  );
}
const usageRows = async (pool: pg.Pool): Promise<number> => (await pool.query("SELECT count(*)::int AS n FROM control_plane.model_usage_events")).rows[0].n;

/** The relay's own wiring: the real gate and the real switchable runner over a reader that counts its calls. */
async function limited(pool: pg.Pool, limits: StrategyLimit[], reader: StructuredModelRunner): Promise<{ runner: StructuredModelRunner; gate: LimitGate }> {
  const gate = limitGate(pool, { ledgerOn: () => true });
  const runner = switchableRunner(reader, () => undefined, undefined, { limits: gate, profileChains: profileChainsOf });
  await saveProfile(pool, null, profile(limits), WHO);
  const strategy = await loadStrategy(pool);
  gate.applyStrategy(strategy);
  runner.applyStrategy(strategy);
  return { runner, gate };
}

function countingReader(): StructuredModelRunner & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    describe: () => ({ provider: "claude", model: "m" }),
    async run<T>(req: StructuredModelRequest<T>): Promise<RunnerResult<T>> {
      calls.push(req.task);
      if (req.task === "read_image") {
        const lines = (req.attachments ?? []).flatMap((file) => Buffer.from(file.bytes).toString("utf8").split("\n").filter(Boolean));
        const parsed = req.parse({ legible: lines.length > 0, identity_document: false, lines });
        return parsed === null ? { ok: false, reason: "BAD_OUTPUT", attempts: 1, ms: 1 } : { ok: true, value: parsed, attempts: 1, ms: 1 };
      }
      const parsed = req.parse({ proposals: [], unclear: [] });
      return parsed === null ? { ok: false, reason: "BAD_OUTPUT", attempts: 1, ms: 1 } : { ok: true, value: parsed, attempts: 1, ms: 1 };
    },
  };
}

// ── Two real interviews ──────────────────────────────────────────────────────

interface Chat { chatId: string; sessionId: string; tripId: string; userId: string }

async function seedInterview(pool: pg.Pool, chatId: string, title: string): Promise<Chat> {
  const userId = testId("user");
  const tripId = testId("trip");
  await pool.query("INSERT INTO control_plane.users(id, status, display_name) VALUES ($1, 'active', 'Owner')", [userId]);
  await pool.query("INSERT INTO control_plane.trips(id, slug, title, lifecycle_state) VALUES ($1, $2, $3, 'draft')", [tripId, tripId.replace(/_/g, "-"), title]);
  await pool.query("INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1, $2, $3, 'owner', 'active')", [testId("memb"), tripId, userId]);
  const enrollment = await issueEnrollment(pool, userId, tripId, { enrollmentTtlSeconds: 3600 });
  assert.ok(enrollment.ok, "enrollment issued");
  const started = await startFromDeepLink(pool, chatId, enrollment.token);
  assert.equal(started.kind, "started");
  return { chatId, sessionId: started.kind === "started" ? started.sessionId : "", tripId, userId };
}

async function withTwoInterviews(fn: (fix: { pool: pg.Pool; a: Chat; b: Chat }) => Promise<void>): Promise<void> {
  const pool = testPool();
  await freshSchema(pool);
  try {
    await fn({ pool, a: await seedInterview(pool, "850000001", "Trip A"), b: await seedInterview(pool, "850000002", "Trip B") });
  } finally {
    await pool.end();
  }
}

const ROSTER_STAND_IN = { kind: "structured", schema_version: 3, data: [{ name: "x" }] };
async function openAt(pool: pg.Pool, chat: Chat, leaveOpen: string, language = "en"): Promise<void> {
  for (const q of INTAKE_QUESTIONS.filter((x) => x.required && x.id !== leaveOpen)) {
    await pool.query(
      "UPDATE control_plane.intake_sessions SET answers = answers || jsonb_build_object($2::text, $3::jsonb) WHERE telegram_chat_id = $1",
      [chat.chatId, q.id, JSON.stringify(q.id === "travelers" ? ROSTER_STAND_IN : { kind: "text", schema_version: 3, text: "x" })],
    );
  }
  await pool.query("UPDATE control_plane.intake_sessions SET language = $2 WHERE telegram_chat_id = $1", [chat.chatId, language]);
  await setInterpretPath(pool, chat.chatId, true);
  const view = await getSessionForChat(pool, chat.chatId);
  assert.ok(view.ok);
}

class Recorder {
  readonly sent: { chatId: string; text: string }[] = [];
  async sendMessage(p: { chatId: string; text: string }) { this.sent.push({ chatId: p.chatId, text: p.text }); return { ok: true as const, messageId: String(this.sent.length) }; }
  async editMessageText() { return { ok: true as const }; }
  async sendChatAction() {}
  async answerCallbackQuery() {}
  async getChatInfo() { return null; }
  async getMe() { return { id: "7000000001", username: "T" }; }
  async getUpdates() { return []; }
  async deleteWebhookIfPresent() {}
  to(chatId: string) { return this.sent.filter((m) => m.chatId === chatId); }
}

let seq = 0;
async function say(pool: pg.Pool, chatId: string, text: string, telegram: Recorder, modelRunner: unknown, lines: string[] = []): Promise<void> {
  seq += 1;
  const log = (line: string) => { lines.push(line); };
  await queueInboundMessage(pool, chatId, { text, message_id: `lm${seq}` } as never);
  await flushSettledInboundBursts({ db: pool, telegram, connector: { pushInbound: () => true }, modelRunner, opsChatId: OPS_CHAT, log } as never, log, 0);
}

const LIMIT_EN_DAY = "You've reached today's usage limit. You can continue tomorrow.";
const LIMIT_EN_MONTH = "You've reached this month's usage limit. You can continue at the start of next month.";
const LIMIT_HE_DAY = "הגעת למגבלת השימוש להיום. אפשר להמשיך מחר.";
const LIMIT_HE_MONTH = "הגעת למגבלת השימוש לחודש הזה. אפשר להמשיך בתחילת החודש הבא.";
const FAULT_KEYS = ["reader_kept", "reader_failures", "reader_still_down_told"];

describe("the interview answer over a limit", { skip: SKIP ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  test("the person is told once, in their language; no provider, no ledger row, no reader fault, no operator notice; the other person is untouched", async () => {
    await withTwoInterviews(async ({ pool, a, b }) => {
      await openAt(pool, a, "destination");
      await openAt(pool, b, "destination");
      const reader = countingReader();
      const { runner } = await limited(pool, [stop()], reader);
      await spend(pool, { service: "relay.interpret", tokens: 5000, userId: a.userId, tripId: a.tripId });
      const before = await usageRows(pool);
      const telegram = new Recorder();
      const lines: string[] = [];

      await say(pool, a.chatId, "I think Lisbon", telegram, runner, lines);
      assert.deepEqual(telegram.to(a.chatId).map((m) => m.text), [LIMIT_EN_DAY], "told once, in words, and nothing else (no restated question, no readerDown)");
      assert.deepEqual(reader.calls, [], "no provider was contacted");
      assert.equal(await usageRows(pool), before, "no ledger row for a stopped call");

      // No reader fault: nothing kept to be read later, no count, and the operator heard nothing.
      const ui = (await pool.query<{ ui_state: Record<string, unknown> }>("SELECT ui_state FROM control_plane.intake_sessions WHERE telegram_chat_id = $1", [a.chatId])).rows[0]!.ui_state;
      for (const key of FAULT_KEYS) assert.equal(key in ui, false, `${key} was not written`);
      assert.deepEqual(await keptReaderTextForChat(pool, a.chatId), []);
      assert.equal(telegram.to(OPS_CHAT).length, 0, "no operator notice");
      assert.equal((await pool.query("SELECT 1 FROM control_plane.notification_outbox WHERE notification_type = 'operator_reader_fault'")).rowCount, 0);
      assert.ok(!lines.some((l) => l.includes("interview.interpret_failed") || l.includes("reader_unavailable")), "not logged as a failure of the reader");
      assert.equal((await pool.query<{ awaiting: string }>("SELECT awaiting FROM control_plane.intake_sessions WHERE telegram_chat_id = $1", [a.chatId])).rows[0]!.awaiting, "person", "the floor is the person's again");

      // The second stopped message in the same period: silence.
      await say(pool, a.chatId, "and in May", telegram, runner, lines);
      await say(pool, a.chatId, "please", telegram, runner, lines);
      assert.equal(telegram.to(a.chatId).length, 1, "once per limit and period");
      assert.deepEqual(reader.calls, []);

      // The owner sees it: one event, three calls refused, told.
      const events = await listLimitEvents(pool, { userId: a.userId });
      assert.equal(events.length, 1);
      assert.deepEqual([events[0]!.action, events[0]!.callsRefused, events[0]!.toldAt !== null, events[0]!.service], ["stop", 3, true, "relay.interpret"]);

      // The other interview is a different person: read as ever, never told anything, and no event of theirs.
      await say(pool, b.chatId, "I think Lisbon", telegram, runner, lines);
      assert.ok(reader.calls.length >= 1, "the other person's message reached the reader");
      assert.ok(!telegram.to(b.chatId).some((m) => m.text === LIMIT_EN_DAY));
      assert.equal((await listLimitEvents(pool, { userId: b.userId })).length, 0);
    });
  });

  test("a Hebrew interview is told in Hebrew, and a month limit says the month", async () => {
    await withTwoInterviews(async ({ pool, a, b }) => {
      await openAt(pool, a, "destination", "he");
      await openAt(pool, b, "destination", "en");
      const { runner } = await limited(pool, [stop({ period: "month" })], countingReader());
      await spend(pool, { service: "relay.interpret", tokens: 5000, userId: a.userId });
      await spend(pool, { service: "relay.interpret", tokens: 5000, userId: b.userId });
      const telegram = new Recorder();
      await say(pool, a.chatId, "פורטוגל", telegram, runner);
      await say(pool, b.chatId, "Portugal", telegram, runner);
      assert.deepEqual(telegram.to(a.chatId).map((m) => m.text), [LIMIT_HE_MONTH]);
      assert.deepEqual(telegram.to(b.chatId).map((m) => m.text), [LIMIT_EN_MONTH]);
    });
  });

  test("when the day AND the month are spent, the month is what is said, not 'tomorrow'", async () => {
    await withTwoInterviews(async ({ pool, a }) => {
      await openAt(pool, a, "destination");
      const { runner } = await limited(pool, [stop({ period: "day", amount: 100 }), stop({ period: "month", amount: 100 })], countingReader());
      await spend(pool, { service: "relay.interpret", tokens: 5000, userId: a.userId });
      const telegram = new Recorder();
      await say(pool, a.chatId, "Lisbon", telegram, runner);
      assert.deepEqual(telegram.to(a.chatId).map((m) => m.text), [LIMIT_EN_MONTH]);
    });
  });

  test("a stop that could not be recorded is still a stop, and nobody is told (there is no event to hold the once-only to)", async () => {
    await withTwoInterviews(async ({ pool, a }) => {
      await openAt(pool, a, "destination");
      const reader = countingReader();
      const { runner } = await limited(pool, [stop()], reader);
      await spend(pool, { service: "relay.interpret", tokens: 5000, userId: a.userId });
      await pool.query("ALTER TABLE control_plane.limit_events RENAME TO limit_events_gone");
      try {
        const telegram = new Recorder();
        await say(pool, a.chatId, "Lisbon", telegram, runner);
        assert.deepEqual(reader.calls, [], "still not made");
        assert.deepEqual(telegram.to(a.chatId), [], "nothing said, and not 'I can't read typed answers' either");
      } finally {
        await pool.query("ALTER TABLE control_plane.limit_events_gone RENAME TO limit_events");
      }
    });
  });

  test("a usage ledger that cannot be read stops nobody: the answer is read as ever", async () => {
    await withTwoInterviews(async ({ pool, a }) => {
      await openAt(pool, a, "destination");
      const reader = countingReader();
      const { runner, gate } = await limited(pool, [stop()], reader);
      await pool.query("ALTER TABLE control_plane.model_usage_events RENAME TO model_usage_events_gone");
      try {
        const telegram = new Recorder();
        await say(pool, a.chatId, "Lisbon", telegram, runner);
        assert.ok(reader.calls.length >= 1, "served");
        assert.equal(gate.takeReason(), "usage_read_failed");
        assert.ok(!telegram.to(a.chatId).some((m) => m.text === LIMIT_EN_DAY));
      } finally {
        await pool.query("ALTER TABLE control_plane.model_usage_events_gone RENAME TO model_usage_events");
      }
    });
  });
});

// ── Documents ────────────────────────────────────────────────────────────────

class FakeMediaStore {
  private readonly items = new Map<string, { bytes: Buffer; mime: string; filename?: string }>();
  put(input: { bytes: Buffer; mime: string; filename?: string }): string { const key = randomBytes(8).toString("hex"); this.items.set(key, input); return key; }
  get(key: string) { return this.items.get(key) ?? null; }
}

async function sendFile(chat: Chat, deps: never, media: FakeMediaStore, file: { name: string; body: string; mime: string; messageId: string }): Promise<void> {
  const kind = file.mime.startsWith("image/") ? "image" : "document";
  const key = media.put({ bytes: Buffer.from(file.body, "utf8"), mime: file.mime, filename: file.name });
  await applyDecision({
    kind: "interview_to_gateway", chatId: chat.chatId, sessionId: chat.sessionId, hadAttachment: true,
    event: {
      text: "", message_id: file.messageId, message_type: kind, source: { chat_id: chat.chatId },
      media_urls: [`http://127.0.0.1:4312/relay/media/${key}`], media: [{ kind, mime: file.mime, size: Buffer.byteLength(file.body), filename: file.name }],
    },
  } as never, deps);
  const log = () => {};
  await flushSettledInboundBursts(deps, log, 0);
  await advanceRouterOwnedQuestions(deps, DEFAULT_STRINGS, log);
}

describe("a document or a photo a limit stopped", { skip: SKIP ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  const PLAN = { name: "plan.txt", body: "Yapan Tours itinerary\nTokyo 2026-09-19 to 2026-09-23\n", mime: "text/plain" };
  const UNSAID = ["documentExtractFailed", "documentUnreadable", "documentNothing"].map((key) => uiString(key, "en"));

  async function flow(limits: StrategyLimit[], run: (f: { pool: pg.Pool; a: Chat; deps: never; media: FakeMediaStore; telegram: Recorder; reader: ReturnType<typeof countingReader> }) => Promise<void>): Promise<void> {
    await withTwoInterviews(async ({ pool, a }) => {
      await setInterpretPath(pool, a.chatId, true);
      const reader = countingReader();
      const { runner } = await limited(pool, limits, reader);
      const media = new FakeMediaStore();
      const telegram = new Recorder();
      const deps = {
        db: pool, telegram, connector: { pushInbound: () => true }, modelRunner: runner, opsChatId: OPS_CHAT,
        media: { telegram, store: media, baseUrl: "http://127.0.0.1:4312", log: () => {} },
        extractItinerary: async () => ({ ok: false as const, reason: "EXTRACT_NOT_CONFIGURED" as const }),
        log: () => {},
      } as never;
      await run({ pool, a, deps, media, telegram, reader });
    });
  }

  test("a text document: its reading is stopped, the person is told the limit once, and it is not 'I couldn't make sense of it'", async () => {
    await flow([stop({ service: "relay.extract" })], async ({ pool, a, deps, media, telegram, reader }) => {
      await spend(pool, { service: "relay.extract", tokens: 5000, userId: a.userId });
      await sendFile(a, deps, media, { ...PLAN, messageId: "901" });
      const said = telegram.to(a.chatId).map((m) => m.text);
      assert.equal(said.filter((t) => t === LIMIT_EN_DAY).length, 1, `told once: ${JSON.stringify(said)}`);
      for (const text of UNSAID) assert.ok(!said.includes(text), `not said: ${text}`);
      assert.deepEqual(reader.calls, []);
      assert.equal(telegram.to(OPS_CHAT).length, 0);
      // The next file in the same period: the same limit, said no more.
      await sendFile(a, deps, media, { ...PLAN, name: "plan2.txt", body: `${PLAN.body}Kyoto 2026-09-23 to 2026-09-26\n`, messageId: "902" });
      assert.equal(telegram.to(a.chatId).filter((m) => m.text === LIMIT_EN_DAY).length, 1, "still once");
      assert.deepEqual(reader.calls, []);
    });
  });

  test("a photo: looking at it is stopped, and it is neither 'unreadable' nor 'found nothing'", async () => {
    await flow([stop({ service: "relay.vision" })], async ({ pool, a, deps, media, telegram, reader }) => {
      await spend(pool, { service: "relay.vision", tokens: 5000, userId: a.userId });
      await sendFile(a, deps, media, { name: "IMG_1.jpg", body: "Hotel Gracery\nCheck-in 2026-09-19\n", mime: "image/jpeg", messageId: "911" });
      const said = telegram.to(a.chatId).map((m) => m.text);
      assert.equal(said.filter((t) => t === LIMIT_EN_DAY).length, 1, `told once: ${JSON.stringify(said)}`);
      for (const text of UNSAID) assert.ok(!said.includes(text), `not said: ${text}`);
      assert.deepEqual(reader.calls, [], "no model looked at it");
      assert.equal((await pool.query("SELECT 1 FROM control_plane.trip_documents WHERE trip_id = $1", [a.tripId]).catch(() => ({ rowCount: 0 }))).rowCount, 0, "a stopped file is not registered as read");
    });
  });
});

// ── The companion ────────────────────────────────────────────────────────────

describe("a companion turn over a trip limit", { skip: SKIP ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  const PROFILE = "companion-colmar";
  const DM = "101";

  function turn(chatId: string): InboundTurn {
    return {
      platform: "telegram", chatId, chatType: "dm", rawChatType: "private", chatName: null, senderId: "101", senderName: "Ann", text: "where is the hotel?",
      messageId: "9", isReplyToAssistant: false, attachment: null, repliedToAttachment: null,
    } as InboundTurn;
  }
  function outcome(t: InboundTurn, tripId: string): GateOutcome & { kind: "event" } {
    const event: WireMessageEvent = {
      text: t.text, message_type: "text",
      source: { platform: t.platform, chat_id: t.chatId, chat_type: t.chatType, chat_name: null, user_id: t.senderId, user_name: t.senderName, thread_id: null, chat_topic: null, profile: PROFILE },
      message_id: t.messageId,
    };
    return { kind: "event", event, route: { kind: "companion", tripId, hermesProfile: PROFILE, assistantNames: ["Liv"] } as never };
  }

  async function withTrips(fn: (f: { pool: pg.Pool; a: { tripId: string; chatId: string }; b: { tripId: string; chatId: string }; gate: LimitGate }) => Promise<void>): Promise<void> {
    const pool = testPool();
    await freshSchema(pool);
    try {
      const make = async (chatId: string) => {
        const userId = testId("user");
        const tripId = testId("trip");
        await pool.query("INSERT INTO control_plane.users(id, status, display_name) VALUES ($1, 'active', 'Owner')", [userId]);
        await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state) VALUES ($1, $2, 'draft')", [tripId, tripId.replace(/_/g, "-")]);
        await pool.query("INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1, $2, $3, 'owner', 'active')", [testId("memb"), tripId, userId]);
        await pool.query(
          "INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, hermes_profile, platform) VALUES ('tcb_' || md5(random()::text), $1, $2, $3, 'telegram')",
          [chatId, tripId, PROFILE],
        );
        return { tripId, chatId };
      };
      const a = await make(DM);
      const b = await make("102");
      const gate = limitGate(pool, { ledgerOn: () => true });
      await saveProfile(pool, null, profile([stop({ service: "companion", subject: "trip" })]), WHO);
      gate.applyStrategy(await loadStrategy(pool));
      await spend(pool, { service: "companion", tokens: 5000, tripId: a.tripId });
      await fn({ pool, a, b, gate });
    } finally {
      await pool.end();
    }
  }

  const depsFor = (pool: pg.Pool, gate: LimitGate | undefined, notice?: boolean): GateDeps => ({
    db: pool, log: () => {}, resolvePerson: async () => null, outageNotices: { allow: () => true }, companionPendingText: "pending",
    ...(gate ? { companionLimits: { decide: (tripId: string) => gate.decideService("companion", { tripId }, new Date()), ...(notice === false ? { notice: false } : {}) } } : {}),
  });

  test("the turn is not handed over; the first is answered with the limit message as a relay notice, the rest are silent; another trip is untouched", async () => {
    await withTrips(async ({ pool, a, b, gate }) => {
      const deps = depsFor(pool, gate);
      const first = await companionGate(turn(a.chatId), outcome(turn(a.chatId), a.tripId), deps);
      assert.equal(first.kind, "reply");
      assert.deepEqual(first.kind === "reply" ? [first.reply, first.relayNotice, first.analytics] : null, [{ chatId: a.chatId, text: LIMIT_EN_DAY }, true, undefined]);
      for (let i = 0; i < 3; i += 1) {
        const later = await companionGate(turn(a.chatId), outcome(turn(a.chatId), a.tripId), deps);
        assert.deepEqual(later, { kind: "drop", reason: "LIMIT_REACHED" });
      }
      const other = await companionGate(turn(b.chatId), outcome(turn(b.chatId), b.tripId), deps);
      assert.equal(other.kind, "to_gateway", "another trip's turn goes to its companion");
      const events = await listLimitEvents(pool, { tripId: a.tripId });
      assert.deepEqual([events.length, events[0]!.callsRefused, events[0]!.service, events[0]!.subject], [1, 4, "companion", "trip"]);
      assert.equal((await listLimitEvents(pool, { tripId: b.tripId })).length, 0);
    });
  });

  test("with strategy profiles off there is no gate to ask: the same turn is handed over", async () => {
    await withTrips(async ({ pool, a }) => {
      const decision = await companionGate(turn(a.chatId), outcome(turn(a.chatId), a.tripId), depsFor(pool, undefined));
      assert.equal(decision.kind, "to_gateway");
      assert.equal((await listLimitEvents(pool, { tripId: a.tripId })).length, 0, "nothing was recorded either");
    });
  });

  test("a platform with no relay line (the web room) drops the turn without taking the notice, so another platform can still say it", async () => {
    await withTrips(async ({ pool, a, gate }) => {
      const web = await companionGate(turn(a.chatId), outcome(turn(a.chatId), a.tripId), depsFor(pool, gate, false));
      assert.deepEqual(web, { kind: "drop", reason: "LIMIT_REACHED" });
      const telegram = await companionGate(turn(a.chatId), outcome(turn(a.chatId), a.tripId), depsFor(pool, gate));
      assert.equal(telegram.kind, "reply", "the once-only was still there to take");
    });
  });

  test("a gate that cannot answer never stops a turn", async () => {
    await withTrips(async ({ pool, a }) => {
      const deps: GateDeps = { ...depsFor(pool, undefined), companionLimits: { decide: async () => { throw new Error("boom"); } } };
      assert.equal((await companionGate(turn(a.chatId), outcome(turn(a.chatId), a.tripId), deps)).kind, "to_gateway");
    });
  });

  test("a stopped turn costs the group nothing it keeps: its conversation window is not opened, and its held context is not consumed", async () => {
    await withTrips(async ({ pool, a, gate }) => {
      const bind = (chatId: string) => pool.query(
        "INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, hermes_profile, platform) VALUES ('tcb_' || md5(random()::text), $1, $2, $3, 'telegram')",
        [chatId, a.tripId, PROFILE],
      );
      const windowOf = async (chatId: string) => (await pool.query<{ conversation_until: Date | null }>(
        "SELECT conversation_until FROM control_plane.telegram_chat_bindings WHERE chat_id = $1", [chatId])).rows[0]!.conversation_until;
      const groupTurn = (chatId: string): [InboundTurn, GateOutcome & { kind: "event" }] => {
        const t = { ...turn(chatId), chatType: "group", rawChatType: "supergroup", text: "Liv, where is the hotel?" } as InboundTurn;
        const o = outcome(t, a.tripId);
        o.event.source.chat_type = "group";
        return [t, o];
      };
      const taken: string[] = [];
      const groupContext = { hold: () => {}, take: (chatId: string) => { taken.push(chatId); return []; } };
      const common = { assistantHandle: "KinneryBot", groupContext: groupContext as never };

      // The control: with no limit the same turn goes to the companion, opens the sender's window and takes the overheard block.
      await bind("-100500");
      const [t1, o1] = groupTurn("-100500");
      assert.equal((await companionGate(t1, o1, { ...depsFor(pool, undefined), ...common })).kind, "to_gateway");
      assert.notEqual(await windowOf("-100500"), null, "a handed-over turn opens the window (so the assertion below can fail)");
      assert.deepEqual(taken, ["-100500"]);

      // Stopped: none of that happens.
      await bind("-100501");
      const [t2, o2] = groupTurn("-100501");
      const decision = await companionGate(t2, o2, { ...depsFor(pool, gate), ...common });
      assert.equal(decision.kind, "reply");
      assert.equal(await windowOf("-100501"), null, "no conversation window was opened for a turn the companion will not answer");
      assert.deepEqual(taken, ["-100500"], "the overheard block was not consumed");
    });
  });

  test("a turn the relay answers itself opens the window exactly as before, with no limits configured and with limits that allow", async () => {
    await withTrips(async ({ pool, a }) => {
      const windowOf = async (chatId: string) => (await pool.query<{ conversation_until: Date | null }>(
        "SELECT conversation_until FROM control_plane.telegram_chat_bindings WHERE chat_id = $1", [chatId])).rows[0]!.conversation_until;
      const cases: Array<[string, Record<string, unknown>]> = [
        ["-100510", {}],
        ["-100511", { companionLimits: { decide: async () => ({ kind: "allow" }) } }],
      ];
      for (const [chatId, extra] of cases) {
        await pool.query(
          "INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, hermes_profile, platform) VALUES ('tcb_' || md5(random()::text), $1, $2, $3, 'telegram')",
          [chatId, a.tripId, PROFILE],
        );
        const t = { ...turn(chatId), chatType: "group", rawChatType: "supergroup", text: "Liv, here is the booking" } as InboundTurn;
        const o = outcome(t, a.tripId);
        o.event.source.chat_type = "group";
        const deps = { ...depsFor(pool, undefined), ...extra, assistantHandle: "KinneryBot", beforeMarks: async () => ({ kind: "drop", reason: "ANSWERED_BY_RELAY" }) };
        const decision = await companionGate(t, o, deps as never);
        assert.equal(decision.kind, "drop", chatId);
        assert.notEqual(await windowOf(chatId), null, `${chatId}: the window is opened for a turn the relay answered`);
      }
    });
  });
});

describe("the group judge over a trip limit", { skip: SKIP ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  const PROFILE = "companion-colmar";
  test("an unaddressed group message is NOT_ADDRESSED, in silence: the judge's provider is not asked, nobody is told, and another trip's judge still works", async () => {
    const pool = testPool();
    await freshSchema(pool);
    try {
      const make = async (chatId: string) => {
        const userId = testId("user");
        const tripId = testId("trip");
        await pool.query("INSERT INTO control_plane.users(id, status, display_name) VALUES ($1, 'active', 'Owner')", [userId]);
        await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state) VALUES ($1, $2, 'draft')", [tripId, tripId.replace(/_/g, "-")]);
        await pool.query("INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1, $2, $3, 'owner', 'active')", [testId("memb"), tripId, userId]);
        await pool.query(
          "INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, hermes_profile, platform, proactive_level) VALUES ('tcb_' || md5(random()::text), $1, $2, $3, 'telegram', 3)",
          [chatId, tripId, PROFILE],
        );
        return { tripId, chatId };
      };
      const a = await make("-100601");
      const b = await make("-100602");
      const asked: (string | undefined)[] = [];
      const reader: StructuredModelRunner = {
        describe: () => ({ provider: "openrouter", model: "judge/model" }),
        async run<T>(req: StructuredModelRequest<T>): Promise<RunnerResult<T>> {
          asked.push(req.attribution?.tripId);
          return { ok: true, value: req.parse({ for_assistant: true, confidence: 0.95 }) as T, attempts: 1, ms: 1 };
        },
      };
      const { runner } = await limited(pool, [stop({ service: "relay.judge", subject: "trip" })], reader);
      await spend(pool, { service: "relay.judge", tokens: 5000, tripId: a.tripId });
      const judge = createGroupJudge({ runner, rateLimiter: { allow: () => true } as never, log: () => {} });
      const groupTurn = (chatId: string, tripId: string): [InboundTurn, GateOutcome & { kind: "event" }] => {
        const t = {
          platform: "telegram", chatId, chatType: "group", rawChatType: "supergroup", chatName: null, senderId: "101", senderName: "Ann",
          text: "what time is check-in at the hotel?", messageId: "9", isReplyToAssistant: false, attachment: null, repliedToAttachment: null,
        } as InboundTurn;
        const event: WireMessageEvent = {
          text: t.text, message_type: "text",
          source: { platform: "telegram", chat_id: chatId, chat_type: "group", chat_name: null, user_id: "101", user_name: "Ann", thread_id: null, chat_topic: null, profile: PROFILE },
          message_id: "9",
        };
        return [t, { kind: "event", event, route: { kind: "companion", tripId, hermesProfile: PROFILE, assistantNames: ["Liv"] } as never }];
      };
      const deps = (): GateDeps => ({
        db: pool, log: () => {}, resolvePerson: async () => null, outageNotices: { allow: () => true }, companionPendingText: "pending", groupJudge: judge,
      });

      // Well past the breaker's threshold, all from the stopped trip.
      for (let i = 0; i < 8; i += 1) {
        const [t, o] = groupTurn(a.chatId, a.tripId);
        assert.deepEqual(await companionGate(t, o, deps()), { kind: "drop", reason: "NOT_ADDRESSED" });
      }
      assert.deepEqual(asked, [], "the judge's provider was never asked for the stopped trip");
      const [event] = await listLimitEvents(pool, { tripId: a.tripId });
      assert.deepEqual([event!.service, event!.callsRefused, event!.toldAt], ["relay.judge", 8, null], "recorded for the owner, never told to the group");

      // The judge is not open for anybody else: another trip's unaddressed message is judged and forwarded.
      const [t2, o2] = groupTurn(b.chatId, b.tripId);
      assert.equal((await companionGate(t2, o2, deps())).kind, "to_gateway");
      assert.deepEqual(asked, [b.tripId]);
    } finally {
      await pool.end();
    }
  });
});
