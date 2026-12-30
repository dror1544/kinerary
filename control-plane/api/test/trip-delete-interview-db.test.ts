/**
 * Trip delete, slice S2, the interview side of AC-15 ("no live token or code remains"; docs/specs/sprint-10/x-trip-delete.md).
 *
 * Three moments. ASKED (marked, the site still up): no NEW interview starts and no new interview link is made; one already running goes on
 * until the close. REMOVED (marked and retired): every session token answers as an unknown token does, for reads, writes and a paused
 * interview alike. And the same chat can then start an interview for a different trip.
 *
 * "Removed" is the mark AND the retired slug. A retired slug with no mark is an operator's clear and is untouched here.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type pg from "pg";
import { buildApp, type ChatRoutingDependencies, type InterviewDependencies } from "../src/app.js";
import { startFromDeepLink } from "../src/chat-router.js";
import { issueEnrollment, replaceEnrollment } from "../src/enrollment.js";
import {
  confirmIntakeForChat, getSessionForAgent, saveSourceDocumentForChat, startSession, submitAnswer, submitAnswerForAgent,
} from "../src/interview.js";
import { answerLinkRequest } from "../src/organizer-link-approval.js";
import { DEFAULT_STRINGS, dispatchUpdate } from "../src/relay/dispatch.js";
import type { TelegramUpdate } from "../src/relay/normalize.js";
import { applyDecision } from "../src/relay/poller.js";
import { issueSecondaryOrganizerToken, redeemSecondaryOrganizerToken } from "../src/secondary-organizers.js";
import { issueTelegramLinkToken, redeemTelegramLinkToken } from "../src/telegram-link-token.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { evidence, profile } from "./support/trip-delete-fixture.js";
import { freshDatabase, mkMember, mkTrip, mkUser, uid } from "./support/whatsapp-fixture.js";

const SKIP = !testDatabaseUrl();
const hex = (n = 8) => randomBytes(n).toString("hex");
const BIND_KEY = "test-bind-key";

let pool: pg.Pool;
let app: ReturnType<typeof buildApp>;
let chatSeq = 770_000_000;
const nextChat = () => String(++chatSeq);

const mark = (tripId: string) => pool.query("UPDATE control_plane.trips SET deletion_requested_at = now() WHERE id = $1", [tripId]);
const retire = (tripId: string) => pool.query("UPDATE control_plane.trips SET slug = 'retired-' || slug || '-20261230' WHERE id = $1", [tripId]);
const remove = async (tripId: string) => { await mark(tripId); await retire(tripId); };
/** What the teardown's database step leaves behind for the interview, besides the two marks above. Its own suites prove the statements. */
async function closeAsTeardown(tripId: string): Promise<void> {
  await pool.query("UPDATE control_plane.interview_enrollments SET state = 'revoked' WHERE trip_id = $1 AND state = 'issued'", [tripId]);
  await pool.query("UPDATE control_plane.intake_sessions SET expired_at = now() WHERE trip_id = $1 AND expired_at IS NULL AND state <> 'confirmed'", [tripId]);
  await remove(tripId);
}

async function organizer(): Promise<string> { return mkUser(pool, "kin.test+local"); }

/** A draft trip of `userId` with an unused interview link. */
async function draft(userId?: string) {
  const owner = userId ?? await organizer();
  const tripId = await mkTrip(pool, { title: "Kyoto", lifecycle: "draft", profile: null });
  await mkMember(pool, tripId, owner, "owner");
  const issued = await issueEnrollment(pool, owner, tripId, { enrollmentTtlSeconds: 3600 });
  assert.ok(issued.ok);
  return { userId: owner, tripId, link: issued.token, enrollmentId: issued.enrollmentId };
}

/** A draft whose interview is running, with the web path's session token. */
async function interviewing() {
  const d = await draft();
  const started = await startSession(pool, d.link);
  assert.ok(started.ok, JSON.stringify(started));
  return { ...d, sessionId: started.sessionId, token: started.sessionToken };
}

const sessionRow = async (sessionId: string) => (await pool.query(
  "SELECT state, answers, source_document, updated_at::text AS updated_at, expired_at::text AS expired_at FROM control_plane.intake_sessions WHERE id = $1",
  [sessionId])).rows[0];
