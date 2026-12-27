/**
 * Trip delete, slice S2 (docs/specs/sprint-10/x-trip-delete.md): the request, `POST /v1/trips/:id/remove`, and its race against a build.
 * AC-1 to AC-5 on the route that changes something, AC-7 (TRIP_BUSY) and AC-8 (one winner, two connections, both orders).
 * The teardown itself is the host's (tests/scripts/) and the worker's.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { claimJob } from "../src/job-queue.js";
import { issueApproval } from "../src/plan-approval.js";
import { generatePlan, retryProvision } from "../src/planner.js";
import { PORTAL_SCOPE_POLICY } from "../src/portal-scope.js";
import { requestDeletion } from "../src/trip-deletion-request.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { call, evidence, makeApp, mkCast, type Sess, sessionWith, switchOn, telegramMintedSession, type TestApp } from "./support/trip-delete-fixture.js";
import { freshDatabase, uid } from "./support/whatsapp-fixture.js";

const SKIP = !testDatabaseUrl();
// The fixture release carries no manifest; without this generatePlan refuses it and every race below would be won by default.
process.env.CONTROL_PLANE_ALLOW_UNSEALED_RELEASE = "1";
const NAME = "Alsace Christmas";
const hex = (n: number) => randomBytes(n).toString("hex");

test("the route is classified 'account', so a Telegram-minted session is refused before any handler", () => {
  assert.equal(PORTAL_SCOPE_POLICY["POST /v1/trips/:id/remove"], "account");
});

describe("trip delete request", { skip: SKIP }, () => {
  let pool: pg.Pool;
  let app: TestApp;
  const clock = { now: new Date("2026-12-25T12:00:00Z") };
  before(async () => {
    pool = await freshDatabase(); app = makeApp(pool, clock).app;
    await pool.query(
      `INSERT INTO control_plane.releases(id, source_revision, artifact_digest, application_schema, data_schema_min, data_schema_max, status, promoted_to_available_at, promoted_by)
       VALUES ($1, $2, $3, 1, 1, 1, 'available', now(), 'test:fixture')`, [uid("rls"), hex(20), `sha256:${hex(32)}`]);
  });
  after(async () => { await app.close(); await pool.end(); });

  const remove = (session: Sess | null, tripId: string, body: unknown = { name: NAME }, headers: Record<string, string> = {}) =>
    call(app, session, "POST", `/v1/trips/${tripId}/remove`, body, headers);
  async function ready(lifecycle = "ready_private", on = true) {
    const cast = await mkCast(pool, { lifecycle });
    if (on) await switchOn(pool, cast.tripId);
    return { ...cast, owner: await sessionWith(pool, cast.ownerId, "password") };
  }
  const requests = async (tripId: string) => (await pool.query("SELECT * FROM control_plane.trip_deletion_requests WHERE trip_id = $1", [tripId])).rows;
  async function untouched(tripId: string) {
    assert.equal((await requests(tripId)).length, 0, "no request was written");
    assert.equal((await pool.query("SELECT deletion_requested_at FROM control_plane.trips WHERE id = $1", [tripId])).rows[0].deletion_requested_at, null);
    assert.equal((await pool.query("SELECT 1 FROM control_plane.audit_events WHERE target_ref = $1 AND action = 'trip.deletion_requested'", [tripId])).rowCount, 0);
  }

  test("a built trip: one remove_all request, the mark, an audit row with ids only, and 202 no-store", async () => {
    const f = await ready();
    const r = await remove(f.owner, f.tripId, { name: "  alsace CHRISTMAS " });
    evidence("owner POST remove, built trip", r);
    assert.equal(r.statusCode, 202, r.body);
    assert.equal(r.headers["cache-control"], "private, no-store");
    const [row, ...more] = await requests(f.tripId);
    assert.equal(more.length, 0);
    assert.deepEqual(r.json(), { id: f.tripId, requestId: row.id, choice: "remove_all", state: "requested" });
    assert.deepEqual([row.state, row.requested_by, row.sign_in_method, row.running_now, row.safe_word_confirmed, row.lease_owner, row.closed_at, row.purge_after],
      ["requested", f.ownerId, "password", false, false, null, null, null]);
    assert.notEqual((await pool.query("SELECT deletion_requested_at FROM control_plane.trips WHERE id = $1", [f.tripId])).rows[0].deletion_requested_at, null);
    const audit = await pool.query("SELECT actor_ref, evidence FROM control_plane.audit_events WHERE target_ref = $1 AND action = 'trip.deletion_requested'", [f.tripId]);
    assert.deepEqual(audit.rows, [{ actor_ref: f.ownerId, evidence: { request: row.id, choice: "remove_all", running_now: false } }]);

    // Asked again: refused, and still one request. The preview offers nothing more.
    const again = await remove(f.owner, f.tripId);
    assert.deepEqual([again.statusCode, again.json()], [409, { error: "DELETION_REQUESTED" }]);
    assert.equal((await requests(f.tripId)).length, 1);
    assert.deepEqual((await call(app, f.owner, "GET", `/v1/trips/${f.tripId}/deletion`)).json().choices, []);
  });

  test("a trip that was never built gets delete_draft, with no safe word even inside its dates", async () => {
    const f = await ready("draft");
    await pool.query("UPDATE control_plane.trips SET start_date = '2026-12-20', end_date = '2026-12-31' WHERE id = $1", [f.tripId]);
    const r = await remove(f.owner, f.tripId);
    assert.deepEqual([r.statusCode, r.json().choice], [202, "delete_draft"]);
    assert.equal((await requests(f.tripId))[0].running_now, false);
  });

  test("a trip with no title is confirmed by the name the dashboard shows", async () => {
    const f = await ready("draft");
    await pool.query("UPDATE control_plane.trips SET title = NULL, destination_label = 'Colmar' WHERE id = $1", [f.tripId]);
    assert.equal((await remove(f.owner, f.tripId, { name: "" })).statusCode, 400);
    await untouched(f.tripId);
    assert.equal((await remove(f.owner, f.tripId, { name: "colmar" })).statusCode, 202);
  });

  test("AC-1: with the switch off it is 404 for the owner too, and nothing changes", async () => {
    const f = await ready("ready_private", false);
    const r = await remove(f.owner, f.tripId);
    evidence("owner POST remove, switch OFF", r);
    assert.deepEqual([r.statusCode, r.json()], [404, { error: "NOT_FOUND" }]);
    await untouched(f.tripId);
  });

  test("AC-2: a co-organizer, a member, a stranger, another trip's owner and no session change nothing", async () => {
    const f = await ready();
    for (const [who, id] of [["co-organizer", f.coId], ["member", f.memberId], ["stranger", f.strangerId], ["other owner", f.otherOwnerId]] as const) {
      const r = await remove(await sessionWith(pool, id, "password"), f.tripId);
      evidence(`${who} POST remove`, r);
      assert.deepEqual([r.statusCode, r.json()], [404, { error: "NOT_FOUND" }], who);
    }
    const none = await remove(null, f.tripId, { name: NAME }, { authorization: "Bearer agent-key", "x-agent-key": "agent-key" });
    evidence("no session, an agent key, POST remove", none);
    assert.equal(none.statusCode, 401);
    const noCsrf = await remove({ ...f.owner, csrf: "wrong" }, f.tripId);
    evidence("owner without the CSRF token POST remove", noCsrf);
    assert.equal(noCsrf.statusCode, 403);
    await untouched(f.tripId);
  });

  test("AC-3: a Telegram-minted session and every session that is not a full one are refused 403", async () => {
    const f = await ready();
    const tg = await remove(await telegramMintedSession(pool, app, f.ownerId, f.tripId), f.tripId);
    evidence("owner on a Telegram-minted session POST remove", tg);
    assert.deepEqual([tg.statusCode, tg.json().error], [403, "ACCOUNT_SIGN_IN_REQUIRED"]);
    for (const method of [null, "email_link", "password_reset", "invite", "trip_password"] as const) {
      const r = await remove(await sessionWith(pool, f.ownerId, method), f.tripId);
      evidence(`owner signed in by ${method} POST remove`, r);
      assert.deepEqual([r.statusCode, r.json().error], [403, "FULL_SIGN_IN_REQUIRED"], String(method));
    }
    await untouched(f.tripId);
    assert.equal((await remove(await sessionWith(pool, f.ownerId, "google"), f.tripId)).statusCode, 202);
    assert.equal((await requests(f.tripId))[0].sign_in_method, "google");
  });

  test("AC-4, AC-5: a wrong name or a missing safe word is 400 and changes nothing; an open-ended trip under way asks for it too", async () => {
    for (const end of ["2026-12-31", null]) {
      const f = await ready();
      await pool.query("UPDATE control_plane.trips SET start_date = '2026-12-20', end_date = $2, plan_snapshot = '{\"meta\":{\"timezone\":\"Europe/Paris\"}}' WHERE id = $1", [f.tripId, end]);
      const cases: [unknown, string][] = [
        [{ name: "Alsace", safeWord: "DELETE" }, "NAME_MISMATCH"], [{ name: NAME }, "SAFE_WORD_MISMATCH"], [{ name: NAME, safeWord: "yes" }, "SAFE_WORD_MISMATCH"],
        [{ safeWord: "DELETE" }, "INVALID_REQUEST"], [{ name: NAME, safeWord: "DELETE", choice: "delete_draft" }, "INVALID_REQUEST"], [[NAME], "INVALID_REQUEST"],
      ];
      for (const [body, error] of cases) {
        const r = await remove(f.owner, f.tripId, body);
        assert.deepEqual([r.statusCode, r.json()], [400, { error }], JSON.stringify(body));
      }
      await untouched(f.tripId);
      const r = await remove(f.owner, f.tripId, { name: NAME, safeWord: "מחיקה" });
      assert.equal(r.statusCode, 202, r.body);
      const [row] = await requests(f.tripId);
      assert.deepEqual([row.running_now, row.safe_word_confirmed], [true, true]);
    }
  });

  // ── against a build ───────────────────────────────────────────────────────────────────────────────────────────────

  async function confirmed() {
    const f = await ready("intake_confirmed");
    await pool.query(
      `INSERT INTO control_plane.intake_versions(id, trip_id, version, artifact_ref, digest, confirmed_at, schema_version)
       VALUES ($1, $2, 1, 'intake:sessions:sess_test:v1', $3, now(), 1)`, [uid("intk"), f.tripId, `sha256:${hex(32)}`]);
    return f;
  }
  const ask = (f: { tripId: string; ownerId: string }) =>
    requestDeletion(pool, { tripId: f.tripId, userId: f.ownerId, signInMethod: "password", typedName: NAME, typedSafeWord: undefined, now: clock.now });
  const plan = (tripId: string) => generatePlan(pool, tripId, `corr_${hex(8)}`);

  test("AC-7: a job in any unfinished state answers 409 TRIP_BUSY and sets nothing; a finished one does not", async () => {
    const f = await confirmed();
    const made = await plan(f.tripId);
    assert.ok(made.ok);
    for (const state of ["waiting_for_user_action", "queued", "leased", "running"]) {
      await pool.query(
        `UPDATE control_plane.jobs SET state = $2::text, lease_owner = CASE WHEN $2::text IN ('leased', 'running') THEN 'w' END,
                lease_expires_at = CASE WHEN $2::text IN ('leased', 'running') THEN now() + interval '1 minute' END WHERE id = $1`, [made.jobId, state]);
      const r = await remove(f.owner, f.tripId);
      assert.deepEqual([r.statusCode, r.json()], [409, { error: "TRIP_BUSY" }], state);
      await untouched(f.tripId);
    }
    await pool.query("UPDATE control_plane.jobs SET state = 'failed', safe_error_code = 'TEST_FAILED', lease_owner = NULL, lease_expires_at = NULL WHERE id = $1", [made.jobId]);
    assert.equal((await remove(f.owner, f.tripId)).statusCode, 202);
  });

  test("AC-8: after a request, generatePlan, retryProvision, issueApproval and the claim all refuse, and leave the trip as it was", async () => {
    const f = await confirmed();
    assert.ok((await ask(f)).ok);
    assert.deepEqual(await plan(f.tripId), { ok: false, reason: "TRIP_DELETION_REQUESTED" });
    assert.equal((await pool.query("SELECT 1 FROM control_plane.jobs WHERE trip_id = $1", [f.tripId])).rowCount, 0);

    // A plan and job that somehow exist beside the mark: never approved, never claimed, never retried.
    const g = await confirmed();
    const made = await plan(g.tripId);
    assert.ok(made.ok);
    const mark = (on: boolean) => pool.query("UPDATE control_plane.trips SET deletion_requested_at = CASE WHEN $2 THEN now() END WHERE id = $1", [g.tripId, on]);
    await mark(true);
    assert.deepEqual(await issueApproval(pool, made.planId, `user:${g.ownerId}`, 3600, { operatorChatId: "1" }), { ok: false, reason: "TRIP_DELETION_REQUESTED" });
    const left = await pool.query(
      `SELECT p.status, j.state, (SELECT count(*)::int FROM control_plane.plan_approvals WHERE plan_id = p.id) AS approvals,
              (SELECT count(*)::int FROM control_plane.notification_outbox WHERE trip_id = p.trip_id) AS notices
         FROM control_plane.plans p JOIN control_plane.jobs j ON j.plan_id = p.id WHERE p.id = $1`, [made.planId]);
    assert.deepEqual(left.rows, [{ status: "pending_approval", state: "waiting_for_user_action", approvals: 0, notices: 0 }]);

    await mark(false);
    assert.ok((await issueApproval(pool, made.planId, `user:${g.ownerId}`, 3600)).ok);
    await mark(true);
    assert.deepEqual(await claimJob(pool, "worker-test", 60), { ok: false, reason: "NO_CLAIMABLE_JOB" });
    assert.deepEqual(await retryProvision(pool, g.tripId, `corr_${hex(8)}`), { ok: false, reason: "TRIP_DELETION_REQUESTED" });
    assert.equal((await pool.query("SELECT status FROM control_plane.plans WHERE id = $1", [made.planId])).rows[0].status, "approved", "a refused retry supersedes nothing");
    await mark(false);
    const claimed = await claimJob(pool, "worker-test", 60);
    assert.ok(claimed.ok, "without the mark the same job is claimable: the mark is what stopped it");
  });

  /** Holds the trips row from a third connection until both contenders are queued on it, in the order they were started. */
  async function queued<A, B>(tripId: string, first: () => Promise<A>, second: () => Promise<B>): Promise<[A, B]> {
    const waiting = async (n: number) => {
      for (let i = 0; i < 200; i++) {
        const r = await pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
        if (r.rows[0].n >= n) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.fail(`${n} connection(s) never queued on the trips row`);
    };
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM control_plane.trips WHERE id = $1 FOR UPDATE", [tripId]);
      const a = first(); await waiting(1);
      const b = second(); await waiting(2);
      await holder.query("COMMIT");
      return await Promise.all([a, b]);
    } finally { holder.release(); }
  }

  test("AC-8: a build and a request racing for the same trip leave exactly one winner, in both orders, ten times each", async () => {
    for (let round = 0; round < 10; round++) {
      const f = await confirmed();
      const [built, asked] = await queued(f.tripId, () => plan(f.tripId), () => ask(f));
      assert.equal(built.ok, true, "the build was first in line");
      assert.deepEqual(asked, { ok: false, reason: "TRIP_BUSY" });
      await untouched(f.tripId);

      const g = await confirmed();
      const [asked2, built2] = await queued(g.tripId, () => ask(g), () => plan(g.tripId));
      assert.equal(asked2.ok, true, "the request was first in line");
      assert.deepEqual(built2, { ok: false, reason: "TRIP_DELETION_REQUESTED" });
      assert.equal((await pool.query("SELECT 1 FROM control_plane.jobs WHERE trip_id = $1", [g.tripId])).rowCount, 0);
    }
  });

  test("AC-8: unordered, thirty times: never both, never neither, never a deadlock", async () => {
    for (let round = 0; round < 30; round++) {
      const f = await confirmed();
      const [asked, built] = await Promise.all([ask(f), plan(f.tripId)]);
      assert.notEqual(asked.ok, built.ok, JSON.stringify([asked, built]));
      if (!asked.ok) assert.equal(asked.reason, "TRIP_BUSY");
      if (!built.ok) assert.equal(built.reason, "TRIP_DELETION_REQUESTED");
    }
  });

  test("two requests at once: one is recorded, the other is told so", async () => {
    const f = await ready();
    const results = await queued(f.tripId, () => ask(f), () => ask(f));
    assert.deepEqual(results.map((r) => r.ok), [true, false]);
    assert.equal((await requests(f.tripId)).length, 1);
  });

  test("an owner who stopped being the owner while the request waited is refused under the lock", async () => {
    const f = await ready();
    await pool.query("UPDATE control_plane.trip_memberships SET dashboard_access = false WHERE trip_id = $1 AND user_id = $2", [f.tripId, f.ownerId]);
    assert.deepEqual(await ask(f), { ok: false, reason: "NOT_FOUND" });
    await untouched(f.tripId);
  });
});
