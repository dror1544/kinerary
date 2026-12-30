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
import { sha256 } from "../src/portal.js";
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

describe("a removed trip's site invites", { skip: SKIP }, () => {
  let pool: pg.Pool;
  let app: TestApp;
  const TITLE = "Alsace Christmas", INVITEE = "Grandma Ruth";
  /** Runs while the mint route asks the site about the username: after its membership check, before its insert. */
  let whileTheSiteIsAsked: () => Promise<void> = async () => {};
  let provisioned = 0;
  before(async () => {
    pool = await freshDatabase();
    app = makeApp(pool, { now: new Date() }, {
      participantExists: async () => { await whileTheSiteIsAsked(); return true; },
      provisionParticipant: async () => { provisioned += 1; },
    }).app;
  });
  after(async () => { await app.close(); await pool.end(); });

  const mark = (tripId: string, db: pg.Pool | pg.PoolClient = pool) =>
    db.query("UPDATE control_plane.trips SET deletion_requested_at = now() WHERE id = $1", [tripId]);
  const retire = (tripId: string, db: pg.Pool | pg.PoolClient = pool) =>
    db.query("UPDATE control_plane.trips SET slug = 'retired-' || slug || '-20261229' WHERE id = $1", [tripId]);
  const count = async (table: string, tripId: string) =>
    (await pool.query(`SELECT count(*)::int AS n FROM control_plane.${table} WHERE trip_id = $1`, [tripId])).rows[0].n as number;

  async function invite(tripId: string, createdBy: string, state = "unused", expiresIn = "7 days") {
    const token = `inv-${hex(24)}`, id = `invite_${hex()}`;
    await pool.query(
      `INSERT INTO control_plane.site_invites(id, trip_id, created_by, intended_display_name, runtime_username, token_digest, state, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now() + $8::interval)`,
      [id, tripId, createdBy, INVITEE, `ruth-${hex(3)}`, sha256(token), state, expiresIn]);
    return { id, token };
  }
  const inspect = (token: string) => call(app, null, "POST", "/v1/site-invites/inspect", { token });
  const redeem = (token: string) => call(app, null, "POST", "/v1/site-invites/redeem", { token, method: "password", password: "a-long-password" });
  const mint = async (userId: string, tripId: string) =>
    call(app, await sessionWith(pool, userId, "password"), "POST", `/v1/trips/${tripId}/site-invites`, { displayName: INVITEE, runtimeUsername: `ruth-${hex(3)}` });
  const answer = (r: { statusCode: number; json: () => unknown }) => [r.statusCode, r.json()];
  const NOT_FOUND = [404, { error: "NOT_FOUND" }];
  const saysNothing = (body: string) => { assert.doesNotMatch(body, new RegExp(TITLE)); assert.doesNotMatch(body, new RegExp(INVITEE)); assert.doesNotMatch(body, /ruth-/); };

  async function removed() {
    const cast = await mkCast(pool);
    const unused = await invite(cast.tripId, cast.ownerId);
    const revoked = await invite(cast.tripId, cast.ownerId, "revoked");
    const expired = await invite(cast.tripId, cast.ownerId, "unused", "-1 minute");
    await mark(cast.tripId);
    await retire(cast.tripId);
    return { cast, unused, revoked, expired };
  }

  test("redeeming a lapsed invite never writes 'expired' over one revoked in the meantime", async () => {
    const cast = await mkCast(pool);
    const lapsed = await invite(cast.tripId, cast.ownerId, "unused", "-1 minute");
    // The revoke lands between the route's read and its write, as a removal's close or an organizer's Revoke can.
    const racing = {
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes("SET state = 'expired'")) await pool.query("UPDATE control_plane.site_invites SET state = 'revoked' WHERE id = $1", [lapsed.id]);
        return pool.query(sql, params);
      },
      connect: () => pool.connect(),
    } as unknown as pg.Pool;
    const other = makeApp(racing).app;
    try {
      await call(other, null, "POST", "/v1/site-invites/redeem", { token: lapsed.token, method: "password", password: "a-long-password" });
    } finally { await other.close(); }
    assert.equal((await pool.query("SELECT state FROM control_plane.site_invites WHERE id = $1", [lapsed.id])).rows[0].state, "revoked");
  });

  for (const which of ["unused", "revoked", "expired"] as const) {
    test(`inspecting and redeeming a removed trip's ${which} invite answers as an unknown token does`, async () => {
      const made = await removed();
      const users = async () => (await pool.query("SELECT count(*)::int AS n FROM control_plane.users")).rows[0].n as number;
      const before = { users: await users(), members: await count("trip_memberships", made.cast.tripId), provisioned };
      for (const [name, ask] of [["inspect", inspect], ["redeem", redeem]] as const) {
        const got = await ask(made[which].token);
        const unknown = await ask(`inv-${hex(24)}`);
        evidence(`POST /v1/site-invites/${name}, removed trip, ${which} invite`, got);
        evidence(`POST /v1/site-invites/${name}, a token that was never issued`, unknown);
        assert.deepEqual(answer(got), NOT_FOUND);
        assert.equal(got.body, unknown.body);
        saysNothing(got.body);
        assert.equal(got.headers["set-cookie"], undefined);
      }
      assert.deepEqual({ users: await users(), members: await count("trip_memberships", made.cast.tripId), provisioned }, before, "nothing was made");
      assert.equal(await count("web_password_credentials", made.cast.tripId), 0);
    });
  }

  test("a new invite for a removed trip answers as for a trip that is not the caller's", async () => {
    const { cast } = await removed();
    const before = await count("site_invites", cast.tripId);
    const got = await mint(cast.ownerId, cast.tripId);
    const unknown = await mint(cast.strangerId, cast.tripId);
    evidence("owner POST /v1/trips/:id/site-invites, removed trip", got);
    assert.deepEqual(answer(got), NOT_FOUND);
    assert.equal(got.body, unknown.body);
    assert.equal(await count("site_invites", cast.tripId), before);
  });

  test("a trip asked to be removed but still up takes no new invite, and the ones it has still work", async () => {
    const cast = await mkCast(pool);
    const earlier = await invite(cast.tripId, cast.ownerId);
    await mark(cast.tripId);
    const got = await mint(cast.ownerId, cast.tripId);
    evidence("owner POST /v1/trips/:id/site-invites, removal asked for", got);
    assert.deepEqual(answer(got), [409, { error: "DELETION_REQUESTED" }]);
    assert.equal(await count("site_invites", cast.tripId), 1);
    assert.equal((await inspect(earlier.token)).statusCode, 200, "the site is still up");
    assert.equal((await redeem(earlier.token)).statusCode, 200);
  });

  test("a removal asked for while a new invite is being made leaves no invite", async () => {
    const cast = await mkCast(pool);
    whileTheSiteIsAsked = async () => { await mark(cast.tripId); };
    try {
      const got = await mint(cast.ownerId, cast.tripId);
      assert.deepEqual(answer(got), [409, { error: "DELETION_REQUESTED" }]);
      assert.equal(await count("site_invites", cast.tripId), 0);
    } finally { whileTheSiteIsAsked = async () => {}; }
  });

  test("a redemption that waits for the close is answered as unknown, not as already used", async () => {
    const cast = await mkCast(pool);
    const waiting = await invite(cast.tripId, cast.ownerId);
    await mark(cast.tripId);
    const close = await pool.connect();
    try {
      // What the host's database step does, held open: the invite revoked and the slug retired in one transaction.
      await close.query("BEGIN");
      await close.query("UPDATE control_plane.site_invites SET state = 'revoked', updated_at = now() WHERE trip_id = $1 AND state = 'unused'", [cast.tripId]);
      await retire(cast.tripId, close);
      const pending = redeem(waiting.token).then((r) => r);
      for (let i = 0; ; i += 1) {
        const n = (await pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).rows[0].n;
        if (n > 0) break;
        assert.ok(i < 200, "the redemption never waited on the close, so this proved nothing");
        await new Promise((r) => setTimeout(r, 25));
      }
      await close.query("COMMIT");
      const got = await pending;
      evidence("POST /v1/site-invites/redeem, the trip removed while it waited", got);
      assert.deepEqual(answer(got), NOT_FOUND);
      saysNothing(got.body);
    } finally { close.release(); }
    assert.equal(await count("trip_memberships", cast.tripId), 3);
  });

  test("an operator's cleared trip (retired, no mark) keeps its invites as before", async () => {
    const cast = await mkCast(pool);
    const kept = await invite(cast.tripId, cast.ownerId);
    await retire(cast.tripId);
    assert.equal((await inspect(kept.token)).statusCode, 200);
  });
});
