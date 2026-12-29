/**
 * Trip delete, slice S1 (docs/specs/sprint-10/x-trip-delete.md): the read-only preview, `GET /v1/trips/:id/deletion`.
 * AC-1 to AC-6, the API side. The dashboard panel is S5; the routes that change anything (archive, remove, restore) are S2 to S4.
 *
 * Who may ask is the whole point, so each boundary case is its own test and every response that matters to the boundary review is printed
 * as an `EVIDENCE` line: the trip's owner on a full session gets the preview; a co-organizer, a member, a stranger, the owner of another
 * trip, a trip that does not exist and a retired trip get one and the same 404; a Telegram-minted session is refused 403
 * ACCOUNT_SIGN_IN_REQUIRED before any handler; an owner on a session that is not a full one (an emailed link, a password reset, an invite, a
 * trip password, or none recorded) is refused 403 FULL_SIGN_IN_REQUIRED. `authRequired` is not an organizer check and owner is stricter than
 * organizer, so the co-organizer and the agent key are tests, not assumptions.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { PORTAL_SCOPE_POLICY } from "../src/portal-scope.js";
import { checkDeletionConfirmation, isRunningNow, SAFE_WORDS } from "../src/trip-deletion.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { call, evidence, makeApp, mkCast, sessionWith, switchOn, telegramMintedSession, type TestApp } from "./support/trip-delete-fixture.js";
import { freshDatabase, openBinding, uid } from "./support/whatsapp-fixture.js";

const SKIP = !testDatabaseUrl();
const notFound = (r: { statusCode: number; body: string }) => { assert.equal(r.statusCode, 404, r.body); assert.deepEqual(JSON.parse(r.body), { error: "NOT_FOUND" }); };
const day = (iso: string) => new Date(`${iso}T12:00:00Z`);

describe("trip delete preview: the pure rules (AC-4, AC-5)", () => {
  test("AC-5: running now is judged in the trip's own time zone, also when it is still the previous day in UTC", () => {
    // Auckland is UTC+13 in December: 12:00 UTC on the 25th is 01:00 on the 26th there.
    const input = { startDate: "2026-12-26", endDate: "2026-12-31", timeZone: "Pacific/Auckland" };
    assert.equal(isRunningNow({ ...input, now: new Date("2026-12-25T12:00:00Z") }), true, "the trip began in Auckland while UTC is still the 25th");
    assert.equal(isRunningNow({ ...input, now: new Date("2026-12-25T10:00:00Z") }), false, "23:00 on the 25th in Auckland: not yet");
    // And the far side: a zone BEHIND UTC is still on the previous day when UTC has moved on.
    assert.equal(isRunningNow({ startDate: "2026-12-26", endDate: "2026-12-31", timeZone: "America/Los_Angeles", now: new Date("2026-12-26T05:00:00Z") }), false, "21:00 on the 25th in Los Angeles");
  });

  test("AC-5: one day after its end date it is not running, in its own zone; on the end date it still is", () => {
    const input = { startDate: "2026-12-26", endDate: "2026-12-31", timeZone: "Pacific/Auckland" };
    assert.equal(isRunningNow({ ...input, now: new Date("2026-12-30T12:00:00Z") }), true, "01:00 on the 31st in Auckland: the last day");
    assert.equal(isRunningNow({ ...input, now: new Date("2026-12-31T12:00:00Z") }), false, "01:00 on January 1st in Auckland: one day after the end");
    assert.equal(isRunningNow({ startDate: "2026-12-26", endDate: "2026-12-31", timeZone: "UTC", now: new Date("2027-01-01T00:00:00Z") }), false);
  });

  test("AC-5, fail safe: with no usable zone it errs towards running, so the safe word is asked, never skipped", () => {
    const dates = { startDate: "2026-12-26", endDate: "2026-12-30" };
    for (const timeZone of [null, "", "Mars/Olympus", "not a zone"]) {
      // 10:30 UTC on the 25th is already the 26th at UTC+14: some zone has begun the trip, and the zone is not known.
      assert.equal(isRunningNow({ ...dates, timeZone, now: new Date("2026-12-25T10:30:00Z") }), true, `zone ${JSON.stringify(timeZone)}`);
      assert.equal(isRunningNow({ ...dates, timeZone, now: new Date("2026-12-25T09:00:00Z") }), false, `zone ${JSON.stringify(timeZone)}: no zone has reached the 26th yet`);
      // and the far side: 11:59 UTC on the 31st is still the 30th at UTC-12.
      assert.equal(isRunningNow({ ...dates, timeZone, now: new Date("2026-12-31T11:59:00Z") }), true, `zone ${JSON.stringify(timeZone)}`);
      assert.equal(isRunningNow({ ...dates, timeZone, now: new Date("2026-12-31T12:00:00Z") }), false, `zone ${JSON.stringify(timeZone)}: every zone is past the 30th`);
    }
  });

  test("a trip with no start date is not running now; one with no return date is, once it has started", () => {
    assert.equal(isRunningNow({ startDate: null, endDate: "2026-12-31", timeZone: "UTC", now: day("2026-12-25") }), false);
    assert.equal(isRunningNow({ startDate: "2026-12-20", endDate: null, timeZone: "UTC", now: day("2026-12-25") }), true, "open-ended and under way");
    assert.equal(isRunningNow({ startDate: "2026-12-26", endDate: null, timeZone: "UTC", now: day("2026-12-25") }), false, "open-ended, not started");
    // 10:30 UTC on the 25th is the 26th at UTC+14: with no usable zone it counts as started.
    assert.equal(isRunningNow({ startDate: "2026-12-26", endDate: null, timeZone: null, now: new Date("2026-12-25T10:30:00Z") }), true);
    assert.equal(isRunningNow({ startDate: "2026-02-30", endDate: "2026-12-31", timeZone: "UTC", now: day("2026-12-25") }), false, "not a real calendar date");
  });

  test("AC-4: the typed name is compared trimmed, case-insensitively, in Unicode NFC; a wrong or missing one is refused", () => {
    const ok = (typedName: unknown, tripName = "Alsace Christmas", extra: Record<string, unknown> = {}) =>
      checkDeletionConfirmation({ typedName, tripName, safeWordRequired: false, ...extra } as Parameters<typeof checkDeletionConfirmation>[0]);
    assert.deepEqual(ok("Alsace Christmas"), { ok: true });
    assert.deepEqual(ok("  alsace CHRISTMAS \n"), { ok: true });
    // é as one code point against e + a combining accent: the same name.
    assert.deepEqual(ok("Caf\u00e9", "Cafe\u0301"), { ok: true });
    for (const wrong of ["Alsace", "Alsace  Christmas", "", "   ", undefined, null, 7, {}, ["Alsace Christmas"]]) {
      assert.deepEqual(ok(wrong), { ok: false, reason: "NAME_MISMATCH" }, JSON.stringify(wrong));
    }
    // A trip with no usable name can never be confirmed by typing nothing.
    assert.deepEqual(ok("", ""), { ok: false, reason: "NAME_MISMATCH" });
    assert.deepEqual(ok("x", "   "), { ok: false, reason: "NAME_MISMATCH" });
  });

  test("AC-4: for a trip running now the safe word is DELETE or מחיקה, whatever the panel's language; missing or wrong is refused", () => {
    assert.deepEqual([...SAFE_WORDS].sort(), ["DELETE", "מחיקה"].sort());
    const check = (typedSafeWord: unknown, safeWordRequired = true) =>
      checkDeletionConfirmation({ typedName: "Alsace Christmas", tripName: "Alsace Christmas", typedSafeWord, safeWordRequired });
    assert.deepEqual(check("DELETE"), { ok: true });
    assert.deepEqual(check(" delete "), { ok: true });
    assert.deepEqual(check("מחיקה"), { ok: true });
    for (const wrong of ["", "DELET", "remove", undefined, null, 1, "DELETE DELETE", "מחיקה!"]) {
      assert.deepEqual(check(wrong), { ok: false, reason: "SAFE_WORD_MISMATCH" }, JSON.stringify(wrong));
    }
    // Not asked for a trip that is not running: a stray safe word changes nothing.
    assert.deepEqual(check(undefined, false), { ok: true });
    assert.deepEqual(check("anything", false), { ok: true });
    // The name is checked first, so a wrong name never reveals whether the safe word was right.
    assert.deepEqual(checkDeletionConfirmation({ typedName: "no", tripName: "Alsace Christmas", typedSafeWord: "DELETE", safeWordRequired: true }), { ok: false, reason: "NAME_MISMATCH" });
  });

  test("the route is classified 'account', so a Telegram-minted session is refused before any handler", () => {
    assert.equal(PORTAL_SCOPE_POLICY["GET /v1/trips/:id/deletion"], "account");
  });
});

describe("trip delete preview: GET /v1/trips/:id/deletion", { skip: SKIP }, () => {
  let pool: pg.Pool;
  let app: TestApp;
  const clock = { now: new Date("2026-12-25T12:00:00Z") };
  before(async () => { pool = await freshDatabase(); app = makeApp(pool, clock).app; });
  after(async () => { await app.close(); await pool.end(); });

  const url = (tripId: string) => `/v1/trips/${tripId}/deletion`;
  /** A cast, the switch on for the trip, and a full session for each person. */
  async function ready(options: { lifecycle?: string; on?: boolean } = {}) {
    const cast = await mkCast(pool, options.lifecycle ? { lifecycle: options.lifecycle } : {});
    if (options.on !== false) await switchOn(pool, cast.tripId);
    return {
      ...cast,
      owner: await sessionWith(pool, cast.ownerId, "password"), co: await sessionWith(pool, cast.coId, "password"),
      member: await sessionWith(pool, cast.memberId, "password"), stranger: await sessionWith(pool, cast.strangerId, "password"),
      otherOwner: await sessionWith(pool, cast.otherOwnerId, "password"),
    };
  }
  const setDates = (tripId: string, start: string | null, end: string | null, zone: string | null = null) =>
    pool.query(
      `UPDATE control_plane.trips SET start_date = $2, end_date = $3, plan_snapshot = $4::jsonb WHERE id = $1`,
      [tripId, start, end, zone ? JSON.stringify({ meta: { timezone: zone } }) : null]);

  test("AC-1: with the switch off the answer is 404 for the owner too, and nothing is read about the trip", async () => {
    const f = await ready({ on: false });
    const r = await call(app, f.owner, "GET", url(f.tripId));
    evidence("owner GET deletion, switch OFF", r);
    notFound(r);
    // Turning it on for ANOTHER trip does not turn it on for this one.
    await switchOn(pool, f.otherTripId);
    notFound(await call(app, f.owner, "GET", url(f.tripId)));
    // Explicitly off is off.
    await switchOn(pool, f.tripId); await switchOn(pool, f.tripId, "trip_delete", false);
    notFound(await call(app, f.owner, "GET", url(f.tripId)));
    // On, it answers.
    await switchOn(pool, f.tripId);
    assert.equal((await call(app, f.owner, "GET", url(f.tripId))).statusCode, 200);
  });

  test("the owner of a built trip gets the preview: the choices, whether it is running now, and counts; no-store", async () => {
    const f = await ready();
    await openBinding(pool, { tripId: f.tripId, chatId: "-1001234567890", platform: "telegram" });
    const r = await call(app, f.owner, "GET", url(f.tripId));
    evidence("owner GET deletion", r);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.headers["cache-control"], "private, no-store");
    const body = r.json();
    // The exact key set: a new field is a decision, not an accident (it must never be a name, a row or a path).
    assert.deepEqual(Object.keys(body).sort(), ["built", "busy", "choices", "counts", "deletionRequested", "disposition", "runningNow", "safeWordRequired"]);
    assert.deepEqual(Object.keys(body.counts).sort(), ["documents", "members", "openChatBindings", "siteInvites"]);
    assert.deepEqual(body, {
      built: true, busy: false, choices: ["archive", "remove"], deletionRequested: false, disposition: null, runningNow: false, safeWordRequired: false,
      counts: { documents: 0, members: 3, openChatBindings: 1, siteInvites: 0 },
    });
    for (const count of Object.values(body.counts)) assert.equal(typeof count, "number");
  });

  test("the preview never carries a name, a slug, a profile, a chat id, a user id or a path", async () => {
    const f = await ready();
    await openBinding(pool, { tripId: f.tripId, chatId: "-1009876543210", platform: "telegram", title: "Family group", profile: "gw-secret-profile" });
    await pool.query("UPDATE control_plane.trips SET destination_label = 'Strasbourg', hermes_profile = 'gw-secret-profile' WHERE id = $1", [f.tripId]);
    const serialized = (await call(app, f.owner, "GET", url(f.tripId))).body;
    const slug = (await pool.query("SELECT slug FROM control_plane.trips WHERE id = $1", [f.tripId])).rows[0].slug as string;
    for (const leak of [slug, "Alsace Christmas", "Strasbourg", "gw-secret-profile", "-1009876543210", "Family group", f.ownerId, f.coId, f.memberId, "Dana", "Cory", "/"]) {
      assert.ok(!serialized.includes(leak), `the preview must not carry ${JSON.stringify(leak)}: ${serialized}`);
    }
  });

  test("AC-6: a trip that is not built is offered Delete draft only; a built one the two choices only", async () => {
    const draft = await ready({ lifecycle: "draft" });
    const d = await call(app, draft.owner, "GET", url(draft.tripId));
    evidence("owner GET deletion, a draft", d);
    assert.equal(d.statusCode, 200);
    assert.equal(d.json().built, false);
    assert.deepEqual(d.json().choices, ["delete_draft"]);
    assert.equal(d.json().safeWordRequired, false);

    const confirmedNotBuilt = await ready({ lifecycle: "intake_confirmed" });
    assert.deepEqual((await call(app, confirmedNotBuilt.owner, "GET", url(confirmedNotBuilt.tripId))).json().choices, ["delete_draft"], "a confirmed interview that is not built yet gets Delete draft (lead's choice in the spec)");

    const built = await ready();
    assert.deepEqual((await call(app, built.owner, "GET", url(built.tripId))).json().choices, ["archive", "remove"]);
  });

  test("AC-6: a trip that was built once is built for good, whatever its state now: a chat binding or a job that ran is enough (everProvisioned)", async () => {
    const viaBinding = await ready({ lifecycle: "draft" });
    await openBinding(pool, { tripId: viaBinding.tripId, chatId: "-1001111111111", platform: "telegram" });
    assert.equal((await call(app, viaBinding.owner, "GET", url(viaBinding.tripId))).json().built, true, "a binding was once made");
    const viaGroupToken = await ready({ lifecycle: "planned" });
    await pool.query("INSERT INTO control_plane.telegram_group_binding_tokens(id,trip_id,token_digest,issued_to_telegram_user_id,expires_at) VALUES ($1,$2,$3,'1', now() + interval '1 day')", [uid("gbt"), viaGroupToken.tripId, `sha256:${"a".repeat(64)}`]);
    assert.equal((await call(app, viaGroupToken.owner, "GET", url(viaGroupToken.tripId))).json().built, true, "a group-binding token was once issued");
  });

  test("AC-5: a built trip running now needs the safe word for both choices; one day after its end neither does; the zone is the trip's own", async () => {
    const f = await ready();
    // Dates and zone as the reconciler reads them: the plan snapshot's meta first, the columns after.
    await setDates(f.tripId, "2026-12-26", "2026-12-31", "Pacific/Auckland");
    clock.now = new Date("2026-12-25T12:00:00Z");
    let r = await call(app, f.owner, "GET", url(f.tripId));
    evidence("owner GET deletion, running now in its own zone (still the previous day in UTC)", r);
    assert.equal(r.json().runningNow, true);
    assert.equal(r.json().safeWordRequired, true);
    assert.deepEqual(r.json().choices, ["archive", "remove"], "both choices stay offered; the safe word is asked for each");
    // The same instant for a trip with no zone and the same dates: still running (the widest reading).
    await setDates(f.tripId, "2026-12-26", "2026-12-31", null);
    assert.equal((await call(app, f.owner, "GET", url(f.tripId))).json().runningNow, true);
    // One day after the end date, in the trip's own zone.
    await setDates(f.tripId, "2026-12-26", "2026-12-31", "Pacific/Auckland");
    clock.now = new Date("2026-12-31T12:00:00Z");
    r = await call(app, f.owner, "GET", url(f.tripId));
    assert.equal(r.json().runningNow, false);
    assert.equal(r.json().safeWordRequired, false);
    clock.now = new Date("2026-12-25T12:00:00Z");
  });

  test("AC-5: the dates are the ones the reconciler reads: the plan snapshot's departure and return first, the columns after", async () => {
    const f = await ready();
    await pool.query(
      `UPDATE control_plane.trips SET start_date = '2027-03-01', end_date = '2027-03-09',
              plan_snapshot = '{"meta":{"timezone":"UTC","departure":"2026-12-24T09:00:00+00:00","returnDate":"2026-12-27"}}'::jsonb WHERE id = $1`, [f.tripId]);
    assert.equal((await call(app, f.owner, "GET", url(f.tripId))).json().runningNow, true, "the snapshot says the trip is on now, the columns say March");
  });

  test("a safe word is not asked of a draft, even with dates that include today", async () => {
    const f = await ready({ lifecycle: "draft" });
    await setDates(f.tripId, "2026-12-20", "2026-12-30", "UTC");
    const body = (await call(app, f.owner, "GET", url(f.tripId))).json();
    assert.equal(body.runningNow, true);
    assert.equal(body.safeWordRequired, false);
    assert.deepEqual(body.choices, ["delete_draft"]);
  });

  test("a provision job that is not finished is reported as busy (the request routes of S2 refuse it with TRIP_BUSY); a finished one is not", async () => {
    const f = await ready();
    assert.equal((await call(app, f.owner, "GET", url(f.tripId))).json().busy, false);
    const insertJob = async (tripId: string, state: string) => {
      const plan = uid("plan");
      await pool.query(
        "INSERT INTO control_plane.plans (id, trip_id, kind, digest, status, desired) VALUES ($1, $2, 'provision', $3, 'approved', '{}'::jsonb)",
        [plan, tripId, `sha256:${randomBytes(32).toString("hex")}`]);
      await pool.query(
        `INSERT INTO control_plane.jobs (id, trip_id, plan_id, job_type, idempotency_key, correlation_id, state, safe_error_code)
         VALUES ($1, $2, $3, 'provision', $4, $5, $6, $7)`,
        [uid("job"), tripId, plan, uid("idem"), uid("corr"), state, state === "failed" ? "PROVISION_TEST_FAILURE" : null]);
    };
    for (const state of ["succeeded", "failed", "cancelled"]) {
      const g = await ready(); await insertJob(g.tripId, state);
      assert.equal((await call(app, g.owner, "GET", url(g.tripId))).json().busy, false, state);
    }
    for (const state of ["queued", "waiting_for_user_action", "running"]) {
      const g = await ready(); await insertJob(g.tripId, state);
      assert.equal((await call(app, g.owner, "GET", url(g.tripId))).json().busy, true, state);
    }
  });

  test("AC-2: a co-organizer, a member, a stranger, the owner of another trip and a trip that does not exist all get one 404", async () => {
    const f = await ready();
    const before = await pool.query("SELECT count(*)::int AS n FROM control_plane.trip_deletion_requests");
    for (const [label, session, id] of [
      ["co-organizer (organizer role, dashboard access)", f.co, f.tripId], ["member", f.member, f.tripId], ["stranger", f.stranger, f.tripId],
      ["owner of another trip", f.otherOwner, f.tripId], ["owner, a trip that does not exist", f.owner, "trip_doesnotexist0001"],
    ] as const) {
      const r = await call(app, session, "GET", url(id));
      evidence(`${label} GET deletion`, r);
      notFound(r);
    }
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.trip_deletion_requests")).rows[0].n, before.rows[0].n, "nothing changed");
    // The same bodies for all of them: they cannot be told apart.
    const bodies = new Set((await Promise.all([f.co, f.member, f.stranger, f.otherOwner].map((s) => call(app, s, "GET", url(f.tripId))))).map((r) => r.body));
    assert.equal(bodies.size, 1);
  });

  test("AC-2: an owner whose membership ended, and a retired trip, are 404 too", async () => {
    const f = await ready();
    await pool.query("UPDATE control_plane.trip_memberships SET status = 'revoked' WHERE trip_id = $1 AND user_id = $2", [f.tripId, f.ownerId]);
    notFound(await call(app, f.owner, "GET", url(f.tripId)));
    const retired = await ready();
    await pool.query("UPDATE control_plane.trips SET slug = 'retired-' || slug WHERE id = $1", [retired.tripId]);
    notFound(await call(app, retired.owner, "GET", url(retired.tripId)));
  });

  test("AC-2: an owner without dashboard access is not the owner (tripEntitlement().owner needs both)", async () => {
    const f = await ready();
    await pool.query("UPDATE control_plane.trip_memberships SET dashboard_access = false WHERE trip_id = $1 AND user_id = $2", [f.tripId, f.ownerId]);
    notFound(await call(app, f.owner, "GET", url(f.tripId)));
  });

  test("AC-2: the agent key and an operator key are not the portal's authentication: no cookie is a 401, and a key beside a co-organizer's cookie opens nothing", async () => {
    const f = await ready();
    for (const header of ["Bearer agent-api-key-for-tests", "Bearer operator-key-for-tests", "agent-api-key-for-tests"]) {
      const r = await call(app, null, "GET", url(f.tripId), undefined, { authorization: header, "x-api-key": "agent-api-key-for-tests", "x-operator-key": "operator-key-for-tests" });
      evidence(`a key and no cookie (${header.split(" ")[0]})`, r);
      assert.equal(r.statusCode, 401, "the portal reads a session cookie and nothing else");
      assert.deepEqual(r.json(), { error: "AUTHENTICATION_REQUIRED" });
      assert.ok(!r.body.includes(f.tripId));
    }
    // A key does not lift a co-organizer to owner.
    const r = await call(app, f.co, "GET", url(f.tripId), undefined, { authorization: "Bearer agent-api-key-for-tests" });
    notFound(r);
  });

  test("AC-3: a Telegram-minted session of the owner is refused 403 ACCOUNT_SIGN_IN_REQUIRED, before the handler", async () => {
    const f = await ready();
    const telegram = await telegramMintedSession(pool, app, f.ownerId, f.tripId);
    const r = await call(app, telegram, "GET", url(f.tripId));
    evidence("owner's Telegram-minted session GET deletion", r);
    assert.equal(r.statusCode, 403, r.body);
    assert.equal(r.json().error, "ACCOUNT_SIGN_IN_REQUIRED");
    assert.ok(!r.body.includes("choices"));
    // It is the same refusal for a trip that does not exist: the session's scope is what refuses, not what it names.
    assert.equal((await call(app, telegram, "GET", url("trip_doesnotexist0001"))).statusCode, 403);
  });

  test("AC-3: an owner session whose sign-in method is not a full one is refused 403 FULL_SIGN_IN_REQUIRED, NULL included", async () => {
    const f = await ready();
    for (const method of [null, "email_link", "password_reset", "invite", "trip_password"] as const) {
      const session = await sessionWith(pool, f.ownerId, method);
      const r = await call(app, session, "GET", url(f.tripId));
      evidence(`owner on a session with sign_in_method=${method}`, r);
      assert.equal(r.statusCode, 403, `${method}: ${r.body}`);
      assert.equal(r.json().error, "FULL_SIGN_IN_REQUIRED", String(method));
      assert.ok(typeof r.json().message === "string" && r.json().message.length > 0);
      assert.ok(!("choices" in r.json()) && !("counts" in r.json()), "a refused session learns nothing about the trip");
    }
    for (const method of ["password", "google"] as const) {
      const r = await call(app, await sessionWith(pool, f.ownerId, method), "GET", url(f.tripId));
      assert.equal(r.statusCode, 200, `${method}: ${r.body}`);
    }
  });

  test("AC-3: the order is owner, then switch, then sign-in method: a co-organizer or a stranger on a weak session still gets the 404, and a weak owner session with the switch off too", async () => {
    const f = await ready();
    for (const id of [f.coId, f.memberId, f.strangerId, f.otherOwnerId]) {
      notFound(await call(app, await sessionWith(pool, id, null), "GET", url(f.tripId)));
      notFound(await call(app, await sessionWith(pool, id, "email_link"), "GET", url(f.tripId)));
    }
    const off = await ready({ on: false });
    notFound(await call(app, await sessionWith(pool, off.ownerId, null), "GET", url(off.tripId)));
  });

  test("a session that has ended, or was never made, is a 401 and says nothing about the trip", async () => {
    const f = await ready();
    await pool.query("UPDATE control_plane.web_sessions SET revoked_at = now() WHERE user_id = $1", [f.ownerId]);
    const r = await call(app, f.owner, "GET", url(f.tripId));
    assert.equal(r.statusCode, 401);
    assert.equal((await call(app, null, "GET", url(f.tripId))).statusCode, 401);
  });

  test("a preview changes nothing: no request, no lock left, no row written for the trip", async () => {
    const f = await ready();
    const snapshot = async () => JSON.stringify((await pool.query("SELECT * FROM control_plane.trips WHERE id = $1", [f.tripId])).rows);
    const before = await snapshot();
    for (let i = 0; i < 3; i += 1) assert.equal((await call(app, f.owner, "GET", url(f.tripId))).statusCode, 200);
    assert.equal(await snapshot(), before);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.trip_deletion_requests")).rows[0].n, 0);
  });

  test("the archive, restore and export routes do not exist yet (S4, S7)", async () => {
    const f = await ready();
    for (const [method, path] of [["POST", "archive"], ["POST", "restore"], ["DELETE", "archive"], ["GET", "export"]] as const) {
      const r = await call(app, f.owner, method, `/v1/trips/${f.tripId}/${path}`, method === "GET" ? undefined : { name: "Alsace Christmas" });
      assert.equal(r.statusCode, 404, `${method} ${path} must not exist yet: ${r.body}`);
    }
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.trip_deletion_requests")).rows[0].n, 0);
  });

  test("a trip that already has a deletion request, or is archived, is offered nothing", async () => {
    const f = await ready();
    await pool.query("UPDATE control_plane.trips SET deletion_requested_at = now() WHERE id = $1", [f.tripId]);
    const r = await call(app, f.owner, "GET", url(f.tripId));
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.json().choices, []);
    assert.equal(r.json().deletionRequested, true);
    const archived = await ready();
    await pool.query("UPDATE control_plane.trips SET archived_at = now(), archived_by = $2 WHERE id = $1", [archived.tripId, archived.ownerId]);
    assert.deepEqual((await call(app, archived.owner, "GET", url(archived.tripId))).json().choices, []);
  });

  test("the disposition the preview reports is the trip's own mark", async () => {
    const f = await ready();
    await pool.query("UPDATE control_plane.trips SET disposition = 'cancelled', disposition_at = now(), disposition_by = $2 WHERE id = $1", [f.tripId, f.coId]);
    const body = (await call(app, f.owner, "GET", url(f.tripId))).json();
    assert.equal(body.disposition, "cancelled");
    assert.deepEqual(body.choices, ["archive", "remove"], "a cancelled trip is offered the same two choices (AC-35)");
  });
});
