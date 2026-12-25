/**
 * The per-trip switch `backpacker_trips` and the one-person trip, through a real session
 * (docs/specs/sprint-10/x-interview-solo-and-backpacking.md: AC-7, AC-8, AC-12, AC-13, AC-14).
 *
 * The switch is resolved with `featureEnabled` when the session starts and kept in the session's ui state: the tests set
 * it the way an operator does (`setFeatureSwitch`), start the interview the way Telegram does (`/start <token>`), and then
 * read what the router would be told. Any doubt reads as off, including a resolver that does not exist.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { startFromDeepLink } from "../src/chat-router.js";
import { issueEnrollment } from "../src/enrollment.js";
import { setFeatureSwitch } from "../src/feature-switches.js";
import {
  answersForChat,
  confirmIntakeForChat,
  getSessionForChat,
  nominateQuestionForChat,
  questionStateForChat,
  setFinishRequestedForChat,
  skipQuestionForChat,
  submitAnswerForChat,
} from "../src/interview.js";
import { applyMigrations } from "../src/migrations.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const SKIP = !testDatabaseUrl();
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const testId = (prefix: string) => `${prefix}_${randomBytes(16).toString("hex")}`;
let chatSeq = 720000000;

interface Ctx { pool: pg.Pool; tripId: string; userId: string }

async function withDb(fn: (ctx: Ctx) => Promise<void>): Promise<void> {
  const pool = testPool();
  const client = await pool.connect();
  try {
    await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
    await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
    await applyMigrations(client, migrationsDir);
  } finally { client.release(); }
  try {
    const userId = testId("user");
    await pool.query("INSERT INTO control_plane.users(id, status, display_name) VALUES ($1, 'active', 'Owner')", [userId]);
    await fn({ pool, tripId: "", userId });
  } finally { await pool.end(); }
}

async function newTrip(ctx: Ctx): Promise<string> {
  const tripId = testId("trip");
  await ctx.pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state) VALUES ($1, $2, 'draft')", [tripId, tripId.replace(/_/g, "-")]);
  await ctx.pool.query("INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1, $2, $3, 'owner', 'active')", [testId("memb"), tripId, ctx.userId]);
  return tripId;
}

async function startInterview(ctx: Ctx, tripId: string): Promise<string> {
  const chatId = String(++chatSeq);
  const issued = await issueEnrollment(ctx.pool, ctx.userId, tripId, { enrollmentTtlSeconds: 3600 });
  assert.ok(issued.ok);
  const started = await startFromDeepLink(ctx.pool, chatId, issued.token);
  assert.equal(started.kind, "started");
  return chatId;
}

const uiOf = async (pool: pg.Pool, chatId: string) =>
  (await pool.query<{ ui_state: Record<string, unknown> }>(
    "SELECT ui_state FROM control_plane.intake_sessions WHERE telegram_chat_id = $1 AND state <> 'confirmed'", [chatId])).rows[0]!.ui_state;

describe("the switch is read once, when the session starts", () => {
  test("off by default: nothing is stored, trip_style is never asked or outstanding", { skip: SKIP }, async () => {
    await withDb(async (ctx) => {
      const chatId = await startInterview(ctx, await newTrip(ctx));
      assert.equal((await uiOf(ctx.pool, chatId)).backpacker_trips, undefined);
      const answered = await submitAnswerForChat(ctx.pool, chatId, "trip_type", "friends");
      assert.ok(answered.ok);
      assert.equal(answered.view.nextQuestion?.id, "destination", "AC-12: the next question is the one it always was");
      assert.ok(!answered.view.optionalRemaining.some((q) => q.id === "trip_style"));
      const state = await questionStateForChat(ctx.pool, chatId);
      assert.ok(state && !state.outstanding.includes("trip_style") && !state.outstanding.includes("daily_budget"));
      const nominated = await nominateQuestionForChat(ctx.pool, chatId, "daily_budget");
      assert.equal(nominated.ok, false, "the agent cannot nominate a question that does not exist for this trip");
    });
  });

  test("on for the trip: trip_style is asked right after the trip type, and is outstanding for the reader", { skip: SKIP }, async () => {
    await withDb(async (ctx) => {
      const tripId = await newTrip(ctx);
      const set = await setFeatureSwitch(ctx.pool, { switch: "backpacker_trips", scope: "trip", trip: tripId, enabled: true });
      assert.ok(set.ok, JSON.stringify(set));
      const chatId = await startInterview(ctx, tripId);
      assert.equal((await uiOf(ctx.pool, chatId)).backpacker_trips, true);

      const answered = await submitAnswerForChat(ctx.pool, chatId, "trip_type", "friends");
      assert.ok(answered.ok);
      assert.equal(answered.view.nextQuestion?.id, "trip_style", "AC-13");
      assert.equal(answered.view.nextQuestion?.required, false);
      const state = await questionStateForChat(ctx.pool, chatId);
      assert.ok(state?.outstanding.includes("trip_style"));
      assert.ok(!state?.outstanding.includes("daily_budget"), "the budget waits for a Backpacking answer");

      const style = await submitAnswerForChat(ctx.pool, chatId, "trip_style", "backpacking");
      assert.ok(style.ok);
      assert.equal(style.view.nextQuestion?.id, "destination");
      assert.ok(style.view.optionalRemaining.some((q) => q.id === "daily_budget"), "AC-14: the budget is asked");
      assert.ok(!style.view.optionalRemaining.some((q) => q.id === "trip_pace"), "AC-14: the pace is not");
    });
  });

  test("a style the person skips is not asked again, and the interview goes on", { skip: SKIP }, async () => {
    await withDb(async (ctx) => {
      const tripId = await newTrip(ctx);
      await setFeatureSwitch(ctx.pool, { switch: "backpacker_trips", scope: "trip", trip: tripId, enabled: true });
      const chatId = await startInterview(ctx, tripId);
      await submitAnswerForChat(ctx.pool, chatId, "trip_type", "solo");
      await skipQuestionForChat(ctx.pool, chatId, "trip_style");
      const view = await getSessionForChat(ctx.pool, chatId);
      assert.ok(view.ok);
      assert.equal(view.view.nextQuestion?.id, "destination");
    });
  });

  test("another trip's switch does not reach this one", { skip: SKIP }, async () => {
    await withDb(async (ctx) => {
      const other = await newTrip(ctx);
      await setFeatureSwitch(ctx.pool, { switch: "backpacker_trips", scope: "trip", trip: other, enabled: true });
      const chatId = await startInterview(ctx, await newTrip(ctx));
      assert.equal((await uiOf(ctx.pool, chatId)).backpacker_trips, undefined);
    });
  });

  test("a resolver that cannot be read is off, and the session still starts", { skip: SKIP }, async () => {
    await withDb(async (ctx) => {
      const tripId = await newTrip(ctx);
      await setFeatureSwitch(ctx.pool, { switch: "backpacker_trips", scope: "trip", trip: tripId, enabled: true });
      await ctx.pool.query("DROP FUNCTION control_plane.feature_enabled(text, text)");
      const chatId = await startInterview(ctx, tripId);
      assert.equal((await uiOf(ctx.pool, chatId)).backpacker_trips, undefined, "fail safe: off");
      const answered = await submitAnswerForChat(ctx.pool, chatId, "trip_type", "friends");
      assert.ok(answered.ok);
      assert.equal(answered.view.nextQuestion?.id, "destination");
    });
  });
});

describe("a one-person trip, through the session", () => {
  test("AC-7, AC-8: the organizer is settled without asking, food needs are not scoped, and the intake confirms", { skip: SKIP }, async () => {
    await withDb(async (ctx) => {
      const chatId = await startInterview(ctx, await newTrip(ctx));
      for (const [id, optionId, text] of [
        ["trip_type", "solo", undefined], ["destination", null, "Peru"], ["departure_date", null, "2027-03-01"], ["return_date", null, "2027-03-20"],
      ] as const) {
        const r = await submitAnswerForChat(ctx.pool, chatId, id, optionId, text);
        assert.ok(r.ok, `${id}: ${JSON.stringify(r)}`);
      }
      const withRoster = await submitAnswerForChat(ctx.pool, chatId, "travelers", null, undefined, [{ name: "Dana" }]);
      assert.ok(withRoster.ok, JSON.stringify(withRoster));
      const held = (await answersForChat(ctx.pool, chatId))!.answers;
      assert.deepEqual(held.organizer_identity, { kind: "text", schema_version: held.trip_type!.schema_version, text: "Dana" }, "AC-7: derived, not asked");
      assert.ok(!withRoster.view.nextQuestion || withRoster.view.nextQuestion.id !== "organizer_identity");

      // Food: ticked, and neither follow-up is ever asked.
      const dietary = await submitAnswerForChat(ctx.pool, chatId, "dietary", null, undefined, undefined, ["vegan"]);
      assert.ok(dietary.ok);
      const state = await questionStateForChat(ctx.pool, chatId);
      assert.ok(state && !state.outstanding.includes("dietary_scope") && !state.outstanding.includes("dietary_visibility"));
      assert.ok(!dietary.view.optionalRemaining.some((q) => q.id.startsWith("dietary_")));

      // The roster later changes to another single name: the organizer follows.
      const renamed = await submitAnswerForChat(ctx.pool, chatId, "travelers", null, undefined, [{ name: "Omri" }]);
      assert.ok(renamed.ok);
      const after = (await answersForChat(ctx.pool, chatId))!.answers.organizer_identity as { text: string };
      assert.equal(after.text, "Omri", "AC-7: re-derived");
    });
  });

  test("two travellers: the organizer is asked, as ever", { skip: SKIP }, async () => {
    await withDb(async (ctx) => {
      const chatId = await startInterview(ctx, await newTrip(ctx));
      const roster = await submitAnswerForChat(ctx.pool, chatId, "travelers", null, undefined, [{ name: "Dana" }, { name: "Omri" }]);
      assert.ok(roster.ok);
      const held = (await answersForChat(ctx.pool, chatId))!.answers;
      assert.equal(held.organizer_identity, undefined, "not derived for two people");
    });
  });

  test("a solo trip confirms end to end with a one-name roster and no age or family (AC-9)", { skip: SKIP }, async () => {
    await withDb(async (ctx) => {
      const chatId = await startInterview(ctx, await newTrip(ctx));
      for (const [id, optionId, text] of [
        ["trip_type", "solo", undefined], ["destination", null, "Peru"], ["departure_date", null, "2027-03-01"],
        ["return_date", null, "2027-03-20"], ["bot_name", null, "Rio"], ["bot_gender", "neutral", undefined], ["bot_tone", "warm", undefined],
      ] as const) {
        const r = await submitAnswerForChat(ctx.pool, chatId, id, optionId, text);
        assert.ok(r.ok, `${id}: ${JSON.stringify(r)}`);
      }
      const stops = await submitAnswerForChat(ctx.pool, chatId, "phases", null, undefined, [{ name: "Cusco", name_en: "Cusco", start: "2027-03-01", end: "2027-03-20" }]);
      assert.ok(stops.ok, JSON.stringify(stops));
      const roster = await submitAnswerForChat(ctx.pool, chatId, "travelers", null, undefined, [{ name: "Dana" }]);
      assert.ok(roster.ok, JSON.stringify(roster));
      await setFinishRequestedForChat(ctx.pool, chatId, true);
      const confirmed = await confirmIntakeForChat(ctx.pool, chatId);
      assert.ok(confirmed.ok, `confirm failed: ${JSON.stringify(confirmed)}`);
      const stored = await ctx.pool.query<{ data: Record<string, { kind: string; option_id?: string }> }>(
        "SELECT data FROM control_plane.intake_versions WHERE id = $1", [confirmed.intakeVersionId]);
      assert.equal(stored.rows[0]!.data.trip_type!.option_id, "solo");
    });
  });
});

// The open-end half of the switch (docs/specs/sprint-10/x-backpacker-open-end.md, AC-10): read LIVE, never from the
// snapshot the session was started with, so a session that was already waiting at the return question when the switch
// was turned on sees it without a restart of the interview.
describe("AC-10: 'no end date yet' reads the switch live", () => {
  /** A session that carries no `backpacker_trips`: started before the switch was on, as the waiting traveller's was. */
  async function waitingSession(ctx: Ctx): Promise<{ tripId: string; chatId: string }> {
    const tripId = await newTrip(ctx);
    const chatId = await startInterview(ctx, tripId);
    assert.equal((await uiOf(ctx.pool, chatId)).backpacker_trips, undefined, "started with the switch off: nothing in the snapshot");
    for (const [id, optionId, text] of [["trip_type", "friends", undefined], ["destination", null, "Peru"], ["departure_date", null, "2027-03-01"]] as const) {
      const r = await submitAnswerForChat(ctx.pool, chatId, id, optionId, text);
      assert.ok(r.ok, `${id}: ${JSON.stringify(r)}`);
    }
    return { tripId, chatId };
  }
  const returnOf = async (pool: pg.Pool, chatId: string) => (await answersForChat(pool, chatId))!.answers.return_date;

  test("off: 'open' is refused as any other non-date text, and nothing is stored", { skip: SKIP }, async () => {
    await withDb(async (ctx) => {
      const { chatId } = await waitingSession(ctx);
      const refused = await submitAnswerForChat(ctx.pool, chatId, "return_date", "open");
      assert.equal(refused.ok, false, JSON.stringify(refused));
      assert.equal(await returnOf(ctx.pool, chatId), undefined);
    });
  });

  test("switched on after the session started: open is accepted, the style and budget questions are NOT added", { skip: SKIP }, async () => {
    await withDb(async (ctx) => {
      const { tripId, chatId } = await waitingSession(ctx);
      const set = await setFeatureSwitch(ctx.pool, { switch: "backpacker_trips", scope: "trip", trip: tripId, enabled: true });
      assert.ok(set.ok, JSON.stringify(set));

      const open = await submitAnswerForChat(ctx.pool, chatId, "return_date", "open");
      assert.ok(open.ok, JSON.stringify(open));
      const held = await returnOf(ctx.pool, chatId);
      assert.equal(held?.kind, "choice");
      assert.equal(held?.kind === "choice" ? held.option_id : undefined, "open");

      assert.equal((await uiOf(ctx.pool, chatId)).backpacker_trips, undefined, "the snapshot is untouched: it still governs the style questions");
      const state = await questionStateForChat(ctx.pool, chatId);
      assert.ok(state && !state.outstanding.includes("trip_style") && !state.outstanding.includes("daily_budget"), "style and budget are not added to a running session");
      assert.ok(!open.view.optionalRemaining.some((q) => q.id === "trip_style" || q.id === "daily_budget"));
    });
  });

  test("switched off again: an answer already given is not taken back", { skip: SKIP }, async () => {
    await withDb(async (ctx) => {
      const { tripId, chatId } = await waitingSession(ctx);
      await setFeatureSwitch(ctx.pool, { switch: "backpacker_trips", scope: "trip", trip: tripId, enabled: true });
      assert.ok((await submitAnswerForChat(ctx.pool, chatId, "return_date", "open")).ok);
      await setFeatureSwitch(ctx.pool, { switch: "backpacker_trips", scope: "trip", trip: tripId, enabled: false });
      const held = await returnOf(ctx.pool, chatId);
      assert.equal(held?.kind === "choice" ? held.option_id : undefined, "open", "kept");
      const view = await getSessionForChat(ctx.pool, chatId);
      assert.ok(view.ok);
      assert.notEqual(view.view.nextQuestion?.id, "return_date", "still satisfied");
    });
  });

  test("a switch read that fails reads as off, and does not abort the answer's transaction", { skip: SKIP }, async () => {
    await withDb(async (ctx) => {
      const { tripId, chatId } = await waitingSession(ctx);
      await setFeatureSwitch(ctx.pool, { switch: "backpacker_trips", scope: "trip", trip: tripId, enabled: true });
      await ctx.pool.query("DROP FUNCTION control_plane.feature_enabled(text, text)");
      const refused = await submitAnswerForChat(ctx.pool, chatId, "return_date", "open");
      assert.equal(refused.ok, false, "no resolver: off");
      // The transaction was not poisoned: an ordinary dated answer goes through on the same code path.
      const day = await submitAnswerForChat(ctx.pool, chatId, "return_date", null, "2027-03-20");
      assert.ok(day.ok, JSON.stringify(day));
    });
  });
});
