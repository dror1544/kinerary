/**
 * Trip delete, slice S2, what the API shows and does once a trip is removed (docs/specs/sprint-10/x-trip-delete.md, AC-15):
 * the trip list and the trip-password sign-in no longer know it, an operator's restore cannot give another trip the name of
 * a removal that has not finished, and the two notices the worker queues for a removal it gave up on are sent with words.
 *
 * "Removed" is the mark AND the retired slug: the host retires the slug in the same step that closes the chats, after the
 * site is gone. A marked trip whose slug is not retired yet is still live; a retired slug with no mark is an operator's.
 */
import assert from "node:assert/strict";
import { randomBytes, scryptSync } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { FakeNotificationAdapter } from "../src/adapters/notification.js";
import { dispatchPendingTripNotifications } from "../src/outbox-dispatcher.js";
import { restoreFromArchive } from "../src/trip-clear.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { call, evidence, makeApp, mkCast, sessionWith, switchOn, type TestApp } from "./support/trip-delete-fixture.js";
import { freshDatabase, mkTrip, uid } from "./support/whatsapp-fixture.js";

const SKIP = !testDatabaseUrl();
const PASSWORD = "the-trip-password";
const hex = (n = 8) => randomBytes(n).toString("hex");

describe("a removed trip", { skip: SKIP }, () => {
  let pool: pg.Pool;
  let app: TestApp;
  before(async () => { pool = await freshDatabase(); app = makeApp(pool).app; });
  after(async () => { await app.close(); await pool.end(); });

  const mark = (tripId: string) => pool.query("UPDATE control_plane.trips SET deletion_requested_at = now() WHERE id = $1", [tripId]);
  const retire = (tripId: string) => pool.query("UPDATE control_plane.trips SET slug = 'retired-' || slug || '-20261229' WHERE id = $1", [tripId]);
  const listFor = async (userId: string) => {
    const response = await call(app, await sessionWith(pool, userId, "password"), "GET", "/v1/trips");
    assert.equal(response.statusCode, 200, response.body);
    return { response, ids: (response.json().trips as { id: string }[]).map((t) => t.id) };
  };

  async function password(tripId: string, userId: string): Promise<string> {
    const username = `u${hex(4)}`, salt = randomBytes(16).toString("base64url");
    await pool.query("INSERT INTO control_plane.web_password_credentials(user_id,trip_id,runtime_username,password_hash) VALUES ($1,$2,$3,$4)",
      [userId, tripId, username, `scrypt:${salt}:${scryptSync(PASSWORD, salt, 32).toString("base64url")}`]);
    return username;
  }
  const signIn = (tripId: string, runtimeUsername: string, pass = PASSWORD) =>
    call(app, null, "POST", "/v1/auth/password", { tripId, runtimeUsername, password: pass });

  for (const who of ["ownerId", "memberId"] as const) {
    test(`GET /v1/trips drops it for the ${who === "ownerId" ? "owner" : "member"}, and only once it is both marked and retired`, async () => {
      const cast = await mkCast(pool);
      assert.deepEqual((await listFor(cast[who])).ids, [cast.tripId]);
      await mark(cast.tripId);
      assert.deepEqual((await listFor(cast[who])).ids, [cast.tripId], "asked for, not yet removed: the site is still up");
      await retire(cast.tripId);
      const gone = await listFor(cast[who]);
      evidence(`${who} GET /v1/trips, removed trip`, gone.response);
      assert.deepEqual(gone.ids, []);
    });
  }

  test("a retired slug with no mark (an operator's clear) stays listed, as before", async () => {
    const cast = await mkCast(pool);
    await retire(cast.tripId);
    assert.deepEqual((await listFor(cast.ownerId)).ids, [cast.tripId]);
  });

  test("the trip password no longer signs anyone in, and says nothing a wrong password does not say", async () => {
    const cast = await mkCast(pool);
    const username = await password(cast.tripId, cast.memberId);
    assert.equal((await signIn(cast.tripId, username)).statusCode, 200);
    await mark(cast.tripId);
    assert.equal((await signIn(cast.tripId, username)).statusCode, 200, "asked for, not yet removed");
    await retire(cast.tripId);

    const before = (await pool.query("SELECT count(*)::int AS n FROM control_plane.web_sessions WHERE user_id = $1", [cast.memberId])).rows[0].n;
    const refused = await signIn(cast.tripId, username);
    const wrong = await signIn(cast.tripId, username, "not-the-password");
    evidence("member POST /v1/auth/password, removed trip", refused);
    evidence("member POST /v1/auth/password, removed trip, wrong password", wrong);
    assert.deepEqual([refused.statusCode, refused.json()], [401, { error: "INVALID_CREDENTIALS" }]);
    assert.deepEqual([wrong.statusCode, wrong.body], [refused.statusCode, refused.body]);
    assert.equal(refused.headers["set-cookie"], undefined);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.web_sessions WHERE user_id = $1", [cast.memberId])).rows[0].n, before, "no session was minted");
  });

  test("an operator's restore cannot take the name of a removal that has not finished", async () => {
    const removing = await mkCast(pool);
    const slug = (await pool.query("SELECT slug FROM control_plane.trips WHERE id = $1", [removing.tripId])).rows[0].slug as string;
    await pool.query(
      `INSERT INTO control_plane.trip_deletion_requests(id, trip_id, choice, requested_by, sign_in_method, confirmed_at, running_now, safe_word_confirmed, state)
       VALUES ($1, $2, 'remove_all', $3, 'password', now(), false, false, 'close_failed')`, [`tdr_${hex()}`, removing.tripId, removing.ownerId]);
    await mark(removing.tripId);
    await retire(removing.tripId);

    // Another trip's clear archive says it was once called the same.
    const other = await mkTrip(pool);
    const archiveId = uid("clr");
    await pool.query(
      `INSERT INTO control_plane.trip_clear_archives(id, trip_id, slug_at_archive, lifecycle_state_at_archive, payload, created_by)
       VALUES ($1, $2, $3, 'ready_private', $4::jsonb, 'test')`,
      [archiveId, other, slug, JSON.stringify({ trips: [{ id: other, slug, lifecycle_state: "ready_private" }] })]);
    const slugOf = async () => (await pool.query("SELECT slug FROM control_plane.trips WHERE id = $1", [other])).rows[0].slug;
    const was = await slugOf();
    await assert.rejects(() => restoreFromArchive(pool, archiveId), /deletion/);
    assert.equal(await slugOf(), was, "nothing was restored");

    await pool.query("UPDATE control_plane.trip_deletion_requests SET state = 'closed', closed_at = now() WHERE trip_id = $1", [removing.tripId]);
    await restoreFromArchive(pool, archiveId);
    assert.equal(await slugOf(), slug);
  });

  test("a removal that was given up on is still asked for: no second request and no other choice", async () => {
    const cast = await mkCast(pool);
    await switchOn(pool, cast.tripId);
    await pool.query(
      `INSERT INTO control_plane.trip_deletion_requests(id, trip_id, choice, requested_by, sign_in_method, confirmed_at, running_now, safe_word_confirmed, state)
       VALUES ($1, $2, 'remove_all', $3, 'password', now(), false, false, 'close_failed')`, [`tdr_${hex()}`, cast.tripId, cast.ownerId]);
    await mark(cast.tripId);
    const owner = await sessionWith(pool, cast.ownerId, "password");
    const preview = await call(app, owner, "GET", `/v1/trips/${cast.tripId}/deletion`);
    assert.equal(preview.statusCode, 200, preview.body);
    assert.deepEqual(preview.json().choices, []);
    const again = await call(app, owner, "POST", `/v1/trips/${cast.tripId}/remove`, { name: "Alsace Christmas" });
    evidence("owner POST remove, request in close_failed", again);
    assert.deepEqual([again.statusCode, again.json()], [409, { error: "DELETION_REQUESTED" }]);
    assert.equal((await pool.query("SELECT 1 FROM control_plane.trip_deletion_requests WHERE trip_id = $1", [cast.tripId])).rowCount, 1);
  });

  test("the two give-up notices are sent with words, the operator's to the notices chat and the owner's in their language", async () => {
    const tripId = await mkTrip(pool);
    const queue = (type: string, recipient: string, payload: object) => pool.query(
      `INSERT INTO control_plane.notification_outbox(id, trip_id, kind, recipient, payload, notification_type, adapter, state)
       VALUES ($1, $2, $3, $4, $5::jsonb, $3, 'trip_delete', 'pending')`,
      [`notif_${hex(16)}`, tripId, type, recipient, JSON.stringify(payload)]);
    await queue("operator_trip_deletion_failed", "900000001",
      { trip_id: tripId, request_id: "tdr_abcdefgh12345678", failed_step: "infra", safe_error_code: "infra_not_gone" });
    await queue("trip_deletion_failed", "555000111", { trip_title: "Alsace Christmas" });
    await queue("trip_deletion_failed", "555000222", { trip_title: "אלזס", language: "he" });

    const notification = new FakeNotificationAdapter();
    assert.equal(await dispatchPendingTripNotifications(pool, notification, () => {}, { operatorNoticesChatId: "-5000000001" }), 3);
    const sent = Object.fromEntries(notification.messageCalls.map((m) => [m.chatId, m.text]));
    assert.match(sent["-5000000001"]!, /tdr_abcdefgh12345678/);
    assert.match(sent["-5000000001"]!, /infra_not_gone/);
    assert.match(sent["-5000000001"]!, /infra\b/);
    assert.ok(sent["-5000000001"]!.includes(tripId));
    assert.match(sent["555000111"]!, /Alsace Christmas/);
    assert.doesNotMatch(sent["555000111"]!, /tdr_|trip_|infra/, "the owner is told no identifier and no step");
    assert.match(sent["555000222"]!, /אלזס/);
    assert.match(sent["555000222"]!, /המחיקה|מחיקת/);
  });
});
