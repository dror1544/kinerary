/**
 * The writers of `trip_identities`, the shadow of the old write sites and the dual read (single-message-identity project, PR 3).
 *
 * Two halves. The unit half needs no database: a stub `db` that counts queries proves a malformed call and a trip whose switch is off
 * never reach the table. The database half runs on a scratch `cptest_<name>` schema with every migration and walks: every writer, the
 * conflict matrix, the throttle, idempotency, removal through the REAL `removeMember` and then `resolveIdentity`, each old write site's
 * shadow, and failure injection with REAL Postgres failures (a renamed table, a seeded unique violation) to show the new path can never
 * change the old path's answer. The contract shape with two producers (`phases[].planned` / `phases[].venues`) is not touched.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type pg from "pg";
import { resolveTripPerson } from "../src/chat-router.js";
import { resolveWhatsAppPerson } from "../src/chat-binding-codes.js";
import { setFeatureSwitch } from "../src/feature-switches.js";
import { resolveIdentity } from "../src/identity/resolve.js";
import { IdentityShadow, identityShadow, resetShadowCaches, shadowSettled } from "../src/identity/shadow.js";
import {
  SIGHTING_THROTTLE_MS, VERIFIED_VIA, clearForRemoval, followSiteDecision, ignoreSender, markLeft, reconcileRoster, recordSighting, setIdentity,
} from "../src/identity/write.js";
import { removeMember } from "../src/member-removal.js";
import type { RosterPerson } from "../src/people.js";
import { claimTraveller, releaseSelfLink, reconcileSelfLinks, type IdentitySite } from "../src/relay/telegram-identity.js";
import {
  ORGANIZER_CONFIRMED, GROUP_MEMBERSHIP, claimWhatsAppTraveller, releaseIdentityLink, setSenderIgnored, syncSiteDecisions, type SenderSite, type SiteSender,
} from "../src/relay/whatsapp/identity-claim.js";
import { WhatsAppPresence } from "../src/relay/whatsapp/presence.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { freshDatabase, mkMember, mkTrip, mkUser } from "./support/whatsapp-fixture.js";

const SKIP = !testDatabaseUrl();
const hex = (n = 16) => randomBytes(n).toString("hex");
const wa = () => `wa_${hex()}`;
const web = () => `webu_${hex()}`;
let tgCounter = 7770001000;
const tg = () => String(++tgCounter);
const T0 = new Date("2026-12-17T10:00:00Z");
const after_ = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

function stubDb(handler: (sql: string, params: unknown[]) => { rows: unknown[]; rowCount?: number }) {
  const calls: string[] = [];
  const query = async (sql: string, params: unknown[] = []) => { calls.push(sql); return handler(sql, params); };
  const db = { query, connect: async () => ({ query, release() {} }) } as unknown as pg.Pool;
  return { db, calls };
}
const switchOff = (sql: string) => (sql.includes("feature_enabled") ? { rows: [{ enabled: false }] } : { rows: [] });

// ── unit ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

describe("a malformed call is rejected before any query; a trip with the switch off writes and reads nothing", () => {
  test("shapes", async () => {
    const { db, calls } = stubDb(switchOff);
    assert.deepEqual(await recordSighting(db, "", "telegram", "1", { at: T0 }), { kind: "rejected", reason: "trip" });
    assert.deepEqual(await recordSighting(db, "t", "sms", "1", { at: T0 }), { kind: "rejected", reason: "channel" });
    assert.deepEqual(await recordSighting(db, "t", "whatsapp", "5550001", { at: T0 }), { kind: "rejected", reason: "sender_key" });
    assert.deepEqual(await recordSighting(db, "t", "telegram", "5550001", { at: new Date("x") }), { kind: "rejected", reason: "time" });
    assert.deepEqual(await recordSighting(db, "t", "telegram", "5550001", { at: T0, displayName: 5 as never }), { kind: "rejected", reason: "name" });
    assert.deepEqual(await setIdentity(db, "t", "whatsapp", wa(), { username: "zack", decidedBy: "boss" as never, verifiedVia: "organizer_confirmed", at: T0 }), { kind: "rejected", reason: "decided_by" });
    assert.deepEqual(await setIdentity(db, "t", "whatsapp", wa(), { username: "zack", decidedBy: "organizer", at: T0 }), { kind: "rejected", reason: "via" });
    assert.deepEqual(await setIdentity(db, "t", "whatsapp", wa(), { username: "zack", decidedBy: "organizer", verifiedVia: "group_chat_claim", at: T0 }), { kind: "rejected", reason: "via" }, "a Telegram way under WhatsApp");
    assert.deepEqual(await setIdentity(db, "t", "web", web(), { username: "", decidedBy: "system", verifiedVia: "site_login", at: T0 }), { kind: "rejected", reason: "username" });
    assert.deepEqual(await ignoreSender(db, "t", "web", wa(), { decidedBy: "organizer", at: T0 }), { kind: "rejected", reason: "sender_key" });
    assert.deepEqual(await markLeft(db, "t", "telegram", "-1"), { kind: "rejected", reason: "sender_key" });
    assert.equal(calls.length, 0);
  });
  test("switch off: one switch read, no write", async () => {
    const { db, calls } = stubDb(switchOff);
    assert.deepEqual(await recordSighting(db, "trip_x", "whatsapp", wa(), { at: T0 }), { kind: "disabled" });
    assert.deepEqual(await setIdentity(db, "trip_x", "whatsapp", wa(), { username: "z", decidedBy: "self", verifiedVia: "group_membership", at: T0 }), { kind: "disabled" });
    assert.deepEqual(await ignoreSender(db, "trip_x", "whatsapp", wa(), { decidedBy: "organizer", at: T0 }), { kind: "disabled" });
    assert.deepEqual(await markLeft(db, "trip_x", "whatsapp", wa()), { kind: "disabled" });
    assert.deepEqual(await followSiteDecision(db, "trip_x", wa(), { username: null, ignored: true }, T0), { kind: "disabled" });
    assert.deepEqual(await reconcileRoster(db, "trip_x", "whatsapp", ["group_membership"], ["a"]), { kind: "disabled" });
    assert.equal(calls.length, 6);
    assert.ok(calls.every((sql) => sql.includes("feature_enabled")), "only ever the switch read");
  });
  test("an unreadable switch is off, and the shadow's one fixed line names no key", async () => {
    const lines: string[] = [];
    const db = { query: async () => { throw Object.assign(new Error("connection refused postgres://u:secret@h/db"), { code: "08006" }); } } as unknown as pg.Pool;
    identityShadow(db, { log: (l) => lines.push(l) }).sighting("trip_x", "whatsapp", wa(), { at: T0 });
    await shadowSettled();
    assert.ok(!lines.join("\n").includes("secret"));
  });
});

// ── database ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

describe("trip_identities writers (database)", { skip: SKIP }, () => {
  let pool: pg.Pool;
  before(async () => { pool = await freshDatabase(); });
  after(async () => { await pool?.end(); });

  const world = async (on: { telegramSeen?: boolean; off?: boolean } = {}) => {
    const tripId = await mkTrip(pool);
    const ownerId = await mkUser(pool, "Dana Owner");
    await mkMember(pool, tripId, ownerId, "owner");
    if (!on.off) await enable(tripId, "single_identity");
    if (on.telegramSeen) await enable(tripId, "single_identity_telegram_seen");
    return { tripId, ownerId };
  };
  const enable = async (tripId: string, name: string, enabled = true) => {
    const result = await setFeatureSwitch(pool, { switch: name, enabled, scope: "trip", trip: tripId, live: true, by: "test" });
    assert.ok(result.ok, JSON.stringify(result));
    resetShadowCaches(pool);
  };
  const row = async (tripId: string, channel: string, key: string) =>
    (await pool.query("SELECT * FROM control_plane.trip_identities WHERE trip_id = $1 AND channel = $2 AND sender_key = $3", [tripId, channel, key])).rows[0] as Record<string, unknown> | undefined;
  const count = async (tripId: string) => Number((await pool.query("SELECT count(*) FROM control_plane.trip_identities WHERE trip_id = $1", [tripId])).rows[0].count);
  const set = (tripId: string, key: string, input: Parameters<typeof setIdentity>[4]) => setIdentity(pool, tripId, "whatsapp", key, input);
  const org = (username: string | null, min: number) => ({ username, decidedBy: "organizer" as const, verifiedVia: "organizer_confirmed", at: after_(min) });
  const self = (username: string | null, min: number) => ({ username, decidedBy: "self" as const, verifiedVia: "group_membership", at: after_(min) });

  describe("recordSighting", () => {
    test("switch off writes no row; on creates an undecided row; the Telegram channel also needs its own switch", async () => {
      const off = await world({ off: true });
      const a = wa();
      assert.deepEqual(await recordSighting(pool, off.tripId, "whatsapp", a, { at: T0 }), { kind: "disabled" });
      assert.equal(await count(off.tripId), 0);
      const on = await world();
      assert.deepEqual(await recordSighting(pool, on.tripId, "whatsapp", a, { at: T0, displayName: "  Zack's phone " }), { kind: "written", created: false });
      const r = (await row(on.tripId, "whatsapp", a))!;
      assert.equal(r.state, "seen"); assert.equal(r.participant_username, null); assert.equal(r.display_name, "Zack's phone"); assert.equal(r.decided_by, null);
      const t = tg();
      assert.deepEqual(await recordSighting(pool, on.tripId, "telegram", t, { at: T0 }), { kind: "disabled" }, "single_identity alone does not record Telegram");
      await enable(on.tripId, "single_identity_telegram_seen");
      assert.equal((await recordSighting(pool, on.tripId, "telegram", t, { at: T0 })).kind, "written");
      const tgOff = await world({ telegramSeen: true }); await enable(tgOff.tripId, "single_identity", false);
      assert.deepEqual(await recordSighting(pool, tgOff.tripId, "telegram", t, { at: T0 }), { kind: "disabled" }, "the sub-switch without single_identity does nothing");
    });
    test("the throttle is per kind and per sender; a photo is not swallowed by a message; left comes back to seen", async () => {
      const { tripId } = await world();
      const a = wa();
      await recordSighting(pool, tripId, "whatsapp", a, { at: T0 });
      const gap = SIGHTING_THROTTLE_MS;
      assert.deepEqual(await recordSighting(pool, tripId, "whatsapp", a, { at: new Date(T0.getTime() + gap - 1000) }), { kind: "unchanged" }, "inside ten minutes");
      assert.equal((await recordSighting(pool, tripId, "whatsapp", a, { at: new Date(T0.getTime() + gap + 1000) })).kind, "written");
      const r1 = (await row(tripId, "whatsapp", a))!;
      assert.equal(r1.last_photo_at, null);
      assert.equal((await recordSighting(pool, tripId, "whatsapp", a, { at: new Date(T0.getTime() + gap + 2000), photo: true })).kind, "written", "a photo right after a message");
      assert.ok((await row(tripId, "whatsapp", a))!.last_photo_at);
      assert.deepEqual(await recordSighting(pool, tripId, "whatsapp", a, { at: new Date(T0.getTime() + gap + 3000), photo: true }), { kind: "unchanged" }, "a second photo inside the throttle");
      await markLeft(pool, tripId, "whatsapp", a);
      assert.equal((await row(tripId, "whatsapp", a))!.state, "left");
      assert.equal((await recordSighting(pool, tripId, "whatsapp", a, { at: new Date(T0.getTime() + gap + 4000) })).kind, "written", "left is brought back at once");
      assert.equal((await row(tripId, "whatsapp", a))!.state, "seen");
      const first = (await row(tripId, "whatsapp", a))!;
      await recordSighting(pool, tripId, "whatsapp", a, { at: new Date(T0.getTime() - 3_600_000) });
      const older = (await row(tripId, "whatsapp", a))!;
      assert.ok(older.last_seen_at >= older.first_seen_at, "seen_order holds for an older time");
      assert.deepEqual(older.last_seen_at, first.last_seen_at);
    });
    test("a decided or ignored row never takes a name; a username is never nulled; an undecided name is replaced only by a name", async () => {
      const { tripId } = await world();
      const a = wa();
      await recordSighting(pool, tripId, "whatsapp", a, { at: T0, displayName: "Phone" });
      await recordSighting(pool, tripId, "whatsapp", a, { at: after_(20), displayName: null });
      assert.equal((await row(tripId, "whatsapp", a))!.display_name, "Phone");
      await set(tripId, a, { ...org("zack", 25), displayName: "Zack" });
      await recordSighting(pool, tripId, "whatsapp", a, { at: after_(40), displayName: "Some Other Name" });
      const decided = (await row(tripId, "whatsapp", a))!;
      assert.equal(decided.display_name, "Zack"); assert.equal(decided.participant_username, "zack");
      const b = wa();
      await recordSighting(pool, tripId, "whatsapp", b, { at: T0, displayName: "Visitor" });
      await ignoreSender(pool, tripId, "whatsapp", b, { decidedBy: "organizer", at: after_(1) });
      await recordSighting(pool, tripId, "whatsapp", b, { at: after_(30), displayName: "Visitor Again" });
      const ignored = (await row(tripId, "whatsapp", b))!;
      assert.equal(ignored.state, "ignored"); assert.equal(ignored.display_name, null);
    });
  });

  describe("setIdentity: the conflict rule", () => {
    test("organizer beats self beats system, whatever the order they arrive in", async () => {
      const { tripId } = await world();
      const a = wa();
      assert.deepEqual(await set(tripId, a, { username: "zack", decidedBy: "system", verifiedVia: "dashboard_code", at: after_(1) }), { kind: "written", created: true });
      assert.deepEqual(await set(tripId, a, self("zack2", 2)), { kind: "written", created: false }, "self over system");
      assert.deepEqual(await set(tripId, a, { username: "x", decidedBy: "system", verifiedVia: "dashboard_code", at: after_(99) }), { kind: "superseded", reason: "rank" }, "a LATER system never beats self");
      assert.deepEqual(await set(tripId, a, org("zack3", 3)), { kind: "written", created: false }, "organizer over self");
      assert.deepEqual(await set(tripId, a, self("zack2", 400)), { kind: "superseded", reason: "rank" }, "self never overrides an organizer, however late");
      assert.equal((await row(tripId, "whatsapp", a))!.participant_username, "zack3");
    });
    test("between two organizers the later wins; the site ranks as an organizer; an equal replay changes nothing", async () => {
      const { tripId } = await world();
      const a = wa();
      await set(tripId, a, org("zack", 10));
      assert.deepEqual(await set(tripId, a, org("noa", 5)), { kind: "superseded", reason: "rank" }, "an earlier organizer decision loses");
      assert.deepEqual(await set(tripId, a, org("noa", 10)), { kind: "superseded", reason: "rank" }, "the same instant is not later");
      assert.deepEqual(await set(tripId, a, org("noa", 11)), { kind: "written", created: false });
      assert.deepEqual(await set(tripId, a, { username: "avi", decidedBy: "site", verifiedVia: "site_assignment", at: after_(12) }), { kind: "written", created: false }, "the site is an organizer");
      assert.deepEqual(await set(tripId, a, org("avi", 13)), { kind: "unchanged" }, "the same person, the same rank: a replay");
      const before = await row(tripId, "whatsapp", a);
      assert.deepEqual(await set(tripId, a, { username: "avi", decidedBy: "site", verifiedVia: "site_assignment", at: after_(12) }), { kind: "unchanged" });
      assert.deepEqual(await row(tripId, "whatsapp", a), before, "an idempotent replay leaves the row identical");
    });
    test("the same person claimed again by a higher rank takes over the provenance; a lower rank does not", async () => {
      const { tripId } = await world();
      const a = wa();
      await set(tripId, a, self("zack", 1));
      assert.deepEqual(await set(tripId, a, self("zack", 2)), { kind: "unchanged" });
      assert.deepEqual(await set(tripId, a, org("zack", 3)), { kind: "written", created: false });
      assert.equal((await row(tripId, "whatsapp", a))!.decided_by, "organizer");
      assert.deepEqual(await set(tripId, a, self("zack", 4)), { kind: "unchanged" });
      assert.equal((await row(tripId, "whatsapp", a))!.decided_by, "organizer");
    });
    test("unassign: keeps the decision (a later self-claim cannot undo a Release), nothing to unassign is unchanged, lower rank cannot unassign", async () => {
      const { tripId } = await world();
      const a = wa();
      assert.deepEqual(await set(tripId, a, org(null, 1)), { kind: "unchanged" }, "no row: nothing to unassign");
      await set(tripId, a, self("zack", 2));
      assert.deepEqual(await set(tripId, a, { username: null, decidedBy: "system", at: after_(3) }), { kind: "superseded", reason: "rank" });
      assert.deepEqual(await set(tripId, a, org(null, 4)), { kind: "written", created: false });
      const released = (await row(tripId, "whatsapp", a))!;
      assert.equal(released.participant_username, null); assert.equal(released.verified_via, null); assert.equal(released.decided_by, "organizer");
      assert.deepEqual(await set(tripId, a, self("zack", 5)), { kind: "superseded", reason: "rank" }, "a self-claim after a Release");
      assert.deepEqual(await set(tripId, a, org("zack", 6)), { kind: "written", created: false }, "a later organizer decision re-assigns");
    });
    test("an ignore an organizer set is lifted only by an organizer or the site; a lift with no name leaves the sender undecided", async () => {
      const { tripId } = await world();
      const a = wa();
      await recordSighting(pool, tripId, "whatsapp", a, { at: T0 });
      assert.equal((await ignoreSender(pool, tripId, "whatsapp", a, { decidedBy: "organizer", at: after_(1) })).kind, "written");
      assert.deepEqual(await set(tripId, a, self("zack", 2)), { kind: "superseded", reason: "ignored" }, "a self-claim cannot lift an organizer's ignore");
      assert.deepEqual(await set(tripId, a, { username: "zack", decidedBy: "system", verifiedVia: "dashboard_code", at: after_(3) }), { kind: "superseded", reason: "ignored" });
      assert.deepEqual(await set(tripId, a, org(null, 0)), { kind: "superseded", reason: "ignored" }, "an earlier organizer cannot lift a later ignore");
      assert.deepEqual(await set(tripId, a, org(null, 4)), { kind: "written", created: false });
      const lifted = (await row(tripId, "whatsapp", a))!;
      assert.equal(lifted.state, "seen"); assert.equal(lifted.decided_by, null); assert.equal(lifted.decided_at, null);
      assert.deepEqual(await set(tripId, a, self("zack", 5)), { kind: "written", created: false }, "now a self-claim may land");
      // an ignore a SELF-claim decided is not lifted by an inference (fails safe: it stays hidden), but by a later self-claim or an organizer
      const b = wa();
      await recordSighting(pool, tripId, "whatsapp", b, { at: T0 });
      await ignoreSender(pool, tripId, "whatsapp", b, { decidedBy: "self", at: after_(1) });
      assert.deepEqual(await set(tripId, b, { username: "noa", decidedBy: "system", verifiedVia: "dashboard_code", at: after_(2) }), { kind: "superseded", reason: "ignored" });
      assert.deepEqual(await set(tripId, b, self("noa", 3)), { kind: "written", created: false });
    });
    test("a lower rank cannot ignore a higher decision; an unknown sender cannot be ignored; an ignore keeps its origin unless an organizer takes over", async () => {
      const { tripId } = await world();
      const a = wa();
      await set(tripId, a, org("zack", 5));
      assert.deepEqual(await ignoreSender(pool, tripId, "whatsapp", a, { decidedBy: "self", at: after_(6) }), { kind: "superseded", reason: "rank" });
      assert.deepEqual(await ignoreSender(pool, tripId, "whatsapp", wa(), { decidedBy: "organizer", at: T0 }), { kind: "unchanged" });
      assert.equal((await ignoreSender(pool, tripId, "whatsapp", a, { decidedBy: "site", at: after_(7) })).kind, "written");
      const ignored = (await row(tripId, "whatsapp", a))!;
      assert.equal(ignored.participant_username, null); assert.equal(ignored.decided_by, "site");
      assert.deepEqual(await ignoreSender(pool, tripId, "whatsapp", a, { decidedBy: "site", at: after_(8) }), { kind: "unchanged" });
      assert.equal((await ignoreSender(pool, tripId, "whatsapp", a, { decidedBy: "organizer", at: after_(9) })).kind, "written", "an organizer takes over the origin");
      assert.equal((await row(tripId, "whatsapp", a))!.decided_by, "organizer");
    });
  });

  describe("the table's own rules become tags, never a raw pg error", () => {
    test("one live row per traveller per channel: `taken`, from every transition that sets a username; an ignored row does not hold the slot", async () => {
      const { tripId } = await world();
      const a = wa(), b = wa(), c = wa();
      assert.equal((await set(tripId, a, org("zack", 1))).kind, "written");
      assert.deepEqual(await set(tripId, b, org("zack", 2)), { kind: "taken" }, "insert");
      await recordSighting(pool, tripId, "whatsapp", c, { at: T0 });
      assert.deepEqual(await set(tripId, c, org("zack", 3)), { kind: "taken" }, "update of an existing row");
      await ignoreSender(pool, tripId, "whatsapp", c, { decidedBy: "organizer", at: after_(4) });
      assert.deepEqual(await set(tripId, c, org("zack", 5)), { kind: "taken" }, "leaving ignored");
      await ignoreSender(pool, tripId, "whatsapp", a, { decidedBy: "organizer", at: after_(6) });
      assert.equal((await set(tripId, b, org("zack", 7))).kind, "written", "an ignored row frees the slot");
      assert.equal((await set(tripId, a, org(null, 8))).kind, "written");
      assert.deepEqual(await set(tripId, a, org("zack", 9)), { kind: "taken" });
      assert.equal((await setIdentity(pool, tripId, "telegram", tg(), { username: "zack", decidedBy: "self", verifiedVia: "group_chat_claim", at: T0 })).kind, "written", "another channel is another slot");
    });
    test("every (channel, via) the code accepts the real table accepts, and the rest the code refuses", async () => {
      const { tripId } = await world();
      const keys = { telegram: tg, whatsapp: wa, web } as const;
      const all = ["interview_chat", "group_chat_claim", "dashboard_code", "group_membership", "organizer_confirmed", "site_login", "site_assignment"];
      for (const channel of ["telegram", "whatsapp", "web"] as const) {
        for (const via of all) {
          const outcome = await setIdentity(pool, tripId, channel, keys[channel](), { username: `u_${hex(4)}`, decidedBy: "system", verifiedVia: via, at: T0 });
          if (VERIFIED_VIA[channel].includes(via)) assert.equal(outcome.kind, "written", `${channel}/${via}`);
          else assert.deepEqual(outcome, { kind: "rejected", reason: "via" }, `${channel}/${via}`);
        }
      }
    });
    test("an over-long username or name is refused in code; nothing reaches the CHECK", async () => {
      const { tripId } = await world();
      assert.deepEqual(await set(tripId, wa(), { ...org("x".repeat(81), 1) }), { kind: "rejected", reason: "username" });
      const named = await set(tripId, wa(), { ...org("zack", 1), displayName: "n".repeat(81) });
      assert.equal(named.kind, "written", "an over-long name is dropped, not stored");
    });
  });

  describe("followSiteDecision: the site's page, followed (the shadow of syncSiteDecisions)", () => {
    test("ignored, suspended, restored: only existing rows; an organizer's ignore stands", async () => {
      const { tripId } = await world();
      const a = wa(), b = wa(), c = wa();
      assert.deepEqual(await followSiteDecision(pool, tripId, wa(), { username: "zack", ignored: false }, T0), { kind: "unchanged" }, "a site-only assignment makes no row (the site PR's)");
      assert.equal(await count(tripId), 0);
      await recordSighting(pool, tripId, "whatsapp", a, { at: T0 });
      assert.equal((await followSiteDecision(pool, tripId, a, { username: null, ignored: true }, after_(1))).kind, "written");
      assert.equal((await row(tripId, "whatsapp", a))!.decided_by, "site");
      assert.deepEqual(await followSiteDecision(pool, tripId, a, { username: null, ignored: true }, after_(2)), { kind: "unchanged" });
      assert.equal((await followSiteDecision(pool, tripId, a, { username: null, ignored: false }, after_(3))).kind, "written", "restored by the site");
      assert.equal((await row(tripId, "whatsapp", a))!.state, "seen");
      // an organizer hid it here: the site's restore does not undo it
      await recordSighting(pool, tripId, "whatsapp", b, { at: T0 });
      await ignoreSender(pool, tripId, "whatsapp", b, { decidedBy: "organizer", at: after_(1) });
      assert.deepEqual(await followSiteDecision(pool, tripId, b, { username: null, ignored: false }, after_(5)), { kind: "unchanged" });
      assert.equal((await row(tripId, "whatsapp", b))!.state, "ignored");
      // a group-made link the site moves to another traveller (or unassigns) is suspended; one the site agrees with is untouched
      await set(tripId, c, org("zack", 1));
      assert.deepEqual(await followSiteDecision(pool, tripId, c, { username: "zack", ignored: false }, after_(6)), { kind: "unchanged" });
      assert.equal((await followSiteDecision(pool, tripId, c, { username: "noa", ignored: false }, after_(7))).kind, "written");
      assert.equal((await row(tripId, "whatsapp", c))!.state, "ignored");
      assert.equal((await followSiteDecision(pool, tripId, c, { username: "noa", ignored: false }, after_(8))).kind, "written", "the site restores, naming its traveller");
      const back = (await row(tripId, "whatsapp", c))!;
      assert.equal(back.state, "seen"); assert.equal(back.participant_username, "noa"); assert.equal(back.verified_via, "site_assignment");
    });
    test("a link with an account (a dashboard code) is never suspended by the site's page", async () => {
      const { tripId, ownerId } = await world();
      const a = wa();
      await set(tripId, a, { username: "zack", decidedBy: "system", verifiedVia: "dashboard_code", at: T0, accountUserId: ownerId });
      assert.deepEqual(await followSiteDecision(pool, tripId, a, { username: null, ignored: false }, after_(1)), { kind: "unchanged" });
      assert.equal((await row(tripId, "whatsapp", a))!.state, "seen");
    });
  });

  describe("removal", () => {
    test("the real removeMember, then resolveIdentity: none, on every channel, whatever the switch says afterwards", async () => {
      const { tripId, ownerId } = await world();
      const member = await mkUser(pool, "Noa"); await mkMember(pool, tripId, member, "member");
      const other = await mkUser(pool, "Avi"); await mkMember(pool, tripId, other, "member");
      await pool.query("INSERT INTO control_plane.web_password_credentials (user_id, trip_id, runtime_username, password_hash) VALUES ($1, $2, 'noa', $3)", [member, tripId, "h".repeat(40)]);
      const keys = { telegram: tg(), whatsapp: wa(), web: web() };
      const otherKeys = { whatsapp: wa() };
      await setIdentity(pool, tripId, "telegram", keys.telegram, { username: "noa", decidedBy: "self", verifiedVia: "group_chat_claim", at: T0 });
      await setIdentity(pool, tripId, "whatsapp", keys.whatsapp, { username: "noa", decidedBy: "organizer", verifiedVia: "organizer_confirmed", at: T0 });
      await setIdentity(pool, tripId, "web", keys.web, { username: "noa", decidedBy: "system", verifiedVia: "site_login", at: T0 });
      await setIdentity(pool, tripId, "whatsapp", otherKeys.whatsapp, { username: "avi", decidedBy: "organizer", verifiedVia: "organizer_confirmed", at: T0 });
      const byAccount = wa();
      await setIdentity(pool, tripId, "whatsapp", byAccount, { username: null, decidedBy: "system", verifiedVia: "dashboard_code", at: T0 });
      await recordSighting(pool, tripId, "whatsapp", byAccount, { at: T0 });
      await pool.query("UPDATE control_plane.trip_identities SET account_user_id = $2 WHERE trip_id = $1 AND sender_key = $3", [tripId, member, byAccount]);
      for (const ch of ["telegram", "whatsapp", "web"] as const) {
        assert.equal((await resolveIdentity(pool, tripId, ch, keys[ch])).kind, "found", `${ch} resolves before`);
      }
      assert.deepEqual(await removeMember(pool, { tripId, actorUserId: ownerId, targetUserId: member }), { ok: true });
      for (const ch of ["telegram", "whatsapp", "web"] as const) assert.deepEqual(await resolveIdentity(pool, tripId, ch, keys[ch]), { kind: "none" }, `${ch} is none after`);
      assert.deepEqual(await resolveIdentity(pool, tripId, "whatsapp", byAccount), { kind: "none" }, "the row naming the account");
      assert.equal((await resolveIdentity(pool, tripId, "whatsapp", otherKeys.whatsapp)).kind, "found", "someone else's row is untouched");
      await enable(tripId, "single_identity", false);
      assert.equal(await count(tripId), 1, "the rows are gone, not hidden by the switch");
    });
    test("with the switch OFF the rows a member left from an earlier on-period are still cleared", async () => {
      const { tripId, ownerId } = await world();
      const member = await mkUser(pool, "Lee"); await mkMember(pool, tripId, member, "member");
      await pool.query("INSERT INTO control_plane.web_password_credentials (user_id, trip_id, runtime_username, password_hash) VALUES ($1, $2, 'lee', $3)", [member, tripId, "h".repeat(40)]);
      const key = wa();
      await setIdentity(pool, tripId, "whatsapp", key, { username: "lee", decidedBy: "self", verifiedVia: "group_membership", at: T0 });
      await enable(tripId, "single_identity", false);
      assert.deepEqual(await removeMember(pool, { tripId, actorUserId: ownerId, targetUserId: member }), { ok: true });
      assert.equal(await count(tripId), 0);
    });
    test("a failure clearing identity rows never fails the removal (a real error, in the removal's own savepoint)", async () => {
      const { tripId, ownerId } = await world();
      const member = await mkUser(pool, "Gil"); await mkMember(pool, tripId, member, "member");
      await pool.query("ALTER TABLE control_plane.trip_identities RENAME TO trip_identities_away");
      try {
        assert.deepEqual(await removeMember(pool, { tripId, actorUserId: ownerId, targetUserId: member }), { ok: true });
      } finally {
        await pool.query("ALTER TABLE control_plane.trip_identities_away RENAME TO trip_identities");
      }
      const status = (await pool.query("SELECT status FROM control_plane.trip_memberships WHERE trip_id = $1 AND user_id = $2", [tripId, member])).rows[0].status;
      assert.equal(status, "revoked");
    });
    test("clearForRemoval: nothing named, nothing deleted", async () => {
      const { tripId } = await world();
      await setIdentity(pool, tripId, "whatsapp", wa(), { username: "zack", decidedBy: "self", verifiedVia: "group_membership", at: T0 });
      assert.equal(await clearForRemoval(pool, tripId, {}), 0);
      assert.equal(await clearForRemoval(pool, tripId, { usernames: [] }), 0);
      assert.equal(await clearForRemoval(pool, tripId, { usernames: ["zack"] }), 1);
    });
  });

  describe("reconcileRoster", () => {
    test("deletes group-made rows of travellers off the roster; an empty roster deletes nothing; an account row stays", async () => {
      const { tripId, ownerId } = await world();
      const a = wa(), b = wa(), c = wa();
      await set(tripId, a, self("zack", 1)); await set(tripId, b, self("gone", 1));
      await set(tripId, c, { username: "kept", decidedBy: "system", verifiedVia: "dashboard_code", at: T0, accountUserId: ownerId });
      assert.deepEqual(await reconcileRoster(pool, tripId, "whatsapp", ["group_membership", "organizer_confirmed"], []), { kind: "unchanged" });
      assert.equal((await reconcileRoster(pool, tripId, "whatsapp", ["group_membership", "organizer_confirmed"], ["zack"])).kind, "written");
      assert.ok(await row(tripId, "whatsapp", a)); assert.equal(await row(tripId, "whatsapp", b), undefined); assert.ok(await row(tripId, "whatsapp", c));
    });
  });

  // ── the shadow of each old write site ──────────────────────────────────────────────────────────────────────────────────────

  describe("the shadow: each old write site also writes the new record, only with the switch on", () => {
    const traveller = (username: string, name: string, role: "organizer" | "member" = "member"): RosterPerson => ({ username, name, nameEn: name, role, family: null, telegramLinked: false, lastLoginAt: null });
    class Site implements SenderSite {
      roster_ = [traveller("noa", "Noa"), traveller("lee", "Lee")];
      senders_: SiteSender[] = [];
      async roster() { return this.roster_; }
      async senders() { return { kind: "ok" as const, senders: this.senders_ }; }
      async assign() { return { kind: "ok" as const, recredited: 0 }; }
      async unassign() { return { kind: "ok" as const, recredited: 0, cleared: true, returned: 0 }; }
    }
    class TgSite implements IdentitySite {
      roster_ = [traveller("noa", "Noa"), traveller("lee", "Lee")];
      async roster() { return this.roster_; }
      async telegramHolders() { return new Map<string, string>(); }
      async setTelegramId() { return { kind: "ok" as const }; }
      async clearTelegramId() { return { kind: "ok" as const, cleared: true }; }
      async creditPhotos() { return 0; }
    }

    test("WhatsApp presence: a sighting and a leave; switch off is no row and no query on trip_identities", async () => {
      const on = await world();
      const off = await world({ off: true });
      const queries: string[] = [];
      const spy = new Proxy(pool, { get: (target, prop, receiver) => (prop === "query" ? (sql: unknown, ...rest: unknown[]) => { queries.push(String(typeof sql === "string" ? sql : (sql as { text?: string })?.text)); return (target.query as (...a: unknown[]) => unknown)(sql, ...rest); } : Reflect.get(target, prop, receiver)) }) as pg.Pool;
      const presence = new WhatsAppPresence({ db: spy, now: () => T0.getTime() });
      const a = wa();
      await presence.note({ tripId: off.tripId, senderId: a, kind: "message", displayName: "Phone" });
      await presence.settled(); await shadowSettled();
      assert.equal(await count(off.tripId), 0, "switch off: no row");
      assert.ok(!queries.some((sql) => sql.includes("trip_identities")), "switch off: no query on the new table");
      const p2 = new WhatsAppPresence({ db: spy, now: () => T0.getTime() });
      await p2.note({ tripId: on.tripId, senderId: a, kind: "photo", displayName: "Phone" });
      await p2.settled(); await shadowSettled();
      const r = (await row(on.tripId, "whatsapp", a))!;
      assert.equal(r.display_name, "Phone"); assert.ok(r.last_photo_at);
      p2.noteLeft({ tripId: on.tripId, senderId: a });
      await p2.settled(); await shadowSettled();
      assert.equal((await row(on.tripId, "whatsapp", a))!.state, "left");
    });

    test("claimWhatsAppTraveller: a self-claim and an organizer's confirm, the replay, and the taken refusal", async () => {
      const { tripId } = await world();
      const site = new Site();
      const a = wa(), b = wa();
      const logs: string[] = [];
      const claimed = await claimWhatsAppTraveller({ db: pool, site, log: (l) => logs.push(l) }, { tripId, senderId: a, username: "noa", via: GROUP_MEMBERSHIP, selfClaim: true, now: T0 });
      assert.equal(claimed.ok, true);
      await shadowSettled();
      let r = (await row(tripId, "whatsapp", a))!;
      assert.deepEqual([r.participant_username, r.decided_by, r.verified_via, r.display_name], ["noa", "self", "group_membership", "Noa"]);
      assert.equal((await resolveIdentity(pool, tripId, "whatsapp", a)).kind, "found");
      const again = await claimWhatsAppTraveller({ db: pool, site }, { tripId, senderId: a, username: "noa", via: GROUP_MEMBERSHIP, selfClaim: true });
      assert.deepEqual([again.ok, (again as { already?: true }).already], [true, true]);
      await shadowSettled();
      assert.equal(await count(tripId), 1, "idempotent");
      const confirmed = await claimWhatsAppTraveller({ db: pool, site }, { tripId, senderId: b, username: "lee", via: ORGANIZER_CONFIRMED, selfClaim: false });
      assert.equal(confirmed.ok, true); await shadowSettled();
      r = (await row(tripId, "whatsapp", b))!;
      assert.deepEqual([r.participant_username, r.decided_by, r.verified_via], ["lee", "organizer", "organizer_confirmed"]);
      assert.deepEqual(logs.filter((l) => l.includes("shadow")), []);
    });

    test("claimWhatsAppTraveller with the switch off writes nothing new", async () => {
      const { tripId } = await world({ off: true });
      const claimed = await claimWhatsAppTraveller({ db: pool, site: new Site() }, { tripId, senderId: wa(), username: "noa", via: GROUP_MEMBERSHIP, selfClaim: true });
      assert.equal(claimed.ok, true); await shadowSettled();
      assert.equal(await count(tripId), 0);
    });

    test("release, hide and unhide, the site's ignore, and the roster clean-up (WhatsApp)", async () => {
      const { tripId } = await world();
      const site = new Site();
      const a = wa(), h = wa(), s = wa();
      await claimWhatsAppTraveller({ db: pool, site }, { tripId, senderId: a, username: "noa", via: ORGANIZER_CONFIRMED, selfClaim: false, now: T0 }); await shadowSettled();
      const link = (await pool.query("SELECT id FROM control_plane.trip_person_links WHERE trip_id = $1 AND platform = 'whatsapp'", [tripId])).rows[0].id as string;
      assert.deepEqual(await releaseIdentityLink({ db: pool, site }, { tripId, linkId: link, now: after_(5) }), { ok: true }); await shadowSettled();
      let r = (await row(tripId, "whatsapp", a))!;
      assert.deepEqual([r.participant_username, r.decided_by], [null, "organizer"]);
      // hide / unhide a presence row (the dashboard's "not a member")
      await pool.query("INSERT INTO control_plane.whatsapp_chat_presence (id, trip_id, sender_id, first_seen_at, last_seen_at, state) VALUES ($1, $2, $3, now(), now(), 'seen')", [`wip_${hex()}`, tripId, h]);
      await recordSighting(pool, tripId, "whatsapp", h, { at: T0 });
      const rowId = (await pool.query("SELECT id FROM control_plane.whatsapp_chat_presence WHERE trip_id = $1 AND sender_id = $2", [tripId, h])).rows[0].id as string;
      assert.equal(await setSenderIgnored(pool, { tripId, rowId, ignored: true }), "ok"); await shadowSettled();
      assert.equal((await row(tripId, "whatsapp", h))!.state, "ignored");
      assert.equal(await setSenderIgnored(pool, { tripId, rowId, ignored: false }), "ok"); await shadowSettled();
      r = (await row(tripId, "whatsapp", h))!;
      assert.deepEqual([r.state, r.decided_by], ["seen", null]);
      // the site's page, through the old sweep function
      await pool.query("INSERT INTO control_plane.whatsapp_chat_presence (id, trip_id, sender_id, first_seen_at, last_seen_at, state) VALUES ($1, $2, $3, now(), now(), 'seen')", [`wip_${hex()}`, tripId, s]);
      await recordSighting(pool, tripId, "whatsapp", s, { at: T0 });
      const siteRow = (ignored: boolean): SiteSender => ({ ref: s, name: null, firstSeen: null, lastSeen: null, lastPhotoAt: null, photoCount: 0, username: null, ignored });
      await syncSiteDecisions(pool, { kind: "ok", senders: [siteRow(true)] }, tripId); await shadowSettled();
      r = (await row(tripId, "whatsapp", s))!;
      assert.deepEqual([r.state, r.decided_by], ["ignored", "site"]);
      await syncSiteDecisions(pool, { kind: "ok", senders: [siteRow(false)] }, tripId); await shadowSettled();
      assert.equal((await row(tripId, "whatsapp", s))!.state, "seen");
    });

    test("claimTraveller (Telegram) needs single_identity only (not the sighting switch); release and the roster clean-up", async () => {
      const { tripId } = await world();
      const site = new TgSite();
      const user = tg();
      const done = await claimTraveller(pool, { site }, { tripId, username: "noa", displayName: "Noa", telegramUserId: user, now: T0 });
      assert.equal(done.ok, true); await shadowSettled();
      const r = (await row(tripId, "telegram", user))!;
      assert.deepEqual([r.participant_username, r.decided_by, r.verified_via], ["noa", "self", "group_chat_claim"]);
      assert.equal((await claimTraveller(pool, { site }, { tripId, username: "noa", displayName: "Noa", telegramUserId: user })).ok, true);
      await shadowSettled(); assert.equal(await count(tripId), 1);
      const link = (await pool.query("SELECT id FROM control_plane.trip_person_links WHERE trip_id = $1 AND platform = 'telegram'", [tripId])).rows[0].id as string;
      assert.deepEqual(await releaseSelfLink(pool, { site }, { tripId, linkId: link, now: after_(3) }), { ok: true }); await shadowSettled();
      assert.deepEqual([(await row(tripId, "telegram", user))!.participant_username, (await row(tripId, "telegram", user))!.decided_by], [null, "organizer"]);
      const u2 = tg();
      await claimTraveller(pool, { site }, { tripId, username: "lee", displayName: "Lee", telegramUserId: u2, now: after_(4) }); await shadowSettled();
      assert.equal(await reconcileSelfLinks(pool, tripId, [traveller("noa", "Noa")]), 1); await shadowSettled();
      assert.ok(await row(tripId, "telegram", u2), "the Telegram roster clean-up is deliberately not shadowed (it runs before every claim)");
    });

    test("the Telegram sighting is NOT wired to any caller in this PR; the writer is there and gated", async () => {
      const { tripId } = await world();
      const user = tg();
      assert.deepEqual(await recordSighting(pool, tripId, "telegram", user, { at: T0 }), { kind: "disabled" });
      identityShadow(pool).sighting(tripId, "telegram", user, { at: T0 }); await shadowSettled();
      assert.equal(await count(tripId), 0);
    });
  });

  // ── failure injection: real Postgres failures in the new path, the old path unchanged ─────────────────────────────────────────

  describe("a failure in the new path never changes the old path", () => {
    const traveller = (username: string, name: string): RosterPerson => ({ username, name, nameEn: name, role: "member", family: null, telegramLinked: false, lastLoginAt: null });
    const okSite: SenderSite = {
      async roster() { return [traveller("noa", "Noa")]; },
      async senders() { return { kind: "ok", senders: [] }; },
      async assign() { return { kind: "ok", recredited: 0 }; },
      async unassign() { return { kind: "ok", recredited: 0, cleared: true, returned: 0 }; },
    };
    const links = async (tripId: string) => (await pool.query("SELECT participant_username, verified_via FROM control_plane.trip_person_links WHERE trip_id = $1 ORDER BY id", [tripId])).rows;

    test("the table is gone: the claim's answer and rows equal the switch-off run, and the log has fixed words only", async () => {
      const a = await world({ off: true }), b = await world();
      const sender = wa();
      const baseline = await claimWhatsAppTraveller({ db: pool, site: okSite }, { tripId: a.tripId, senderId: sender, username: "noa", via: GROUP_MEMBERSHIP, selfClaim: true, now: T0 });
      const lines: string[] = [];
      await pool.query("ALTER TABLE control_plane.trip_identities RENAME TO trip_identities_away");
      let broken;
      try {
        broken = await claimWhatsAppTraveller({ db: pool, site: okSite, log: (l) => lines.push(l) }, { tripId: b.tripId, senderId: sender, username: "noa", via: GROUP_MEMBERSHIP, selfClaim: true, now: T0 });
        await shadowSettled();
      } finally {
        await pool.query("ALTER TABLE control_plane.trip_identities_away RENAME TO trip_identities");
      }
      const shape = (r: typeof baseline) => ({ ok: r.ok, ...(r.ok ? { travellerName: r.travellerName, previousName: r.previousName } : {}) });
      assert.deepEqual(shape(broken), shape(baseline));
      assert.deepEqual(await links(b.tripId), await links(a.tripId));
      const failed = lines.filter((l) => l.includes("identity.shadow_write_failed"));
      assert.equal(failed.length, 1, lines.join("\n"));
      assert.match(failed[0]!, /"op":"set"/); assert.match(failed[0]!, /"safe_error_code":"42P01"/);
      assert.ok(!lines.join("\n").includes(sender) && !lines.join("\n").includes("noa"), "no key, no username in a log line");
    });

    test("a unique violation in the new path (another sender already holds the traveller there) is `taken`, logged as a kind, and the old claim stands", async () => {
      const { tripId } = await world();
      await setIdentity(pool, tripId, "whatsapp", wa(), { username: "noa", decidedBy: "organizer", verifiedVia: "organizer_confirmed", at: T0 });
      const lines: string[] = [];
      const sender = wa();
      const claimed = await claimWhatsAppTraveller({ db: pool, site: okSite, log: (l) => lines.push(l) }, { tripId, senderId: sender, username: "noa", via: GROUP_MEMBERSHIP, selfClaim: true });
      await shadowSettled();
      assert.equal(claimed.ok, true);
      assert.equal((await links(tripId)).length, 1);
      assert.equal(await row(tripId, "whatsapp", sender), undefined);
      const refused = lines.filter((l) => l.includes("identity.shadow_write_refused"));
      assert.equal(refused.length, 1); assert.match(refused[0]!, /"outcome":"taken"/);
      assert.ok(!lines.join("\n").includes(sender) && !lines.join("\n").includes("noa"));
    });

    test("a presence write whose shadow fails keeps the old write, its throttle and its quiet", async () => {
      const { tripId } = await world();
      const lines: string[] = [];
      const presence = new WhatsAppPresence({ db: pool, now: () => T0.getTime(), log: (l) => lines.push(l) });
      const a = wa();
      await pool.query("ALTER TABLE control_plane.trip_identities RENAME TO trip_identities_away");
      try {
        assert.ok(presence.note({ tripId, senderId: a, kind: "message", displayName: "Phone" }));
        await presence.settled(); await shadowSettled();
      } finally { await pool.query("ALTER TABLE control_plane.trip_identities_away RENAME TO trip_identities"); }
      assert.equal((await pool.query("SELECT count(*) FROM control_plane.whatsapp_chat_presence WHERE trip_id = $1", [tripId])).rows[0].count, "1", "the old row is there");
      assert.ok(!lines.some((l) => l.includes("whatsapp.presence_failed")), "the old path logged no failure");
      assert.equal(presence.note({ tripId, senderId: a, kind: "message", displayName: "Phone" }), null, "the throttle key is remembered, as before");
      assert.ok(lines.some((l) => l.includes("identity.shadow_write_failed")));
    });
  });

  // ── the dual read ──────────────────────────────────────────────────────────────────────────────────────────────────────────

  describe("dual read: the old answer always", () => {
    test("switch off: the old answer, untouched, and not one query on trip_identities", async () => {
      const { tripId } = await world({ off: true });
      const sender = wa();
      const old = { username: "noa", displayName: "Noa", role: "participant" };
      const queries: string[] = [];
      const spy = { query: (sql: string, ...rest: unknown[]) => { queries.push(sql); return (pool.query as (...a: unknown[]) => unknown)(sql, ...rest); } } as unknown as pg.Pool;
      const wrapped = new IdentityShadow(spy).wrapResolver("whatsapp", async () => old);
      assert.equal(await wrapped(tripId, sender), old, "the very same object");
      await shadowSettled();
      assert.ok(!queries.some((sql) => sql.includes("trip_identities")));
      assert.ok(queries.length <= 1, "at most the one switch read");
      await wrapped(tripId, sender); await shadowSettled();
      assert.ok(queries.length <= 1, "and that read is cached");
    });
    test("switch on: a difference is logged by kind only (and once); a match logs nothing; the answer is still the old one", async () => {
      const { tripId } = await world();
      const known = wa(), stranger = wa();
      await setIdentity(pool, tripId, "whatsapp", known, { username: "noa", decidedBy: "organizer", verifiedVia: "organizer_confirmed", at: T0, displayName: "Noa" });
      const lines: string[] = [];
      const shadow = new IdentityShadow(pool, { log: (l) => lines.push(l) });
      const asked = [] as string[];
      const wrapped = shadow.wrapResolver("whatsapp", async (_trip, key) => { asked.push(key); return key === known ? { username: "noa", displayName: "Noa", role: "participant" } : { username: "lee", displayName: "Lee", role: "participant" }; });
      assert.deepEqual(await wrapped(tripId, known), { username: "noa", displayName: "Noa", role: "participant" });
      assert.deepEqual(await wrapped(tripId, stranger), { username: "lee", displayName: "Lee", role: "participant" });
      await wrapped(tripId, stranger);
      await shadowSettled();
      const diffs = lines.filter((l) => l.includes("identity.shadow_diff"));
      assert.equal(diffs.length, 1, lines.join("\n"));
      assert.match(diffs[0]!, /person_missing_in_new/);
      assert.ok(!lines.join("\n").includes(stranger) && !lines.join("\n").includes("lee") && !lines.join("\n").includes(tripId));
    });
    test("a sender id of another channel's shape is not compared; an old resolver that throws throws the same error", async () => {
      const { tripId } = await world();
      const lines: string[] = [];
      const shadow = new IdentityShadow(pool, { log: (l) => lines.push(l) });
      const asked: string[] = [];
      const telegram = shadow.wrapResolver("telegram", async (_t, key) => { asked.push(key); return null; });
      assert.equal(await telegram(tripId, wa()), null); await shadowSettled();
      assert.deepEqual(lines, []);
      const boom = new Error("old path failed");
      const failing = shadow.wrapResolver("whatsapp", async () => { throw boom; });
      await assert.rejects(() => failing(tripId, wa()), (error) => error === boom);
    });
    test("the new resolver failing (a real error) returns the old answer and logs a fixed line", async () => {
      const { tripId } = await world();
      const lines: string[] = [];
      const shadow = new IdentityShadow(pool, { log: (l) => lines.push(l) });
      const old = { username: "noa", displayName: "Noa", role: "participant" };
      await pool.query("ALTER TABLE control_plane.trip_identities RENAME TO trip_identities_away");
      try {
        assert.equal(await shadow.wrapResolver("whatsapp", async () => old)(tripId, wa()), old);
        await shadowSettled();
      } finally { await pool.query("ALTER TABLE control_plane.trip_identities_away RENAME TO trip_identities"); }
      assert.ok(lines.some((l) => l.includes("identity.shadow_write_failed") && l.includes('"op":"compare"')));
    });
    test("the real old resolvers are wrapped without changing their answers", async () => {
      const { tripId, ownerId } = await world();
      const sender = wa();
      const lines: string[] = [];
      const shadow = new IdentityShadow(pool, { log: (l) => lines.push(l) });
      const viaWrap = await shadow.wrapResolver("whatsapp", (t, s) => resolveWhatsAppPerson(pool, t, s))(tripId, sender);
      assert.deepEqual(viaWrap, await resolveWhatsAppPerson(pool, tripId, sender));
      const user = tg();
      assert.deepEqual(await shadow.wrapResolver("telegram", (t, s) => resolveTripPerson(pool, t, s))(tripId, user), await resolveTripPerson(pool, tripId, user));
      await shadowSettled();
      void ownerId;
    });
  });
});
