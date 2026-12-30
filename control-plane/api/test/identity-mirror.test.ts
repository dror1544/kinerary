/**
 * The site's mirror of the identity record, pushed from the control plane (single-message-identity project, PR 5; `identity/mirror.ts`).
 *
 * The push: only with `single_identity` on (off: nothing is read from the table and the site is not asked), the whole set, never truncated past
 * the bound, a failure is one fixed-word line and never throws. The schedule: after a writer's commit and after a removal, debounced, and best
 * effort (a failing site never fails the action that caused the push). The wire: the gateway route, a redirect is never followed, the answer is read
 * as two counts. Sender keys here are obviously synthetic.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import type pg from "pg";
import { setFeatureSwitch } from "../src/feature-switches.js";
import {
  MIRROR_MAX_PENDING, MIRROR_MAX_ROWS, configureIdentityMirror, httpMirrorSite, identityMirrorSettled, pushIdentityMirror, readMirrorRows, scheduleIdentityMirrorPush,
  type MirrorPut, type MirrorRow, type MirrorSite,
} from "../src/identity/mirror.js";
import { identityShadow, resetShadowCaches, shadowSettled } from "../src/identity/shadow.js";
import { removeMember } from "../src/member-removal.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";
import { freshDatabase, mkMember, mkTrip, mkUser } from "./support/whatsapp-fixture.js";

const SKIP = !testDatabaseUrl();
const WA = `wa_${"a1".repeat(16)}`;
const WA2 = `wa_${"b2".repeat(16)}`;
const TG = "111222333";

const recorder = (answer: MirrorPut = { kind: "ok", stored: 0, refused: 0 }) => {
  const calls: Array<{ tripId: string; rows: readonly MirrorRow[] }> = [];
  const site: MirrorSite = { put: async (tripId, rows) => { calls.push({ tripId, rows: [...rows] }); return answer; } };
  return { site, calls };
};
const row = (over: Partial<MirrorRow> = {}): MirrorRow => ({ channel: "whatsapp", senderKey: WA, username: "noa", state: "seen", firstSeen: "2026-12-01T10:00:00.000Z", lastSeen: "2026-12-04T10:00:00.000Z", lastPhotoAt: null, decidedBy: "organizer", ...over });

describe("the wire (no database)", () => {
  const origin = "https://gateway.example.test";
  const fake = (response: { status: number; body?: unknown; headers?: Record<string, string> }) => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(typeof response.body === "string" ? response.body : JSON.stringify(response.body ?? {}), { status: response.status, headers: { "content-type": "application/json", ...(response.headers ?? {}) } });
    }) as unknown as typeof fetch;
    return { seen, site: httpMirrorSite({ runtimeOrigin: origin, exchangeKey: "exchange-key", fetchImpl }) };
  };
  test("one PUT to the gateway's identities route on the exchange key, a body of the rows alone (the trip rides the path), and two counts read back", async () => {
    const { seen, site } = fake({ status: 200, body: { ok: true, stored: 1, refused: 0 } });
    assert.deepEqual(await site.put("trip_abc12345", [row()]), { kind: "ok", stored: 1, refused: 0 });
    assert.equal(seen[0]!.url, `${origin}/internal/t/trip_abc12345/identities`);
    assert.equal(seen[0]!.init.method, "PUT");
    assert.equal(seen[0]!.init.redirect, "manual");
    assert.equal((seen[0]!.init.headers as Record<string, string>)["x-api-key"], "exchange-key");
    assert.deepEqual(JSON.parse(String(seen[0]!.init.body)), { identities: [row()] });
  });
  test("every answer the site can give is one outcome word; a redirect, an oversized answer and a throw are unreachable; nothing throws", async () => {
    const cases: Array<[Parameters<typeof fake>[0], MirrorPut["kind"]]> = [
      [{ status: 409, body: { error: "feature_off" } }, "feature_off"], [{ status: 409, body: { error: "other" } }, "unreachable"], [{ status: 404, body: {} }, "unavailable"],
      [{ status: 400, body: {} }, "refused"], [{ status: 401, body: {} }, "refused"], [{ status: 403, body: {} }, "refused"], [{ status: 413, body: {} }, "refused"],
      [{ status: 500, body: "boom" }, "unreachable"], [{ status: 502, body: {} }, "unreachable"], [{ status: 302, body: "", headers: { location: "http://127.0.0.1:9/x" } }, "unreachable"],
      [{ status: 200, body: { ok: true } }, "unreachable"], [{ status: 200, body: { ok: false, stored: 0, refused: 0 } }, "unreachable"], [{ status: 200, body: "not json" }, "unreachable"],
      [{ status: 200, body: { ok: true, stored: 1, refused: 0 }, headers: { "content-length": "999999" } }, "unreachable"],
    ];
    for (const [response, kind] of cases) assert.equal((await fake(response).site.put("trip_abc12345", [])).kind, kind, JSON.stringify(response));
    // NIT: the answer is read to a bound, not to its end: a long body with no declared length is unreachable, not buffered.
    assert.equal((await fake({ status: 200, body: JSON.stringify({ ok: true, stored: 1, refused: 0, pad: "x".repeat(8000) }) }).site.put("trip_abc12345", [])).kind, "unreachable");
    const throwing = httpMirrorSite({ runtimeOrigin: origin, exchangeKey: "k", fetchImpl: (async () => { throw new Error("connect ECONNREFUSED"); }) as unknown as typeof fetch });
    assert.deepEqual(await throwing.put("trip_abc12345", []), { kind: "unreachable" });
  });
});

describe("the push and its schedule (database)", { skip: SKIP }, () => {
  let pool: pg.Pool;
  before(async () => { pool = await freshDatabase(); });
  after(async () => { await pool?.end(); });

  const enable = async (tripId: string, on = true) => {
    const result = await setFeatureSwitch(pool, { switch: "single_identity", enabled: on, scope: "trip", trip: tripId, live: true, by: "test" });
    assert.ok(result.ok, JSON.stringify(result));
    resetShadowCaches(pool);
  };
  const world = async (on = true) => {
    const tripId = await mkTrip(pool);
    const ownerId = await mkUser(pool, "Dana Owner");
    await mkMember(pool, tripId, ownerId, "owner");
    if (on) await enable(tripId);
    return { tripId, ownerId };
  };
  const insert = (tripId: string, over: Record<string, unknown> = {}) => {
    const v = { channel: "whatsapp", key: WA, username: "noa", via: "organizer_confirmed", by: "organizer", state: "seen", ...over };
    return pool.query(
      `INSERT INTO control_plane.trip_identities (id, trip_id, channel, sender_key, participant_username, verified_via, decided_by, decided_at, state, first_seen_at, last_seen_at, last_photo_at)
       VALUES ('tid_' || md5(random()::text), $1, $2, $3, $4, $5, $6, '2026-12-03T10:00:00Z', $7, '2026-12-01T10:00:00Z', '2026-12-04T10:00:00Z', $8)`,
      [tripId, v.channel, v.key, v.username, v.username === null ? null : v.via, v.by, v.state, v.photo ?? null],
    );
  };

  test("SWITCH OFF: nothing is read and the site is not asked; a scheduled push finds the switch off and does nothing either", async () => {
    const { tripId } = await world(false);
    await insert(tripId);
    const { site, calls } = recorder();
    assert.deepEqual(await pushIdentityMirror(pool, tripId, site), { kind: "disabled" });
    const stop = configureIdentityMirror(pool, { site, debounceMs: 5, minGapMs: 0 });
    scheduleIdentityMirrorPush(pool, tripId);
    await new Promise((r) => setTimeout(r, 40));
    await identityMirrorSettled(pool);
    stop();
    assert.deepEqual(calls, []);
  });

  test("ON: the whole set goes in the site's shape, in a fixed order, with ISO instants and no other field", async () => {
    const { tripId } = await world();
    await insert(tripId, { key: WA2, username: null, by: null, state: "ignored" });
    await insert(tripId, { channel: "telegram", key: TG, username: "gil", via: "group_chat_claim", by: "self", photo: "2026-12-04T09:00:00Z" });
    await insert(tripId);
    const { site, calls } = recorder({ kind: "ok", stored: 3, refused: 0 });
    assert.deepEqual(await pushIdentityMirror(pool, tripId, site), { kind: "pushed", stored: 3, refused: 0 });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]!.rows.map((r) => [r.channel, r.senderKey]), [["telegram", TG], ["whatsapp", WA], ["whatsapp", WA2]]);
    assert.deepEqual(calls[0]!.rows[0], { channel: "telegram", senderKey: TG, username: "gil", state: "seen", firstSeen: "2026-12-01T10:00:00.000Z", lastSeen: "2026-12-04T10:00:00.000Z", lastPhotoAt: "2026-12-04T09:00:00.000Z", decidedBy: "self" });
    assert.deepEqual(Object.keys(calls[0]!.rows[0]!).sort(), ["channel", "decidedBy", "firstSeen", "lastPhotoAt", "lastSeen", "senderKey", "state", "username"]);
    assert.deepEqual([calls[0]!.rows[2]!.username, calls[0]!.rows[2]!.state, calls[0]!.rows[2]!.decidedBy], [null, "ignored", null]);
  });

  test("a trip past the site's bound is NOT pushed (a replace of a truncated set would delete rows there), and the log says so in fixed words", async () => {
    const { tripId } = await world();
    await pool.query(
      `INSERT INTO control_plane.trip_identities (id, trip_id, channel, sender_key, state, first_seen_at, last_seen_at)
       SELECT 'tid_' || md5(random()::text || g::text), $1, 'whatsapp', 'wa_' || lpad(to_hex(g), 32, '0'), 'seen', now(), now() FROM generate_series(1, $2) g`,
      [tripId, MIRROR_MAX_ROWS + 1],
    );
    assert.equal((await readMirrorRows(pool, tripId)).length, MIRROR_MAX_ROWS + 1, "the read stops one past the bound, so the excess is seen");
    const { site, calls } = recorder();
    const lines: string[] = [];
    assert.deepEqual(await pushIdentityMirror(pool, tripId, site, { log: (l) => lines.push(l) }), { kind: "too_many" });
    assert.deepEqual(calls, []);
    assert.ok(lines.some((l) => l.includes("identity.mirror_push_skipped") && l.includes("too_many")), lines.join("\n"));
  });

  test("a failing site is one fixed-word line (no key, name or detail) and never throws; a partial answer says so by count", async () => {
    const { tripId } = await world();
    await insert(tripId);
    const lines: string[] = [];
    for (const kind of ["feature_off", "unavailable", "refused", "unreachable"] as const) {
      const out = await pushIdentityMirror(pool, tripId, recorder({ kind }).site, { log: (l) => lines.push(l) });
      assert.deepEqual(out, { kind: "site", site: kind });
    }
    const throwing: MirrorSite = { put: async () => { throw new Error(`boom ${WA} noa`); } };
    assert.deepEqual(await pushIdentityMirror(pool, tripId, throwing, { log: (l) => lines.push(l) }), { kind: "site", site: "unreachable" });
    const partial = await pushIdentityMirror(pool, tripId, recorder({ kind: "ok", stored: 0, refused: 1 }).site, { log: (l) => lines.push(l) });
    assert.deepEqual(partial, { kind: "pushed", stored: 0, refused: 1 });
    const text = lines.join("\n");
    assert.ok(text.includes("identity.mirror_push_failed") && text.includes("identity.mirror_push_partial"));
    for (const secret of [WA, "noa", tripId, "boom"]) assert.ok(!text.includes(secret), `${secret} is in no log line`);
    const dead = { query: async () => { throw new Error("db down postgres://u:secret@h/x"); } } as unknown as pg.Pool;
    assert.deepEqual((await pushIdentityMirror(dead, tripId, recorder().site)).kind, "disabled", "a switch that cannot be read is off");
  });

  test("a write through the shadow pushes after its commit, once for a burst (debounced); a refused write pushes nothing; the push's failure never reaches the writer", async () => {
    const { tripId } = await world();
    const { site, calls } = recorder();
    const stop = configureIdentityMirror(pool, { site, debounceMs: 25, minGapMs: 0 });
    const shadow = identityShadow(pool);
    shadow.set(tripId, "whatsapp", WA, { username: "noa", decidedBy: "organizer", verifiedVia: "organizer_confirmed", at: new Date("2026-12-04T10:00:00Z") });
    shadow.set(tripId, "whatsapp", WA2, { username: "gil", decidedBy: "organizer", verifiedVia: "organizer_confirmed", at: new Date("2026-12-04T10:00:00Z") });
    shadow.sighting(tripId, "whatsapp", `wa_${"c3".repeat(16)}`, { at: new Date("2026-12-04T10:00:00Z") });
    await shadowSettled();
    await new Promise((r) => setTimeout(r, 80));
    await identityMirrorSettled(pool);
    // A burst is coalesced (under load a late write can add a second push, never one per write), and the last push carries all three rows.
    assert.ok(calls.length >= 1 && calls.length <= 2, `three writes, ${calls.length} pushes`);
    assert.equal(calls[calls.length - 1]!.rows.length, 3);
    await new Promise((r) => setTimeout(r, 120));
    await identityMirrorSettled(pool);
    // A replay changes nothing, so nothing is pushed.
    calls.length = 0;
    shadow.set(tripId, "whatsapp", WA, { username: "noa", decidedBy: "organizer", verifiedVia: "organizer_confirmed", at: new Date("2026-12-04T10:00:00Z") });
    await shadowSettled();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(calls.length, 0);
    // A site that throws does not fail the write.
    const lines: string[] = [];
    stop();
    const stop2 = configureIdentityMirror(pool, { site: { put: async () => { throw new Error("down"); } }, log: (l) => lines.push(l), debounceMs: 5, minGapMs: 0 });
    shadow.set(tripId, "whatsapp", `wa_${"d4".repeat(16)}`, { username: "ofer", decidedBy: "organizer", verifiedVia: "organizer_confirmed", at: new Date("2026-12-04T10:05:00Z") });
    await shadowSettled();
    await new Promise((r) => setTimeout(r, 40));
    await identityMirrorSettled(pool);
    stop2();
    assert.equal((await pool.query("SELECT 1 FROM control_plane.trip_identities WHERE trip_id = $1 AND participant_username = 'ofer'", [tripId])).rowCount, 1, "the write stands");
    assert.ok(lines.some((l) => l.includes("identity.mirror_push_failed")));
  });

  test("a push is spaced: two writes a moment apart on one trip are two pushes no closer than the gap, and the later one carries both", async () => {
    const { tripId } = await world();
    const { site, calls } = recorder();
    let t = 1_000_000;
    const stop = configureIdentityMirror(pool, { site, debounceMs: 5, minGapMs: 120, now: () => t });
    scheduleIdentityMirrorPush(pool, tripId);
    await new Promise((r) => setTimeout(r, 40));
    await identityMirrorSettled(pool);
    assert.equal(calls.length, 1);
    await insert(tripId);
    t += 20; // 20 ms later by the pusher's clock: inside the gap
    scheduleIdentityMirrorPush(pool, tripId);
    scheduleIdentityMirrorPush(pool, tripId); // coalesced
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(calls.length, 1, "still inside the gap");
    await new Promise((r) => setTimeout(r, 160));
    await identityMirrorSettled(pool);
    stop();
    assert.equal(calls.length, 2);
    assert.equal(calls[1]!.rows.length, 1);
  });

  test("REMOVAL: the rows removeMember ended stop naming their person in the site's mirror at the next push (a removal goes through no writer, so only this push or the sweep clears them)", async () => {
    const { tripId, ownerId } = await world();
    const user = await mkUser(pool, "Pass Word"); await mkMember(pool, tripId, user, "member");
    await pool.query("INSERT INTO control_plane.web_password_credentials (user_id, trip_id, runtime_username, password_hash) VALUES ($1, $2, 'pwd', $3)", [user, tripId, "h".repeat(40)]);
    await insert(tripId, { username: "pwd" });
    await insert(tripId, { key: WA2, username: "noa" });
    const { site, calls } = recorder();
    const stop = configureIdentityMirror(pool, { site, debounceMs: 5, minGapMs: 0 });
    assert.equal((await removeMember(pool, { tripId, actorUserId: ownerId, targetUserId: user })).ok, true);
    await new Promise((r) => setTimeout(r, 40));
    await identityMirrorSettled(pool);
    stop();
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]!.rows.map((r) => r.username), [null, "noa"], "the removed member's row names nobody any more (R2-2: the nameless removal row stays, so the old number cannot be handed on)");
    assert.deepEqual(calls[0]!.rows.filter((r) => r.username === null).map((r) => [r.state, r.decidedBy]), [["ignored", "organizer"]]);
  });

  test("REMOVAL with the switch OFF: the same removal pushes nothing", async () => {
    const { tripId, ownerId } = await world(false);
    const user = await mkUser(pool, "Gone"); await mkMember(pool, tripId, user, "member");
    await pool.query("INSERT INTO control_plane.web_password_credentials (user_id, trip_id, runtime_username, password_hash) VALUES ($1, $2, 'gone', $3)", [user, tripId, "h".repeat(40)]);
    const { site, calls } = recorder();
    const stop = configureIdentityMirror(pool, { site, debounceMs: 5, minGapMs: 0 });
    assert.equal((await removeMember(pool, { tripId, actorUserId: ownerId, targetUserId: user })).ok, true);
    await new Promise((r) => setTimeout(r, 40));
    await identityMirrorSettled(pool);
    stop();
    assert.deepEqual(calls, []);
  });

  test("F5: a row the site would refuse (a web username that is not its handle shape) is left out and counted; the rest still goes, so one bad row cannot wedge the trip's mirror", async () => {
    const { tripId } = await world();
    await insert(tripId);
    await insert(tripId, { channel: "web", key: `webu_${"e5".repeat(16)}`, username: "Noa Cohen", via: "site_login", by: "system" });
    await insert(tripId, { channel: "web", key: `webu_${"f6".repeat(16)}`, username: "gil", via: "site_login", by: "system" });
    const { site, calls } = recorder({ kind: "ok", stored: 2, refused: 0 });
    const lines: string[] = [];
    assert.deepEqual(await pushIdentityMirror(pool, tripId, site, { log: (l) => lines.push(l) }), { kind: "pushed", stored: 2, refused: 0 });
    assert.deepEqual(calls[0]!.rows.map((r) => r.username).sort(), ["gil", "noa"]);
    const text = lines.join("\n");
    assert.ok(text.includes("identity.mirror_push_filtered") && /"filtered":1\b/.test(text), text);
    assert.ok(!text.includes("Noa Cohen") && !text.includes(tripId));
  });

  test("NIT: dropped schedules past the pending bound are one aggregate line a minute with a count, not a line per drop", async () => {
    const lines: string[] = [];
    let t = 9_000_000;
    const { site } = recorder();
    const stop = configureIdentityMirror(pool, { site, log: (l) => lines.push(l), now: () => t, debounceMs: 600_000, minGapMs: 0 });
    for (let i = 0; i < MIRROR_MAX_PENDING + 50; i++) scheduleIdentityMirrorPush(pool, `trip_drop${String(i).padStart(6, "0")}`);
    const dropLines = () => lines.filter((l) => l.includes("identity.mirror_push_dropped"));
    assert.equal(dropLines().length, 1, "50 drops, one line");
    assert.ok(/"dropped":1\b/.test(dropLines()[0]!), "the first line says what had been dropped by then");
    t += 61_000;
    for (let i = 0; i < 10; i++) scheduleIdentityMirrorPush(pool, `trip_dropb${String(i).padStart(5, "0")}`);
    assert.equal(dropLines().length, 2);
    assert.ok(/"dropped":50\b/.test(dropLines()[1]!), "the second line carries the 49 held back plus its own");
    stop();
    assert.ok(!lines.join("\n").includes("trip_drop"), "no trip id in the line");
  });

  test("F1: the push is configured where the writer runs. The api and the relay are separate processes with a pool each; a removal on the api's pool pushes through the api's mirror, not the relay's", async () => {
    const { tripId, ownerId } = await world();
    const user = await mkUser(pool, "Pass Word"); await mkMember(pool, tripId, user, "member");
    await pool.query("INSERT INTO control_plane.web_password_credentials (user_id, trip_id, runtime_username, password_hash) VALUES ($1, $2, 'pwd', $3)", [user, tripId, "h".repeat(40)]);
    await insert(tripId, { username: "pwd" });
    await insert(tripId, { key: WA2, username: "noa" });
    const relayPool = pool; // the relay's own pool, with its own mirror
    const apiPool = testPool({ max: 4 });
    try {
      const api = recorder(), relay = recorder();
      const stopRelay = configureIdentityMirror(relayPool, { site: relay.site, debounceMs: 5, minGapMs: 0 });
      // Configured on the relay's pool only (the bug): the api's removal pushes nowhere.
      const bystander = await mkUser(pool, "Bystander"); await mkMember(pool, tripId, bystander, "member");
      assert.equal((await removeMember(apiPool, { tripId, actorUserId: ownerId, targetUserId: bystander })).ok, true);
      await new Promise((r) => setTimeout(r, 40));
      await identityMirrorSettled(apiPool); await identityMirrorSettled(relayPool);
      assert.deepEqual([api.calls.length, relay.calls.length], [0, 0], "a mirror on another pool is not this pool's");
      // Configured on the api's pool as the api's startup now does: the removal on that pool pushes through it.
      const stopApi = configureIdentityMirror(apiPool, { site: api.site, debounceMs: 5, minGapMs: 0 });
      assert.equal((await removeMember(apiPool, { tripId, actorUserId: ownerId, targetUserId: user })).ok, true);
      await new Promise((r) => setTimeout(r, 40));
      await identityMirrorSettled(apiPool); await identityMirrorSettled(relayPool);
      stopApi(); stopRelay();
      assert.equal(api.calls.length, 1, "pushed through the api's mirror");
      assert.equal(relay.calls.length, 0, "the relay's mirror is not involved");
      assert.deepEqual(api.calls[0]!.rows.map((r) => r.username), [null, "noa"], "the removed member's row names nobody in what the site is sent");
    } finally {
      await apiPool.end();
    }
  });

  test("F1 (wiring): both processes configure the mirror on their own pool, and every writer that reaches the site's mirror from the api's process is covered by that call", () => {
    const here = new URL("../src/", import.meta.url);
    const api = readFileSync(new URL("server.ts", here), "utf8");
    const relay = readFileSync(new URL("relay/server.ts", here), "utf8");
    for (const [name, source] of [["server.ts", api], ["relay/server.ts", relay]] as const) {
      assert.ok(/configureIdentityMirror\(\s*pool\b|configureIdentityMirror\(\s*runtime\.db\b/.test(source), `${name} configures the mirror on its own pool`);
      assert.ok(source.includes("httpMirrorSite("), `${name} builds the http mirror site`);
    }
    assert.ok(/stopIdentityMirror\?\.\(\)/.test(api), "the api stops it on close");
  });

  test("scheduling with no mirror configured, a bad trip id and a hostile db is a silent no-op", () => {
    assert.doesNotThrow(() => scheduleIdentityMirrorPush(pool, "trip_never_configured"));
    assert.doesNotThrow(() => scheduleIdentityMirrorPush({}, ""));
    assert.doesNotThrow(() => scheduleIdentityMirrorPush(null as never, "x"));
  });
});