const count = async (sql: string, params: unknown[] = []) => (await pool.query(`SELECT count(*)::int AS n FROM ${sql}`, params)).rows[0].n as number;
const enrollmentStates = async (tripId: string) => (await pool.query(
  "SELECT state FROM control_plane.interview_enrollments WHERE trip_id = $1 ORDER BY state", [tripId])).rows.map((r) => r.state as string);

async function answerEveryRequired(token: string): Promise<void> {
  const say = async (id: string, value: string | null, data?: unknown) => {
    const answered = await submitAnswer(pool, token, id, value, undefined, undefined, data);
    assert.ok(answered.ok, `${id}: ${JSON.stringify(answered)}`);
  };
  await say("trip_type", "family");
  await say("destination", "Japan");
  await say("departure_date", "2027-09-06");
  await say("return_date", "2027-09-20");
  await say("travelers", null, [{ name: "Test Traveler", age: 30, family: "Test" }]);
  await say("bot_name", "Rio");
  await say("bot_gender", "neutral");
  await say("bot_tone", "warm");
  await say("organizer_identity", "Test Traveler");
  await say("phases", null, [{ name: "Test City", start: "2027-09-06", end: "2027-09-20" }]);
}

/** Every route a session token opens. */
function tokenRoutes(sessionId: string) {
  const at = (tail: string) => `/v1/interview/${sessionId}${tail}`;
  return [
    { name: "read", method: "GET" as const, url: at("") },
    { name: "answer", method: "POST" as const, url: at("/answer"), payload: { questionId: "trip_type", optionId: "family" } },
    { name: "confirm", method: "POST" as const, url: at("/confirm"), payload: {} },
    { name: "consular read", method: "POST" as const, url: at("/consular"), payload: { destination: "Japan", homeCountry: "Israel" } },
    { name: "consular write", method: "POST" as const, url: at("/consular"), payload: { destination: "Japan", homeCountry: "Israel", contacts: [{ name: "Embassy", phone: "+1 555 0100" }] } },
    { name: "source document", method: "POST" as const, url: at("/source-document"), payload: { text: "Day 1: arrive", filename: "plan.txt" } },
    { name: "venue links", method: "POST" as const, url: at("/venue-links"), payload: { destination: "Japan", deferred: ["A Museum"] } },
    { name: "model usage", method: "POST" as const, url: at("/model-usage"), payload: { service: "interview", outcome: "ok" } },
  ];
}
type TokenRoute = ReturnType<typeof tokenRoutes>[number];
const hit = (route: TokenRoute, token: string) => app.inject({
  method: route.method, url: route.url, headers: { authorization: `Bearer ${token}` }, ...("payload" in route ? { payload: route.payload } : {}),
});

async function assertLikeUnknown(sessionId: string, token: string, label: string): Promise<void> {
  for (const route of tokenRoutes(sessionId)) {
    const got = await hit(route, token);
    const unknown = await hit(route, `never-issued-${hex()}`);
    evidence(`${label}, ${route.name}, the old token`, got);
    evidence(`${label}, ${route.name}, an unknown token`, unknown);
    assert.ok(unknown.statusCode === 401 || unknown.statusCode === 404, `${route.name}: ${unknown.statusCode}`);
    assert.deepEqual([got.statusCode, got.body], [unknown.statusCode, unknown.body], `${label}: ${route.name}`);
  }
}

