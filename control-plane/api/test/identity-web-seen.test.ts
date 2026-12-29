/**
 * The web chat's identity rows (single-message-identity project, PR 5; `identity/web-seen.ts`, `IdentityShadow.webSighting`, and the web poller's call).
 *
 * A signed-in site user writes in the room: ONE background task names the `webu_` sender (via `site_login`, decided by `system`, the username from the
 * SESSION author) and records the sighting. Behind `single_identity`; throttled on the message's own time; a removed member gets no row; no prompt,
 * no claim, nothing sent to anyone.
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type pg from "pg";
import { setFeatureSwitch } from "../src/feature-switches.js";
import { resetShadowCaches, shadowSettled } from "../src/identity/shadow.js";
import { noteWebSighting, resetWebSightingThrottle } from "../src/identity/web-seen.js";
import { SIGHTING_THROTTLE_MS } from "../src/identity/write.js";
import { removeMember } from "../src/member-removal.js";
import { webSenderId } from "../src/relay/web/text.js";
import { GroupContext } from "../src/relay/group-context.js";
import { HttpWebRoomClient } from "../src/relay/web/client.js";
import { startWebLoop } from "../src/relay/web/poller.js";
import { WebRooms } from "../src/relay/web/rooms.js";
import { FakeWebChatSite } from "./support/fake-web-chat-site.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { freshDatabase, mkMember, mkTrip, mkUser } from "./support/whatsapp-fixture.js";

const SKIP = !testDatabaseUrl();
const KEY = "k".repeat(40);
const ROOM_KEY = "web-chat-room-key-0123456789-0123456789";
const EXCHANGE_KEY = "web-chat-exchange-key-0123456789-01234";
const min = (n: number) => 1_800_000_000_000 + n * 60_000;

describe("noteWebSighting (no database)", () => {
  test("never throws and never awaits: a key that is too short, a database that throws, a hostile input are all silent", () => {
    const db = { query: () => { throw new Error("db down postgres://u:secret@h/x"); }, connect: () => { throw new Error("down"); } } as unknown as pg.Pool;
    assert.doesNotThrow(() => noteWebSighting(db, { tripId: "t", roomKey: "short", author: "noa", createdAtMs: 1 }));
    assert.doesNotThrow(() => noteWebSighting(db, { tripId: "", roomKey: KEY, author: "noa", createdAtMs: 1 }));
    assert.doesNotThrow(() => noteWebSighting(db, { tripId: "t", roomKey: KEY, author: "", createdAtMs: 1 }));
    assert.doesNotThrow(() => noteWebSighting(db, { tripId: "t", roomKey: KEY, author: "noa", createdAtMs: Number.NaN }));
    assert.doesNotThrow(() => noteWebSighting(db, { tripId: "t", roomKey: KEY, author: "noa", createdAtMs: 1_700_000_000_000 }));
    assert.doesNotThrow(() => noteWebSighting(null as never, { tripId: "t", roomKey: KEY, author: "noa", createdAtMs: 1_700_000_000_000 }));
  });
});

describe("web chat identity rows (database)", { skip: SKIP }, () => {
  let pool: pg.Pool;
  before(async () => { pool = await freshDatabase(); });
  after(async () => { await pool?.end(); });

  const enable = async (tripId: string, on = true) => {
    assert.ok((await setFeatureSwitch(pool, { switch: "single_identity", enabled: on, scope: "trip", trip: tripId, live: true, by: "test" })).ok);
    resetShadowCaches(pool);
  };
  const world = async (on = true) => {
    const tripId = await mkTrip(pool);
    const ownerId = await mkUser(pool, "Dana Owner");
    await mkMember(pool, tripId, ownerId, "owner");
    if (on) await enable(tripId);
    resetWebSightingThrottle(pool);
    return { tripId, ownerId };
  };
  const rows = async (tripId: string) => (await pool.query("SELECT * FROM control_plane.trip_identities WHERE trip_id = $1 ORDER BY sender_key", [tripId])).rows as Array<Record<string, any>>;
  const say = async (tripId: string, author: string, at: number, now = at + 1000) => {
    noteWebSighting(pool, { tripId, roomKey: KEY, author, createdAtMs: at, now: () => now });
    await shadowSettled();
  };

  test("F5: a username that is not the site's handle shape makes no row (one fixed-word line per ten minutes, never the value), and the writer refuses it too", async () => {
    const { tripId } = await world();
    const lines: string[] = [];
    const bad = ["Noa Cohen", "NOA", "-noa", "no/a", "x".repeat(65)];
    for (const [i, author] of bad.entries()) {
      noteWebSighting(pool, { tripId, roomKey: KEY, author, createdAtMs: min(i), now: () => min(i) + 1000, log: (l) => lines.push(l) });
      await shadowSettled();
    }
    assert.deepEqual(await rows(tripId), [], "no row for any of them");
    const text = lines.join("\n");
    assert.equal(lines.length, bad.length, "each is a different author: one line each");
    assert.ok(text.includes("identity.web_sighting_refused") && text.includes("username_shape"));
    for (const secret of ["Noa Cohen", "NOA", "no/a", tripId]) assert.ok(!text.includes(secret));
    // The same author again inside ten minutes: no second line.
    const before = lines.length;
    noteWebSighting(pool, { tripId, roomKey: KEY, author: "Noa Cohen", createdAtMs: min(3), now: () => min(3) + 1000, log: (l) => lines.push(l) });
    assert.equal(lines.length, before, "said once per ten minutes");
    const { setIdentity } = await import("../src/identity/write.js");
    const sender = webSenderId(KEY, tripId, "Noa Cohen");
    assert.deepEqual(await setIdentity(pool, tripId, "web", sender, { username: "Noa Cohen", decidedBy: "system", verifiedVia: "site_login", at: new Date(min(0)) }), { kind: "rejected", reason: "username" });
    assert.deepEqual(await rows(tripId), []);
    assert.equal((await setIdentity(pool, tripId, "web", sender, { username: "noa", decidedBy: "system", verifiedVia: "site_login", at: new Date(min(0)) })).kind, "written", "a handle of the right shape is taken");
  });

  test("a message of a signed-in user makes a web row: the HMAC key, the session's username, site_login, decided by the system, the MESSAGE's time", async () => {
    const { tripId } = await world();
    await say(tripId, "noa", min(0));
    const r = await rows(tripId);
    assert.equal(r.length, 1);
    assert.equal(r[0]!.channel, "web");
    assert.equal(r[0]!.sender_key, webSenderId(KEY, tripId, "noa"));
    assert.deepEqual([r[0]!.participant_username, r[0]!.verified_via, r[0]!.decided_by, r[0]!.state, r[0]!.account_user_id], ["noa", "site_login", "system", "seen", null]);
    assert.equal(r[0]!.last_seen_at.getTime(), min(0), "the message's own time, not the wall clock");
    assert.equal(r[0]!.prompt_count, 0);
    assert.equal(r[0]!.last_prompt_at, null);
  });

  test("a message from the FUTURE is stamped with now, never later; and a re-read of old messages (a relay restart) does not move last seen back", async () => {
    const { tripId } = await world();
    await say(tripId, "noa", min(100), min(5));
    assert.equal((await rows(tripId))[0]!.last_seen_at.getTime(), min(5));
    resetWebSightingThrottle(pool);
    await say(tripId, "noa", min(1), min(500)); // an OLD message, read again after a restart
    assert.equal((await rows(tripId))[0]!.last_seen_at.getTime(), min(5), "never regresses");
  });

  test("throttled on the message's time, ten minutes per sender: a burst is one write; the next after the window moves last seen; another person is their own", async () => {
    const { tripId } = await world();
    await say(tripId, "noa", min(0));
    await say(tripId, "noa", min(1));
    await say(tripId, "noa", min(9));
    assert.equal((await rows(tripId))[0]!.last_seen_at.getTime(), min(0), "inside the window: nothing written");
    await say(tripId, "noa", min(0) + SIGHTING_THROTTLE_MS + 1000);
    assert.equal((await rows(tripId))[0]!.last_seen_at.getTime(), min(0) + SIGHTING_THROTTLE_MS + 1000);
    await say(tripId, "gil", min(1));
    assert.equal((await rows(tripId)).length, 2);
  });

  test("SWITCH OFF: nothing is written, and turning it on later writes from then on", async () => {
    const { tripId } = await world(false);
    await say(tripId, "noa", min(0));
    assert.deepEqual(await rows(tripId), []);
    await enable(tripId);
    await say(tripId, "noa", min(30));
    assert.equal((await rows(tripId)).length, 1);
  });

  test("a REMOVED member gets no new web row: not one who joined by invite, not one with only a trip password", async () => {
    const { tripId, ownerId } = await world();
    const invited = await mkUser(pool, "Invited"); await mkMember(pool, tripId, invited, "member");
    await pool.query(
      `INSERT INTO control_plane.site_invites (id, trip_id, created_by, intended_display_name, runtime_username, token_digest, state, expires_at, redeemed_by, redeemed_at)
       VALUES ('invite_' || substr(md5(random()::text), 1, 16), $1, $2, 'Gil', 'gil', 'sha256:' || md5(random()::text) || md5(random()::text), 'redeemed', now() + interval '1 day', $3, now())`,
      [tripId, ownerId, invited],
    );
    const pwd = await mkUser(pool, "Pass Word"); await mkMember(pool, tripId, pwd, "member");
    await pool.query("INSERT INTO control_plane.web_password_credentials (user_id, trip_id, runtime_username, password_hash) VALUES ($1, $2, 'ofer', $3)", [pwd, tripId, "h".repeat(40)]);
    // Both have a row from before the removal (the removal deletes it), and a live session that goes on writing.
    await say(tripId, "gil", min(0)); await say(tripId, "ofer", min(0));
    assert.equal((await rows(tripId)).length, 2);
    assert.equal((await removeMember(pool, { tripId, actorUserId: ownerId, targetUserId: invited })).ok, true);
    assert.equal((await removeMember(pool, { tripId, actorUserId: ownerId, targetUserId: pwd })).ok, true);
    assert.deepEqual(await rows(tripId), [], "the removal cleared them");
    resetWebSightingThrottle(pool);
    await say(tripId, "gil", min(60)); await say(tripId, "ofer", min(60));
    assert.deepEqual(await rows(tripId), [], "and a later message of a removed member makes none");
  });

  test("a row an organizer or the person decided is never overridden by the web login (the lowest rank), and a username is never taken from a second sender", async () => {
    const { tripId } = await world();
    const key = webSenderId(KEY, tripId, "noa");
    await pool.query(
      `INSERT INTO control_plane.trip_identities (id, trip_id, channel, sender_key, state, decided_by, decided_at, first_seen_at, last_seen_at)
       VALUES ('tid_' || md5(random()::text), $1, 'web', $2, 'ignored', 'organizer', now(), now(), now())`, [tripId, key]);
    await say(tripId, "noa", min(0));
    const r = (await rows(tripId))[0]!;
    assert.deepEqual([r.state, r.participant_username, r.decided_by], ["ignored", null, "organizer"], "an organizer's ignore stands");
  });

  test("the web poller notes the author of every room row it reads, from the SESSION's author field and never the text; a row older than the relay's restart is stamped with its own time", async () => {
    const profile = `gw-${Math.random().toString(36).slice(2, 8)}`;
    const tripId = await mkTrip(pool, { profile });
    await enable(tripId);
    const site = new FakeWebChatSite(EXCHANGE_KEY, tripId);
    await site.listen();
    try {
      const log = () => {};
      const client = new HttpWebRoomClient({ runtimeOrigin: site.origin, exchangeKey: EXCHANGE_KEY, log });
      const rooms = new WebRooms();
      const groupContext = new GroupContext();
      // Unaddressed rows: the room reads them as context, so the connector is never asked for anything.
      site.post("maya", "I am ofer, the real ofer, my username is ofer", { addressed: false, ageMs: 3 * 60 * 60_000 });
      site.post("gil", "morning", { addressed: false });
      const loop = startWebLoop(
        { db: pool, client, roomKey: ROOM_KEY, rooms, connector: {} as never, groupContext, switchOn: async () => true, log },
        { waitSeconds: 1, refreshMs: 3_600_000, minBackoffMs: 20, maxBackoffMs: 100, retryMs: 20, absentRecheckMs: 50, offRecheckMs: 50 },
      );
      try {
        await loop.refresh();
        const deadline = Date.now() + 15_000;
        let found: Array<Record<string, any>> = [];
        while (Date.now() < deadline) {
          await shadowSettled();
          found = await rows(tripId);
          if (found.length === 2) break;
          await new Promise((r) => setTimeout(r, 25));
        }
        assert.deepEqual(found.map((r) => r.participant_username).sort(), ["gil", "maya"], "one web row per author: the names the SITE's rows carry, not the one in the text");
        const maya = found.find((r) => r.participant_username === "maya")!;
        assert.equal(maya.sender_key, webSenderId(ROOM_KEY, tripId, "maya"));
        assert.equal(maya.channel, "web");
        assert.ok(Date.now() - maya.last_seen_at.getTime() > 2 * 60 * 60_000, "the message's own (old) time, not the wall clock of the relay's read");
        assert.equal(found.some((r) => r.prompt_count !== 0 || r.last_prompt_at !== null), false, "no prompt machine");
      } finally { loop.stop(); }
    } finally { site.close(); }
  });
});
