/**
 * Cancelled and postponed trips, slice S1 (docs/specs/sprint-10/x-trip-delete.md): AC-34, `PUT /v1/trips/:id/disposition`.
 *
 * "Only the owner can mark a trip cancelled or postponed and undo it. A co-organizer or a member cannot. A dated change of a postponed trip
 * clears the mark. The mark stops the companion (DISPOSITION) on the next sweep." The stop itself is the worker's
 * (control-plane/worker/tests/test_gateway_reconcile.py); here the API, the columns and the database's own clearing on new dates.
 * The mark is NOT a full-session matter: the owner may set it, whichever way they signed in.
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { PORTAL_SCOPE_POLICY } from "../src/portal-scope.js";
import { setDisposition } from "../src/trip-disposition.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { call, evidence, makeApp, mkCast, sessionWith, switchOn, telegramMintedSession, type TestApp } from "./support/trip-delete-fixture.js";
import { freshDatabase } from "./support/whatsapp-fixture.js";

const SKIP = !testDatabaseUrl();
const notFound = (r: { statusCode: number; body: string }) => { assert.equal(r.statusCode, 404, r.body); assert.deepEqual(JSON.parse(r.body), { error: "NOT_FOUND" }); };

describe("cancelled and postponed: PUT /v1/trips/:id/disposition", { skip: SKIP }, () => {
  let pool: pg.Pool;
  let app: TestApp;
  const clock = { now: new Date() };
  before(async () => { pool = await freshDatabase(); app = makeApp(pool, clock).app; });
  after(async () => { await app.close(); await pool.end(); });

  const url = (tripId: string) => `/v1/trips/${tripId}/disposition`;
  const row = async (tripId: string) => (await pool.query(
    "SELECT disposition, disposition_at, disposition_by FROM control_plane.trips WHERE id = $1", [tripId])).rows[0] as { disposition: string | null; disposition_at: Date | null; disposition_by: string | null };
  async function ready(options: { on?: boolean; lifecycle?: string } = {}) {
    const cast = await mkCast(pool, options.lifecycle ? { lifecycle: options.lifecycle } : {});
    if (options.on !== false) await switchOn(pool, cast.tripId);
    return {
      ...cast,
      owner: await sessionWith(pool, cast.ownerId, "password"), co: await sessionWith(pool, cast.coId, "password"),
      member: await sessionWith(pool, cast.memberId, "password"), stranger: await sessionWith(pool, cast.strangerId, "password"),
      otherOwner: await sessionWith(pool, cast.otherOwnerId, "password"),
    };
  }

  test("the route is classified 'account': a Telegram-minted session is refused before any handler", () => {
    assert.equal(PORTAL_SCOPE_POLICY["PUT /v1/trips/:id/disposition"], "account");
  });

  test("AC-34: the owner marks a trip cancelled, then postponed, then undoes it; each time the answer says what the trip now is", async () => {
    const f = await ready();
    let r = await call(app, f.owner, "PUT", url(f.tripId), { disposition: "cancelled" });
    evidence("owner PUT disposition cancelled", r);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.headers["cache-control"], "private, no-store");
    assert.deepEqual(Object.keys(r.json()).sort(), ["disposition", "dispositionAt", "id"]);
    assert.equal(r.json().disposition, "cancelled");
    assert.equal(r.json().id, f.tripId);
    assert.deepEqual({ ...(await row(f.tripId)), disposition_at: undefined }, { disposition: "cancelled", disposition_at: undefined, disposition_by: f.ownerId });
    assert.ok((await row(f.tripId)).disposition_at instanceof Date);

    r = await call(app, f.owner, "PUT", url(f.tripId), { disposition: "postponed" });
    assert.equal(r.statusCode, 200);
    assert.equal((await row(f.tripId)).disposition, "postponed");

    r = await call(app, f.owner, "PUT", url(f.tripId), { disposition: null });
    evidence("owner PUT disposition null (undo)", r);
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.json(), { id: f.tripId, disposition: null, dispositionAt: null });
    assert.deepEqual(await row(f.tripId), { disposition: null, disposition_at: null, disposition_by: null });
  });

  test("AC-34: a co-organizer cannot mark or undo, even one with dashboard access: only the owner (owner's decision, 2026-12-26)", async () => {
    const f = await ready();
    let r = await call(app, f.co, "PUT", url(f.tripId), { disposition: "postponed" });
    evidence("co-organizer PUT disposition postponed", r);
    notFound(r);
    assert.deepEqual(await row(f.tripId), { disposition: null, disposition_at: null, disposition_by: null });
    assert.equal((await call(app, f.owner, "PUT", url(f.tripId), { disposition: "cancelled" })).statusCode, 200);
    r = await call(app, f.co, "PUT", url(f.tripId), { disposition: null });
    evidence("co-organizer PUT disposition null (undo)", r);
    notFound(r);
    assert.equal((await row(f.tripId)).disposition, "cancelled");
    // The writer holds the rule by itself, not only the route in front of it.
    assert.deepEqual(await setDisposition(pool, { tripId: f.tripId, userId: f.coId, disposition: null, confirmRunning: true, now: new Date() }), { ok: false, reason: "NOT_FOUND" });
    assert.equal((await row(f.tripId)).disposition, "cancelled");
  });

  test("AC-34: the mark is not a full-session matter: an owner who arrived by an emailed link, or with no method recorded, may set it", async () => {
    const f = await ready();
    for (const method of ["email_link", "password_reset", "invite", "trip_password", null] as const) {
      const r = await call(app, await sessionWith(pool, f.ownerId, method), "PUT", url(f.tripId), { disposition: "cancelled" });
      assert.equal(r.statusCode, 200, `${method}: ${r.body}`);
      await pool.query("UPDATE control_plane.trips SET disposition = NULL, disposition_at = NULL, disposition_by = NULL WHERE id = $1", [f.tripId]);
    }
  });

  test("AC-34: a member cannot, and neither can a stranger or the owner of another trip: one 404, and nothing changes", async () => {
    const f = await ready();
    for (const [label, session] of [["member", f.member], ["stranger", f.stranger], ["owner of another trip", f.otherOwner]] as const) {
      const r = await call(app, session, "PUT", url(f.tripId), { disposition: "cancelled" });
      evidence(`${label} PUT disposition`, r);
      notFound(r);
    }
    assert.deepEqual(await row(f.tripId), { disposition: null, disposition_at: null, disposition_by: null });
    notFound(await call(app, f.owner, "PUT", url("trip_doesnotexist0001"), { disposition: "cancelled" }));
  });

  test("AC-34: an owner's membership without dashboard access, or a mark on a retired trip, is a 404", async () => {
    const f = await ready();
    await pool.query("UPDATE control_plane.trip_memberships SET dashboard_access = false WHERE trip_id = $1 AND user_id = $2", [f.tripId, f.ownerId]);
    notFound(await call(app, f.owner, "PUT", url(f.tripId), { disposition: "cancelled" }));
    const retired = await ready();
    await pool.query("UPDATE control_plane.trips SET slug = 'retired-' || slug WHERE id = $1", [retired.tripId]);
    notFound(await call(app, retired.owner, "PUT", url(retired.tripId), { disposition: "cancelled" }));
    assert.equal((await row(retired.tripId)).disposition, null);
  });

  test("AC-1: with the switch off the answer is 404 for the owner too, and nothing is written", async () => {
    const f = await ready({ on: false });
    const r = await call(app, f.owner, "PUT", url(f.tripId), { disposition: "cancelled" });
    evidence("owner PUT disposition, switch OFF", r);
    notFound(r);
    notFound(await call(app, f.co, "PUT", url(f.tripId), { disposition: "cancelled" }));
    assert.equal((await row(f.tripId)).disposition, null);
  });

  test("a Telegram-minted session is refused 403 ACCOUNT_SIGN_IN_REQUIRED, and writes nothing", async () => {
    const f = await ready();
    const telegram = await telegramMintedSession(pool, app, f.ownerId, f.tripId);
    const r = await call(app, telegram, "PUT", url(f.tripId), { disposition: "cancelled" });
    evidence("owner's Telegram-minted session PUT disposition", r);
    assert.equal(r.statusCode, 403);
    assert.equal(r.json().error, "ACCOUNT_SIGN_IN_REQUIRED");
    assert.equal((await row(f.tripId)).disposition, null);
  });

  test("the route is a mutation: it needs the CSRF token and no session is a 401", async () => {
    const f = await ready();
    const noCsrf = await app.inject({ method: "PUT", url: url(f.tripId), headers: { cookie: f.owner.cookie, "content-type": "application/json", origin: "http://portal.example.test" }, payload: JSON.stringify({ disposition: "cancelled" }) });
    evidence("owner's cookie, no CSRF token, PUT disposition", noCsrf);
    assert.equal(noCsrf.statusCode, 403);
    assert.equal(noCsrf.json().error, "CSRF_INVALID");
    const anonymous = await call(app, null, "PUT", url(f.tripId), { disposition: "cancelled" });
    evidence("no session at all, PUT disposition", anonymous);
    assert.equal(anonymous.statusCode, 401);
    // A bearer key (the agent key or an operator key) with no cookie: the portal authenticates by cookie only.
    const keyOnly = await app.inject({ method: "PUT", url: url(f.tripId), headers: { authorization: "Bearer a-key-that-is-not-a-session", origin: "http://portal.example.test", "content-type": "application/json" }, payload: JSON.stringify({ disposition: "cancelled" }) });
    evidence("a bearer key and no cookie, PUT disposition", keyOnly);
    assert.equal(keyOnly.statusCode, 401);
    const foreignOrigin = await call(app, f.owner, "PUT", url(f.tripId), { disposition: "cancelled" }, { origin: "http://evil.example.test" });
    evidence("owner, foreign Origin, PUT disposition", foreignOrigin);
    assert.equal(foreignOrigin.statusCode, 403);
    assert.equal(foreignOrigin.json().error, "ORIGIN_INVALID");
    assert.equal((await row(f.tripId)).disposition, null);
  });

  test("a body that is not exactly { disposition: 'cancelled' | 'postponed' | null } is a 400 and writes nothing", async () => {
    const f = await ready();
    const bodies: unknown[] = [{}, { disposition: "deleted" }, { disposition: "Cancelled" }, { disposition: "" }, { disposition: 1 }, { disposition: true },
      { disposition: ["cancelled"] }, { disposition: "cancelled", extra: 1 }, [], "cancelled", null];
    for (const body of bodies) {
      const r = await app.inject({
        method: "PUT", url: url(f.tripId),
        headers: { cookie: f.owner.cookie, "x-csrf-token": f.owner.csrf, origin: "http://portal.example.test", "content-type": "application/json" },
        payload: JSON.stringify(body),
      });
      assert.equal(r.statusCode, 400, `${JSON.stringify(body)} -> ${r.statusCode} ${r.body}`);
      assert.equal(r.json().error, "INVALID_REQUEST");
    }
    assert.deepEqual(await row(f.tripId), { disposition: null, disposition_at: null, disposition_by: null });
  });

  test("setting the same mark again changes nothing (the time and the author of the first mark stand); changing it moves the time", async () => {
    const f = await ready();
    await call(app, f.owner, "PUT", url(f.tripId), { disposition: "cancelled" });
    const first = await row(f.tripId);
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal((await call(app, f.owner, "PUT", url(f.tripId), { disposition: "cancelled" })).statusCode, 200);
    assert.deepEqual(await row(f.tripId), first);
    await call(app, f.owner, "PUT", url(f.tripId), { disposition: "postponed" });
    const changed = await row(f.tripId);
    assert.equal(changed.disposition, "postponed");
    assert.equal(changed.disposition_by, f.ownerId);
    assert.ok(changed.disposition_at!.getTime() > first.disposition_at!.getTime());
    // Undoing an unmarked trip is fine and changes nothing.
    await call(app, f.owner, "PUT", url(f.tripId), { disposition: null });
    assert.equal((await call(app, f.owner, "PUT", url(f.tripId), { disposition: null })).statusCode, 200);
  });

  test("a trip with a deletion already requested cannot be re-marked: the answer is 409 and nothing changes", async () => {
    const f = await ready();
    await pool.query("UPDATE control_plane.trips SET deletion_requested_at = now() WHERE id = $1", [f.tripId]);
    const r = await call(app, f.owner, "PUT", url(f.tripId), { disposition: "cancelled" });
    assert.equal(r.statusCode, 409, r.body);
    assert.equal(r.json().error, "DELETION_REQUESTED");
    assert.equal((await row(f.tripId)).disposition, null);
  });

  const dates = (tripId: string, start: string, end: string, zone = "Europe/Paris") => pool.query(
    "UPDATE control_plane.trips SET start_date = $2, end_date = $3, plan_snapshot = $4::jsonb WHERE id = $1",
    [tripId, start, end, JSON.stringify({ meta: { timezone: zone } })]);

  test("AC-34: marking a trip that is running now needs the owner's confirmation; without it the answer is 409 and nothing is written (owner's decision, 2026-12-26)", async () => {
    clock.now = new Date("2026-12-26T12:00:00Z");
    for (const disposition of ["cancelled", "postponed"] as const) {
      const f = await ready();
      await dates(f.tripId, "2026-12-24", "2026-12-28");
      const refused = await call(app, f.owner, "PUT", url(f.tripId), { disposition });
      evidence(`owner PUT ${disposition} on a trip running now, no confirmation`, refused);
      assert.equal(refused.statusCode, 409, refused.body);
      assert.deepEqual(refused.json(), { error: "TRIP_RUNNING_CONFIRM_REQUIRED" });
      assert.deepEqual(await row(f.tripId), { disposition: null, disposition_at: null, disposition_by: null });
      const confirmed = await call(app, f.owner, "PUT", url(f.tripId), { disposition, confirmRunning: true });
      evidence(`owner PUT ${disposition} on a trip running now, confirmed`, confirmed);
      assert.equal(confirmed.statusCode, 200, confirmed.body);
      assert.equal((await row(f.tripId)).disposition, disposition);
      // The companion is already stopped: changing one mark for the other, or undoing it, asks nothing more.
      const other = disposition === "cancelled" ? "postponed" : "cancelled";
      assert.equal((await call(app, f.owner, "PUT", url(f.tripId), { disposition: other })).statusCode, 200);
      assert.equal((await call(app, f.owner, "PUT", url(f.tripId), { disposition: null })).statusCode, 200);
      // Undone, so the companion runs again: the next mark asks again.
      assert.equal((await call(app, f.owner, "PUT", url(f.tripId), { disposition })).statusCode, 409);
    }
  });

  test("AC-34: a trip that has not started or has ended, and a draft that was never built, need no confirmation", async () => {
    clock.now = new Date("2026-12-26T12:00:00Z");
    for (const [start, end, lifecycle] of [["2026-12-27", "2026-12-30", undefined], ["2026-12-20", "2026-12-25", undefined], ["2026-12-24", "2026-12-28", "draft"]] as const) {
      const f = await ready(lifecycle ? { lifecycle } : {});
      await dates(f.tripId, start, end);
      const r = await call(app, f.owner, "PUT", url(f.tripId), { disposition: "cancelled" });
      assert.equal(r.statusCode, 200, `${start}..${end} ${lifecycle ?? "built"}: ${r.body}`);
    }
  });

  test("AC-34: 'running' is today in the trip's own time zone, and an unknown zone asks", async () => {
    clock.now = new Date("2026-12-26T23:30:00Z"); // already the 27th in Jerusalem
    const f = await ready();
    await dates(f.tripId, "2026-12-27", "2026-12-30", "Asia/Jerusalem");
    assert.equal((await call(app, f.owner, "PUT", url(f.tripId), { disposition: "cancelled" })).statusCode, 409);
    const g = await ready();
    await dates(g.tripId, "2026-12-27", "2026-12-30", "Not/AZone");
    assert.equal((await call(app, g.owner, "PUT", url(g.tripId), { disposition: "cancelled" })).statusCode, 409);
  });

  test("only `true` confirms: any other value, or an unknown key, is a 400; the confirmation gives nobody else a way in", async () => {
    clock.now = new Date("2026-12-26T12:00:00Z");
    const f = await ready();
    await dates(f.tripId, "2026-12-24", "2026-12-28");
    for (const confirmRunning of [false, "true", 1, null, {}]) {
      assert.equal((await call(app, f.owner, "PUT", url(f.tripId), { disposition: "cancelled", confirmRunning })).statusCode, 400, JSON.stringify(confirmRunning));
    }
    assert.equal((await call(app, f.owner, "PUT", url(f.tripId), { disposition: "cancelled", confirm: true })).statusCode, 400);
    assert.equal((await call(app, f.owner, "PUT", url(f.tripId), { confirmRunning: true })).statusCode, 400);
    for (const session of [f.co, f.member, f.stranger, f.otherOwner]) {
      notFound(await call(app, session, "PUT", url(f.tripId), { disposition: "cancelled" }));
      notFound(await call(app, session, "PUT", url(f.tripId), { disposition: "cancelled", confirmRunning: true }));
    }
    assert.equal((await row(f.tripId)).disposition, null);
  });

  test("a change is recorded in the audit trail with ids only: who, which trip, what the mark became", async () => {
    const f = await ready();
    await call(app, f.owner, "PUT", url(f.tripId), { disposition: "postponed" });
    const audit = await pool.query(
      "SELECT actor_ref, action, target_ref, evidence FROM control_plane.audit_events WHERE target_ref = $1 AND action = 'trip.disposition_set' ORDER BY occurred_at DESC LIMIT 1", [f.tripId]);
    assert.equal(audit.rowCount, 1);
    assert.equal(audit.rows[0].actor_ref, f.ownerId);
    assert.deepEqual(audit.rows[0].evidence, { from: null, to: "postponed" });
    assert.ok(!JSON.stringify(audit.rows[0]).includes("Alsace"), "the trip's name is not in the audit row");
  });
});

describe("cancelled and postponed: a dated change of a postponed trip clears the mark (in the database)", { skip: SKIP }, () => {
  let pool: pg.Pool;
  before(async () => { pool = await freshDatabase(); });
  after(async () => { await pool.end(); });

  async function marked(disposition: "cancelled" | "postponed") {
    const cast = await mkCast(pool);
    await pool.query(
      `UPDATE control_plane.trips SET start_date = '2026-12-26', end_date = '2026-12-31',
              disposition = $2, disposition_at = now(), disposition_by = $3 WHERE id = $1`, [cast.tripId, disposition, cast.ownerId]);
    return cast.tripId;
  }
  const state = async (tripId: string) => (await pool.query("SELECT disposition, disposition_at, disposition_by, start_date::text AS s, end_date::text AS e FROM control_plane.trips WHERE id = $1", [tripId])).rows[0];

  test("AC-34: new dates on a postponed trip clear the mark, whichever of the two dates moved and whichever code wrote it", async () => {
    for (const set of ["start_date = '2027-02-01', end_date = '2027-02-08'", "start_date = '2026-12-27'", "end_date = '2027-01-05'"]) {
      const tripId = await marked("postponed");
      await pool.query(`UPDATE control_plane.trips SET ${set}, updated_at = now() WHERE id = $1`, [tripId]);
      const after = await state(tripId);
      assert.deepEqual([after.disposition, after.disposition_at, after.disposition_by], [null, null, null], set);
    }
  });

  test("AC-34: the interview's own card sync (interview.ts) is such a writer, and the trigger needs no change to it", async () => {
    const tripId = await marked("postponed");
    // The exact statement shape the card sync issues.
    await pool.query(
      `UPDATE control_plane.trips SET destination_label = $2, start_date = $3::date, end_date = $4::date, title = $5, updated_at = now() WHERE id = $1`,
      [tripId, "Colmar", "2027-03-01", "2027-03-08", "Colmar trip"]);
    assert.equal((await state(tripId)).disposition, null);
  });

  test("the same dates written again do not clear it; neither does a change that is not to the dates", async () => {
    const tripId = await marked("postponed");
    await pool.query("UPDATE control_plane.trips SET start_date = '2026-12-26', end_date = '2026-12-31' WHERE id = $1", [tripId]);
    assert.equal((await state(tripId)).disposition, "postponed", "identical dates");
    await pool.query("UPDATE control_plane.trips SET title = 'Another title', updated_at = now() WHERE id = $1", [tripId]);
    assert.equal((await state(tripId)).disposition, "postponed", "a title");
  });

  test("a cancelled trip stays cancelled when its dates move: only a postponed one is waiting for new dates", async () => {
    const tripId = await marked("cancelled");
    await pool.query("UPDATE control_plane.trips SET start_date = '2027-02-01', end_date = '2027-02-08' WHERE id = $1", [tripId]);
    assert.equal((await state(tripId)).disposition, "cancelled");
  });

  test("a statement that sets the mark AND the dates together keeps the mark it set", async () => {
    const cast = await mkCast(pool);
    await pool.query(
      `UPDATE control_plane.trips SET start_date = '2026-12-26', end_date = '2026-12-31', disposition = 'postponed', disposition_at = now(), disposition_by = $2 WHERE id = $1`,
      [cast.tripId, cast.ownerId]);
    assert.equal((await state(cast.tripId)).disposition, "postponed");
    // Postponed trip, dates and a switch to cancelled in one statement: the new mark stands.
    await pool.query(
      `UPDATE control_plane.trips SET start_date = '2027-01-01', end_date = '2027-01-05', disposition = 'cancelled', disposition_at = now(), disposition_by = $2 WHERE id = $1`,
      [cast.tripId, cast.ownerId]);
    assert.equal((await state(cast.tripId)).disposition, "cancelled");
  });

  test("a mark has its time and its author, and a trip with no mark has neither: the database refuses the half-written one", async () => {
    const cast = await mkCast(pool);
    await assert.rejects(pool.query("UPDATE control_plane.trips SET disposition = 'cancelled' WHERE id = $1", [cast.tripId]), /trips_disposition_pair/);
    await assert.rejects(pool.query("UPDATE control_plane.trips SET disposition_by = $2 WHERE id = $1", [cast.tripId, cast.ownerId]), /trips_disposition_pair/);
    await assert.rejects(pool.query("UPDATE control_plane.trips SET disposition = 'deleted', disposition_at = now(), disposition_by = 'u' WHERE id = $1", [cast.tripId]), /disposition/);
  });
});