describe("trip delete: the interview", { skip: SKIP }, () => {
  before(async () => {
    pool = await freshDatabase();
    app = buildApp(profile, {
      interview: { db: pool, config: { enrollmentTtlSeconds: 3600 } } satisfies InterviewDependencies,
      chatRouting: { db: pool, apiKey: BIND_KEY } satisfies ChatRoutingDependencies,
    });
  });
  after(async () => { await app.close(); await pool.end(); });

  // ── session tokens, once removed ───────────────────────────────────────────────────────────────────────────────────────────

  for (const kind of ["running", "paused", "confirmed"] as const) {
    test(`a removed trip: a ${kind} interview's token answers every route as an unknown token does, and writes nothing`, async () => {
      const s = await interviewing();
      if (kind === "paused") await pool.query("UPDATE control_plane.intake_sessions SET expired_at = now() WHERE id = $1", [s.sessionId]);
      if (kind === "confirmed") {
        await pool.query("UPDATE control_plane.intake_sessions SET state = 'confirmed' WHERE id = $1", [s.sessionId]);
        await pool.query(
          `INSERT INTO control_plane.intake_versions(id, trip_id, version, artifact_ref, digest, confirmed_at, schema_version, data)
           VALUES ($1, $2, 1, $3, $4, now(), 1, '{}'::jsonb)`,
          [uid("intk"), s.tripId, `intake:sessions:${s.sessionId}:v1`, `sha256:${hex(32)}`]);
      }
      const read = tokenRoutes(s.sessionId)[0]!;
      assert.equal((await hit(read, s.token)).statusCode, 200, "before anything is asked the token reads");
      await mark(s.tripId);
      assert.equal((await hit(read, s.token)).statusCode, 200, "asked for, not yet removed: still live");
      await retire(s.tripId);

      const before = [await sessionRow(s.sessionId), await count("control_plane.country_reference"), await count("control_plane.venue_links")];
      await assertLikeUnknown(s.sessionId, s.token, `removed trip, ${kind}`);
      assert.deepEqual([await sessionRow(s.sessionId), await count("control_plane.country_reference"), await count("control_plane.venue_links")], before);
    });
  }

  test("a retired slug with no mark (an operator's clear): the token works as before", async () => {
    const s = await interviewing();
    await retire(s.tripId);
    const [read, answer] = tokenRoutes(s.sessionId);
    assert.equal((await hit(read!, s.token)).statusCode, 200);
    assert.equal((await hit(answer!, s.token)).statusCode, 200);
  });

  test("a write that was waiting for the session row while the removal committed is refused", async () => {
    const s = await interviewing();
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM control_plane.intake_sessions WHERE id = $1 FOR UPDATE", [s.sessionId]);
      await holder.query("UPDATE control_plane.trips SET deletion_requested_at = now(), slug = 'retired-' || slug || '-20261230' WHERE id = $1", [s.tripId]);
      const write = submitAnswer(pool, s.token, "trip_type", "family");
      for (let i = 0; ; i++) {
        const waiting = await count("pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
        if (waiting > 0) break;
        assert.ok(i < 200, "the write never reached the lock");
        await new Promise((r) => setTimeout(r, 25));
      }
      await holder.query("COMMIT");
      assert.deepEqual(await write, { ok: false, reason: "NOT_FOUND" });
    } finally {
      holder.release();
    }
  });

  test("a removed trip: what is addressed by chat finds nothing either", async () => {
    const d = await draft();
    const chat = nextChat();
    const started = await startFromDeepLink(pool, chat, d.link);
    assert.equal(started.kind, "started");
    const sessionId = (started as { sessionId: string }).sessionId;
    await pool.query("INSERT INTO control_plane.interview_agent_turns(id, session_id, chat_id, expires_at) VALUES ($1, $2, $3, now() + interval '1 hour')",
      [uid("turn"), sessionId, chat]);
    assert.ok((await getSessionForAgent(pool, chat)).ok, "before the removal the agent reads");
    await remove(d.tripId);

    const before = await sessionRow(sessionId);
    assert.deepEqual(await getSessionForAgent(pool, chat), { ok: false, reason: "NOT_FOUND" });
    assert.deepEqual(await submitAnswerForAgent(pool, chat, "trip_type", "family"), { ok: false, reason: "NOT_FOUND" });
    assert.deepEqual(await confirmIntakeForChat(pool, chat), { ok: false, reason: "NOT_FOUND" });
    assert.deepEqual(await saveSourceDocumentForChat(pool, chat, "Day 1"), { ok: false, reason: "NOT_FOUND" });
    assert.deepEqual(await sessionRow(sessionId), before);
  });

  // Both ways a live interview's message is routed: answered by the router, or forwarded to an interviewer profile.
  for (const [options, turn] of [[{}, "interview_text"], [{ interviewerProfile: "intake" }, "interview_to_gateway"]] as const) {
  test(`a removed trip: what the person writes to the bot afterwards is no interview turn, and is offered no new link (${turn})`, async () => {
    const d = await draft();
    const chat = nextChat();
    assert.equal((await startFromDeepLink(pool, chat, d.link)).kind, "started");
    const write = () => dispatchUpdate(pool, {
      update_id: 1, message: { message_id: 7, from: { id: Number(chat), first_name: "X" }, chat: { id: chat, type: "private" }, text: "hello" },
    } as unknown as TelegramUpdate, DEFAULT_STRINGS, () => {}, {}, options);
    assert.equal((await write()).kind, turn, "before the removal it is a turn of the interview");
    await closeAsTeardown(d.tripId);

    const sent: string[] = [];
    const decision = await write();
    await applyDecision(decision, {
      db: pool, connector: { pushInbound: () => true }, log: () => {},
      telegram: { sendMessage: async (p: { text: string }) => { sent.push(p.text); return { ok: true as const, messageId: "1" }; } },
    } as unknown as Parameters<typeof applyDecision>[1]);
    assert.deepEqual([decision.kind, sent], ["reply", [DEFAULT_STRINGS.unbound]]);
  });
  }

  // ── asked, not yet removed ─────────────────────────────────────────────────────────────────────────────────────────────────

  test("a marked trip: no new interview, by web, by deep link or by the bot's bind route, and the link is not spent", async () => {
    const d = await draft();
    await mark(d.tripId);
    const web = await app.inject({ method: "POST", url: "/v1/interview", headers: { authorization: `Bearer ${d.link}` }, payload: {} });
    evidence("marked trip, POST /v1/interview", web);
    assert.deepEqual([web.statusCode, web.json()], [409, { error: "TRIP_NOT_DRAFT" }]);
    assert.deepEqual(await startFromDeepLink(pool, nextChat(), d.link), { kind: "rejected", reason: "TRIP_NOT_DRAFT" });
    const bind = await app.inject({ method: "POST", url: "/internal/telegram-interviews/bind", headers: { "x-api-key": BIND_KEY }, payload: { chatId: nextChat(), enrollmentToken: d.link } });
    evidence("marked trip, POST /internal/telegram-interviews/bind", bind);
    assert.deepEqual([bind.statusCode, bind.json()], [409, { error: "TRIP_NOT_DRAFT" }]);

    assert.equal(await count("control_plane.intake_sessions WHERE trip_id = $1", [d.tripId]), 0);
    assert.deepEqual(await enrollmentStates(d.tripId), ["issued"]);
    assert.equal((await pool.query("SELECT lifecycle_state FROM control_plane.trips WHERE id = $1", [d.tripId])).rows[0].lifecycle_state, "draft");
  });

  for (const [label, take] of [["marked", mark], ["removed", remove]] as const) {
    test(`a ${label} trip: no interview link is issued or replaced`, async () => {
      const d = await draft();
      await take(d.tripId);
      assert.deepEqual(await replaceEnrollment(pool, d.userId, d.tripId, d.enrollmentId, { enrollmentTtlSeconds: 3600 }), { ok: false, reason: "TRIP_NOT_DRAFT" });
      await pool.query("UPDATE control_plane.interview_enrollments SET state = 'revoked' WHERE trip_id = $1", [d.tripId]);
      assert.deepEqual(await issueEnrollment(pool, d.userId, d.tripId, { enrollmentTtlSeconds: 3600 }), { ok: false, reason: "TRIP_NOT_DRAFT" });
      assert.deepEqual(await enrollmentStates(d.tripId), ["revoked"]);
    });
  }

  test("a marked trip: a paused interview is not resumed, and the link meant to resume it is neither spent nor revoked", async () => {
    const s = await interviewing();
    await pool.query("UPDATE control_plane.intake_sessions SET expired_at = now() WHERE id = $1", [s.sessionId]);
    const resume = await issueEnrollment(pool, s.userId, s.tripId, { enrollmentTtlSeconds: 3600 });
    assert.ok(resume.ok, "a paused interview gets a new link");
    await mark(s.tripId);
    assert.deepEqual(await startFromDeepLink(pool, nextChat(), resume.token), { kind: "rejected", reason: "TRIP_NOT_DRAFT" });
    assert.deepEqual(await issueEnrollment(pool, s.userId, s.tripId, { enrollmentTtlSeconds: 3600 }), { ok: false, reason: "TRIP_NOT_DRAFT" });
    assert.equal(await count("control_plane.intake_sessions WHERE trip_id = $1", [s.tripId]), 1);
    assert.deepEqual(await enrollmentStates(s.tripId), ["consumed", "issued"]);
  });

  test("a removed trip: an interview link from before answers as a revoked link, and starts nothing", async () => {
    const d = await draft();
    await closeAsTeardown(d.tripId);
    const web = await app.inject({ method: "POST", url: "/v1/interview", headers: { authorization: `Bearer ${d.link}` }, payload: {} });
    evidence("removed trip, POST /v1/interview, the old link", web);
    assert.deepEqual([web.statusCode, web.json()], [409, { error: "REVOKED" }]);
    assert.deepEqual(await startFromDeepLink(pool, nextChat(), d.link), { kind: "rejected", reason: "INVALID_TOKEN" });
    assert.equal(await count("control_plane.intake_sessions WHERE trip_id = $1", [d.tripId]), 0);
  });

  test("a marked trip: the interview already running goes on until the close, and confirming it starts no build", async () => {
    const s = await interviewing();
    await mark(s.tripId);
    const answered = await submitAnswer(pool, s.token, "trip_type", "family");
    assert.ok(answered.ok, JSON.stringify(answered));
    // Confirmed through the real route, so what follows is what a confirmation really leaves behind.
    await answerEveryRequired(s.token);
    const confirmed = await app.inject({ method: "POST", url: `/v1/interview/${s.sessionId}/confirm`, headers: { authorization: `Bearer ${s.token}` }, payload: {} });
    assert.equal(confirmed.statusCode, 200, confirmed.body);
    assert.equal(await count("control_plane.plans WHERE trip_id = $1", [s.tripId]), 0);
    assert.equal(await count("control_plane.jobs WHERE trip_id = $1", [s.tripId]), 0);
  });

  // ── a link request: the second Telegram account ────────────────────────────────────────────────────────────────────────────

  /** An organizer bound to chat `t0`, a second trip's link opened by `t1`, and the question that put to `t0`. */
  async function pendingRequest(beforeOpen?: (tripId: string) => Promise<unknown>) {
    const userId = await organizer();
    const first = await draft(userId);
    const t0 = nextChat(), t1 = nextChat();
    assert.equal((await startFromDeepLink(pool, t0, first.link)).kind, "started");
    await pool.query("UPDATE control_plane.intake_sessions SET expired_at = now() WHERE telegram_chat_id = $1", [t0]);
    const second = await draft(userId);
    await beforeOpen?.(second.tripId);
    const outcome = await startFromDeepLink(pool, t1, second.link);
    const request = (await pool.query("SELECT id, state FROM control_plane.organizer_link_requests WHERE trip_id = $1", [second.tripId])).rows[0];
    return { ...second, t0, t1, outcome, request: request as { id: string; state: string } | undefined };
  }
  const approve = (r: { request?: { id: string }; t0: string }) => answerLinkRequest(pool, { requestId: r.request!.id, choice: "approve", chatId: r.t0, fromId: r.t0 });

  test("a marked trip: a forwarded link opens no request and asks nobody", async () => {
    const r = await pendingRequest(mark);
    assert.deepEqual(r.outcome, { kind: "rejected", reason: "TRIP_NOT_DRAFT" });
    assert.equal(r.request, undefined);
  });

  test("a marked trip: approving a request from before the mark starts nothing and leaves the approver linked", async () => {
    const r = await pendingRequest();
    assert.equal(r.outcome.kind, "other_organizer");
    assert.equal(r.request!.state, "pending");
    await mark(r.tripId);
    const linked = () => count("control_plane.telegram_organizer_trip_links WHERE revoked_at IS NOT NULL AND user_id = $1", [r.userId]);
    const revokedBefore = await linked();
    assert.deepEqual(await approve(r), { kind: "not_applicable" });
    assert.equal(await linked(), revokedBefore);
    assert.equal(await count("control_plane.intake_sessions WHERE trip_id = $1", [r.tripId]), 0);
    assert.deepEqual(await enrollmentStates(r.tripId), ["issued"]);
  });

  test("a removed trip: a request from before is no longer open", async () => {
    const r = await pendingRequest();
    await closeAsTeardown(r.tripId);
    assert.deepEqual(await approve(r), { kind: "not_pending" });
    assert.equal(await count("control_plane.intake_sessions WHERE trip_id = $1", [r.tripId]), 0);
  });

  // ── the other tokens a removed trip had out ────────────────────────────────────────────────────────────────────────────────

  test("a removed trip: the owner's Telegram link and a co-organizer link from before are refused, and none is issued", async () => {
    const d = await draft();
    const linkToken = await issueTelegramLinkToken(pool, { userId: d.userId, tripId: d.tripId });
    const secondary = await issueSecondaryOrganizerToken(pool, { userId: d.userId, tripId: d.tripId });
    assert.ok(linkToken.ok && secondary.ok);
    await remove(d.tripId);

    assert.deepEqual(await redeemTelegramLinkToken(pool, linkToken.token, nextChat()), { ok: false, reason: "INVALID" });
    assert.deepEqual(await redeemSecondaryOrganizerToken(pool, secondary.token, nextChat()), { ok: false, reason: "INVALID" });
    assert.deepEqual(await issueTelegramLinkToken(pool, { userId: d.userId, tripId: d.tripId }), { ok: false, reason: "NOT_FOUND" });
    assert.deepEqual(await issueSecondaryOrganizerToken(pool, { userId: d.userId, tripId: d.tripId }), { ok: false, reason: "NOT_FOUND" });
    assert.equal(await count("control_plane.telegram_organizer_trip_links WHERE trip_id = $1", [d.tripId]), 0);
    assert.equal(await count("control_plane.trip_secondary_organizers WHERE trip_id = $1", [d.tripId]), 0);
  });

  // ── the chat the bot bound an interview to ─────────────────────────────────────────────────────────────────────────────────

  const bind = (chatId: string, enrollmentToken: string) => app.inject({
    method: "POST", url: "/internal/telegram-interviews/bind", headers: { "x-api-key": BIND_KEY }, payload: { chatId, enrollmentToken },
  });
  const bindingsOf = async (chatId: string) => (await pool.query(
    "SELECT trip_id, state FROM control_plane.telegram_interview_bindings WHERE chat_id = $1", [chatId])).rows;

  const unlinkThenRemove = async (tripId: string) => {
    await pool.query("UPDATE control_plane.telegram_interview_bindings SET state = 'revoked' WHERE trip_id = $1", [tripId]);
    await closeAsTeardown(tripId);
  };
  for (const [label, take] of [
    ["the row as the close leaves it", closeAsTeardown],
    ["the row revoked by an Unlink before the removal", unlinkThenRemove],
  ] as const) {
    test(`after a removal the same chat starts an interview for a different trip (${label})`, async () => {
      const gone = await draft(), next = await draft(gone.userId);
      const chat = nextChat();
      assert.equal((await bind(chat, gone.link)).statusCode, 201);
      await take(gone.tripId);
      const again = await bind(chat, next.link);
      evidence(`bind for another trip, ${label}`, {
        statusCode: again.statusCode, headers: again.headers, body: again.body.replace(/"sessionToken":"[^"]+"/, '"sessionToken":"<withheld>"'),
      });
      assert.equal(again.statusCode, 201, again.body);
      assert.deepEqual(await bindingsOf(chat), [{ trip_id: next.tripId, state: "active" }]);
    });
  }

  test("a chat bound to a live trip is still refused, and the second link is not spent", async () => {
    const first = await draft(), second = await draft(first.userId);
    const chat = nextChat();
    assert.equal((await bind(chat, first.link)).statusCode, 201);
    const again = await bind(chat, second.link);
    assert.deepEqual([again.statusCode, again.json()], [409, { error: "CHAT_ALREADY_BOUND" }]);
    assert.deepEqual(await enrollmentStates(second.tripId), ["issued"]);
    await mark(first.tripId);
    assert.equal((await bind(chat, second.link)).statusCode, 409, "asked for, not yet removed");
    assert.deepEqual(await bindingsOf(chat), [{ trip_id: first.tripId, state: "active" }]);
  });

  test("an operator's teardown (retired, no mark) leaves the chat's binding as it was: refused up front, the link not spent", async () => {
    const first = await draft(), second = await draft(first.userId);
    const chat = nextChat();
    assert.equal((await bind(chat, first.link)).statusCode, 201);
    await retire(first.tripId);
    const again = await bind(chat, second.link);
    assert.deepEqual([again.statusCode, again.json()], [409, { error: "CHAT_ALREADY_BOUND" }]);
    assert.deepEqual(await enrollmentStates(second.tripId), ["issued"]);
    assert.deepEqual(await bindingsOf(chat), [{ trip_id: first.tripId, state: "active" }]);
  });

  test("after a close the same chat opens a deep link for a different trip", async () => {
    const gone = await draft(), next = await draft(gone.userId);
    const chat = nextChat();
    assert.equal((await startFromDeepLink(pool, chat, gone.link)).kind, "started");
    await closeAsTeardown(gone.tripId);
    const again = await startFromDeepLink(pool, chat, next.link);
    assert.equal(again.kind, "started", JSON.stringify(again));
  });
});
