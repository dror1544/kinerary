/**
 * The backfill of `trip_identities` (single-message-identity project, PR 4): `identity/backfill.ts`, the resolver's "me" link, and the new
 * writers it needs (`setAccountLink`, `clearLink`, `mergePresence`).
 *
 * Needs a scratch database (`CONTROL_PLANE_TEST_DATABASE_URL`, a name that says it is for tests: use your own `cptest_<name>` in the shared
 * test Postgres, never the shared container itself). Every test builds its own trip, so they do not see each other's rows.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type pg from "pg";
import { resolveWhatsAppPerson } from "../src/chat-binding-codes.js";
import { resolveTripPerson } from "../src/chat-router.js";
import { setFeatureSwitch } from "../src/feature-switches.js";
import {
  STALE_GRACE_MS, STEPS, backfillTripIdentities, planBackfill, reportLine, reportLog, savepointPool,
  type BackfillReport, type SiteReader, type StepCounts,
} from "../src/identity/backfill.js";
import { diffIdentity, resolveIdentity } from "../src/identity/resolve.js";
import { resetShadowCaches } from "../src/identity/shadow.js";
import { clearLink, identityLockKey, ignoreSender, mergePresence, setAccountLink, setIdentity } from "../src/identity/write.js";
import type { SiteSender, SiteSenderRead } from "../src/relay/whatsapp/identity-claim.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { freshDatabase, mkMember, mkTrip, mkUser } from "./support/whatsapp-fixture.js";

const SKIP = !testDatabaseUrl();
const hex = (n = 16) => randomBytes(n).toString("hex");
const wa = () => `wa_${hex()}`;
let tgCounter = 8880001000;
const tg = () => String(++tgCounter);
const T0 = new Date("2026-12-10T10:00:00Z");
const min = (m: number) => new Date(T0.getTime() + m * 60_000);

// ── unit: the plan is pure, the facade turns transactions into savepoints ──────────────────────────────────────────────────

describe("planBackfill (pure)", () => {
  const base = { links: [], presence: [], existing: [], roster: new Map<string, string>(), senders: null, telegramIds: null, now: min(0) };
  const sender = (o: Partial<SiteSender> & { ref: string }): SiteSender => ({ name: null, firstSeen: null, lastSeen: null, lastPhotoAt: null, photoCount: 0, username: null, ignored: false, ...o });

  test("nothing in, nothing out", () => {
    const plan = planBackfill(base);
    assert.deepEqual(plan.ops, []);
    for (const step of STEPS) assert.deepEqual(plan.counts[step], { read: 0, created: 0, updated: 0, unchanged: 0, conflicts: 0, skipped: 0, cleared: 0, failed: 0 });
  });
  test("a link names the sender; the site naming someone else makes the sender contested and writes nothing named for it", () => {
    const k = wa();
    const link = { channel: "whatsapp" as const, key: k, username: "zack", displayName: "Zack", via: "group_membership", createdAt: min(1), accountUserId: null };
    const agree = planBackfill({ ...base, links: [link], roster: new Map([["zack", "Zack"]]), senders: [sender({ ref: k, username: "zack" })] });
    assert.deepEqual(agree.ops.filter((o) => o.kind === "named").map((o) => o.kind === "named" && o.username), ["zack"]);
    assert.equal(agree.counts.site.conflicts + agree.counts.whatsappLinks.conflicts, 0);
    const clash = planBackfill({ ...base, links: [link], roster: new Map([["zack", "Zack"], ["noa", "Noa"]]), senders: [sender({ ref: k, username: "noa" })] });
    assert.equal(clash.ops.filter((o) => o.kind === "named").length, 0, "nobody is chosen");
    assert.equal(clash.counts.site.conflicts, 1);
  });
  test("a username the site names that the roster does not list is never written, and is counted as skipped", () => {
    const k = wa();
    const plan = planBackfill({ ...base, roster: new Map([["noa", "Noa"]]), senders: [sender({ ref: k, username: "gone" })] });
    assert.equal(plan.ops.filter((o) => o.kind === "named").length, 0);
    assert.equal(plan.counts.site.skipped, 1);
    const noRoster = planBackfill({ ...base, roster: null, senders: [sender({ ref: k, username: "noa" })] });
    assert.equal(noRoster.ops.filter((o) => o.kind === "named").length, 0, "no roster, nothing the site says about WHO is trusted");
  });
});

describe("savepointPool", () => {
  test("BEGIN, COMMIT and ROLLBACK become savepoint statements; everything else passes through; release is a no-op", async () => {
    const seen: string[] = [];
    const client = { query: async (sql: string) => { seen.push(sql); return { rows: [], rowCount: 0 }; } };
    const pool = savepointPool(client as never);
    const inner = await pool.connect();
    await inner.query("BEGIN"); await inner.query("SELECT 1"); await inner.query("COMMIT");
    await inner.query("BEGIN"); await inner.query("ROLLBACK"); await inner.query("ROLLBACK");
    inner.release();
    assert.deepEqual(seen, ["SAVEPOINT idn_sp_1", "SELECT 1", "RELEASE SAVEPOINT idn_sp_1", "SAVEPOINT idn_sp_2", "ROLLBACK TO SAVEPOINT idn_sp_2", "RELEASE SAVEPOINT idn_sp_2"]);
  });
});

// ── database ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

describe("backfillTripIdentities (database)", { skip: SKIP }, () => {
  let pool: pg.Pool;
  before(async () => { pool = await freshDatabase(); });
  after(async () => { await pool?.end(); });

  const enable = async (tripId: string, name = "single_identity", enabled = true) => {
    const result = await setFeatureSwitch(pool, { switch: name, enabled, scope: "trip", trip: tripId, live: true, by: "test" });
    assert.ok(result.ok, JSON.stringify(result));
    resetShadowCaches(pool);
  };
  const world = async (o: { off?: boolean } = {}) => {
    const tripId = await mkTrip(pool);
    const ownerId = await mkUser(pool, "Dana Owner");
    await mkMember(pool, tripId, ownerId, "owner");
    if (!o.off) await enable(tripId);
    await enable(tripId, "whatsapp_identity_link"); // the site's own switch for the senders route (the backfill never asks a trip that has it off)
    return { tripId, ownerId };
  };
  const link = async (tripId: string, o: { channel: "telegram" | "whatsapp"; key: string; username: string | null; via: string; account?: string | null; name?: string | null; role?: string; at?: Date }) => {
    await pool.query(
      `INSERT INTO control_plane.trip_person_links (id, trip_id, telegram_user_id, participant_username, display_name, role, verified_via, platform, account_user_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [`tpl_${hex()}`, tripId, o.key, o.username, o.name ?? null, o.role ?? "participant", o.via, o.channel, o.account ?? null, o.at ?? min(1)],
    );
  };
  const presence = async (tripId: string, key: string, o: Partial<{ first: Date; last: Date; photo: Date | null; name: string | null; state: string; count: number; promptAt: Date | null; blocked: string | null; ignoredBy: string | null }> = {}) => {
    await pool.query(
      `INSERT INTO control_plane.whatsapp_chat_presence (id, trip_id, sender_id, first_seen_at, last_seen_at, last_photo_at, display_name, state, prompt_count, last_prompt_at, blocked_until, ignored_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::timestamptz, $12)`,
      [`wip_${hex()}`, tripId, key, o.first ?? min(0), o.last ?? o.first ?? min(0), o.photo ?? null, o.name ?? null, o.state ?? "seen", o.count ?? 0, o.promptAt ?? null, o.blocked ?? null, o.ignoredBy ?? null],
    );
  };
  const site = (o: { roster?: Array<[string, string]> | null; senders?: SiteSender[] | SiteSenderRead["kind"]; telegram?: Array<{ telegramId: string; username: string }> | null } = {}): SiteReader => ({
    roster: async () => (o.roster === null ? null : (o.roster ?? []).map(([username, name]) => ({ username, name }))),
    senders: async () => (typeof o.senders === "string" ? ({ kind: o.senders } as SiteSenderRead) : { kind: "ok", senders: o.senders ?? [] }),
    telegramIds: async () => (o.telegram === undefined ? [] : o.telegram),
  });
  const ssender = (o: Partial<SiteSender> & { ref: string }): SiteSender => ({ name: null, firstSeen: null, lastSeen: null, lastPhotoAt: null, photoCount: 0, username: null, ignored: false, ...o });
  const row = async (tripId: string, channel: string, key: string) =>
    (await pool.query("SELECT * FROM control_plane.trip_identities WHERE trip_id = $1 AND channel = $2 AND sender_key = $3", [tripId, channel, key])).rows[0] as Record<string, any> | undefined;
  const all = async (tripId: string) => (await pool.query("SELECT * FROM control_plane.trip_identities WHERE trip_id = $1 ORDER BY channel, sender_key", [tripId])).rows;
  const done = (report: BackfillReport) => { assert.equal(report.kind, "done", JSON.stringify(report)); return report as Extract<BackfillReport, { kind: "done" }>; };
  const run = async (tripId: string, o: { dryRun?: boolean; siteReader?: SiteReader | null; now?: Date } = {}) =>
    done(await backfillTripIdentities(pool, tripId, { dryRun: false, ...o }));
  const total = (report: Extract<BackfillReport, { kind: "done" }>, key: keyof StepCounts) => STEPS.reduce((sum, step) => sum + report.steps[step][key], 0);

  describe("step 1: Telegram links", () => {
    test("verified_via is copied, decided_by is derived, the role is not copied, and a re-run changes nothing", async () => {
      const { tripId } = await world();
      const organizer = tg(), member = tg();
      await link(tripId, { channel: "telegram", key: organizer, username: "dana", via: "interview_chat", role: "organizer", name: "Dana", at: min(1) });
      await link(tripId, { channel: "telegram", key: member, username: "zack", via: "group_chat_claim", name: "Zack", at: min(2) });
      const first = await run(tripId);
      assert.equal(first.steps.telegramLinks.read, 2);
      assert.equal(first.steps.telegramLinks.created, 2);
      const a = (await row(tripId, "telegram", organizer))!, b = (await row(tripId, "telegram", member))!;
      assert.equal(a.participant_username, "dana"); assert.equal(a.verified_via, "interview_chat"); assert.equal(a.decided_by, "organizer"); assert.equal(a.display_name, "Dana");
      assert.equal(b.verified_via, "group_chat_claim"); assert.equal(b.decided_by, "self");
      assert.deepEqual(b.decided_at, min(2), "the decision time is the link's, not the clock's");
      assert.ok(!("role" in a), "no role column to copy into");
      const snapshot = await all(tripId);
      const second = await run(tripId);
      assert.equal(total(second, "created") + total(second, "updated") + total(second, "cleared") + total(second, "failed"), 0, reportLine(second));
      assert.equal(second.steps.telegramLinks.unchanged, 2);
      assert.deepEqual(await all(tripId), snapshot, "the second run left the table exactly as the first did");
    });
  });

  describe("step 2: WhatsApp links", () => {
    test("each way a link was made maps to its decider; a dashboard code keeps its account; the role is derived from the account, never copied", async () => {
      const { tripId, ownerId } = await world();
      const g = wa(), o = wa(), d = wa();
      await link(tripId, { channel: "whatsapp", key: g, username: "gil", via: "group_membership", name: "Gil" });
      await link(tripId, { channel: "whatsapp", key: o, username: "noa", via: "organizer_confirmed", name: "Noa" });
      await link(tripId, { channel: "whatsapp", key: d, username: "dana", via: "dashboard_code", account: ownerId, name: "Dana" });
      const report = await run(tripId);
      assert.equal(report.steps.whatsappLinks.created, 3);
      assert.deepEqual([(await row(tripId, "whatsapp", g))!.decided_by, (await row(tripId, "whatsapp", o))!.decided_by, (await row(tripId, "whatsapp", d))!.decided_by], ["self", "organizer", "self"]);
      assert.equal((await row(tripId, "whatsapp", d))!.account_user_id, ownerId);
      const resolved = await resolveIdentity(pool, tripId, "whatsapp", d);
      assert.equal(resolved.kind === "found" && resolved.identity.role, "organizer", "derived from the owner membership");
      const group = await resolveIdentity(pool, tripId, "whatsapp", g);
      assert.equal(group.kind === "found" && group.identity.role, "participant");
    });
  });

  describe("the owner's own 'me' link (an account, no traveller)", () => {
    test("stored as a username-less dashboard_code row with the account and no decision; the new resolver answers it like the old one", async () => {
      const { tripId, ownerId } = await world();
      const k = wa();
      await link(tripId, { channel: "whatsapp", key: k, username: null, via: "dashboard_code", account: ownerId });
      const report = await run(tripId);
      assert.equal(report.steps.whatsappLinks.created, 1, reportLine(report));
      const r = (await row(tripId, "whatsapp", k))!;
      assert.equal(r.participant_username, null); assert.equal(r.verified_via, "dashboard_code"); assert.equal(r.account_user_id, ownerId); assert.equal(r.decided_by, null); assert.equal(r.state, "seen");
      const fresh = await run(tripId);
      assert.equal(total(fresh, "created") + total(fresh, "updated"), 0, "idempotent");
      const old = await resolveWhatsAppPerson(pool, tripId, k);
      assert.deepEqual(old, { username: "", displayName: null, role: "organizer" }, "what the old resolver says");
      const result = await resolveIdentity(pool, tripId, "whatsapp", k);
      assert.equal(result.kind, "found");
      if (result.kind === "found") {
        assert.equal(result.identity.username, null); assert.equal(result.identity.displayName, null); assert.equal(result.identity.role, "organizer"); assert.equal(result.identity.noPersonReason, null);
      }
      assert.deepEqual(diffIdentity("whatsapp", old, result), { channel: "whatsapp", outcome: "match", kinds: [], newReason: null });
    });
    test("a member's me link answers participant; a secondary organizer's, secondary_organizer; a removed account is nobody; and parity holds for each", async () => {
      const { tripId } = await world();
      const member = await mkUser(pool, "Gil"), second = await mkUser(pool, "Noa"), gone = await mkUser(pool, "Ofer");
      await mkMember(pool, tripId, member, "member"); await mkMember(pool, tripId, second, "organizer"); await mkMember(pool, tripId, gone, "member");
      const keys = { member: wa(), second: wa(), gone: wa() };
      await link(tripId, { channel: "whatsapp", key: keys.member, username: null, via: "dashboard_code", account: member });
      await link(tripId, { channel: "whatsapp", key: keys.second, username: null, via: "dashboard_code", account: second });
      await link(tripId, { channel: "whatsapp", key: keys.gone, username: null, via: "dashboard_code", account: gone });
      await run(tripId);
      await pool.query("UPDATE control_plane.trip_memberships SET status = 'revoked' WHERE trip_id = $1 AND user_id = $2", [tripId, gone]);
      for (const [who, key] of Object.entries(keys)) {
        const old = await resolveWhatsAppPerson(pool, tripId, key);
        const now = await resolveIdentity(pool, tripId, "whatsapp", key);
        if (who === "gone") {
          // The old resolver still answers a person (the membership clean-up deletes the link); the new one is already nobody: the safer side.
          assert.equal(now.kind === "found" && now.identity.noPersonReason, "removed");
        } else {
          assert.equal(diffIdentity("whatsapp", old, now).outcome, "match", who);
        }
      }
      const m = await resolveIdentity(pool, tripId, "whatsapp", keys.member);
      const s = await resolveIdentity(pool, tripId, "whatsapp", keys.second);
      assert.equal(m.kind === "found" && m.identity.role, "participant"); assert.equal(s.kind === "found" && s.identity.role, "secondary_organizer");
    });
    test("a username-less row WITHOUT an account, or without dashboard_code, is still undecided", async () => {
      const { tripId, ownerId } = await world();
      const a = wa(), b = wa();
      await pool.query(
        `INSERT INTO control_plane.trip_identities (id, trip_id, channel, sender_key, state, first_seen_at, last_seen_at) VALUES ($1, $2, 'whatsapp', $3, 'seen', now(), now())`,
        [`tid_${hex()}`, tripId, a],
      );
      await pool.query(
        `INSERT INTO control_plane.trip_identities (id, trip_id, channel, sender_key, state, first_seen_at, last_seen_at, account_user_id) VALUES ($1, $2, 'whatsapp', $3, 'seen', now(), now(), $4)`,
        [`tid_${hex()}`, tripId, b, ownerId],
      );
      for (const key of [a, b]) {
        const r = await resolveIdentity(pool, tripId, "whatsapp", key);
        assert.equal(r.kind === "found" && r.identity.noPersonReason, "undecided", "no verified_via = dashboard_code, no person");
        assert.equal(r.kind === "found" && r.identity.role, null);
      }
    });
    test("an ignored or left me-link row is nobody (the checks that come first still come first)", async () => {
      const { tripId, ownerId } = await world();
      const k = wa();
      await setAccountLink(pool, tripId, k, { accountUserId: ownerId, at: min(1) });
      await ignoreSender(pool, tripId, "whatsapp", k, { decidedBy: "organizer", at: min(2) });
      const r = await resolveIdentity(pool, tripId, "whatsapp", k);
      assert.equal(r.kind === "found" && r.identity.noPersonReason, "ignored");
    });
  });

  describe("step 3: presence", () => {
    test("state, ignored_by, times, the photo time and the prompt counters are carried; a blocked_until of infinity survives", async () => {
      const { tripId } = await world();
      const seen = wa(), left = wa(), byOrg = wa(), bySite = wa(), legacy = wa(), blocked = wa();
      await presence(tripId, seen, { first: min(0), last: min(30), photo: min(20), name: "Phone A", count: 2, promptAt: min(10) });
      await presence(tripId, left, { first: min(0), last: min(5), state: "left" });
      await presence(tripId, byOrg, { first: min(0), last: min(6), state: "ignored", ignoredBy: "organizer" });
      await presence(tripId, bySite, { first: min(0), last: min(7), state: "ignored", ignoredBy: "site" });
      await presence(tripId, legacy, { first: min(0), last: min(8), state: "ignored", ignoredBy: null });
      await presence(tripId, blocked, { first: min(0), last: min(9), blocked: "infinity", count: 1 });
      const first = await run(tripId);
      assert.equal(first.steps.presence.read, 6);
      const r = (await row(tripId, "whatsapp", seen))!;
      assert.equal(r.state, "seen"); assert.deepEqual(r.first_seen_at, min(0)); assert.deepEqual(r.last_seen_at, min(30)); assert.deepEqual(r.last_photo_at, min(20));
      assert.equal(r.display_name, "Phone A"); assert.equal(r.prompt_count, 2); assert.deepEqual(r.last_prompt_at, min(10)); assert.equal(r.participant_username, null);
      assert.equal((await row(tripId, "whatsapp", left))!.state, "left");
      const o = (await row(tripId, "whatsapp", byOrg))!, s = (await row(tripId, "whatsapp", bySite))!, l = (await row(tripId, "whatsapp", legacy))!;
      assert.deepEqual([o.state, o.decided_by, o.display_name], ["ignored", "organizer", null]);
      assert.deepEqual([s.state, s.decided_by], ["ignored", "site"]);
      assert.deepEqual([l.state, l.decided_by], ["ignored", "organizer"], "a NULL ignored_by is an organizer's, as the old restore rule reads it");
      const b = (await pool.query("SELECT blocked_until::text AS b, prompt_count FROM control_plane.trip_identities WHERE trip_id = $1 AND sender_key = $2", [tripId, blocked])).rows[0];
      assert.equal(b.b, "infinity"); assert.equal(b.prompt_count, 1);
      const again = await run(tripId);
      assert.equal(total(again, "created") + total(again, "updated") + total(again, "failed"), 0, reportLine(again));
    });
    test("prompt fields are COPIED from the presence row: a block the old path lifted, and a counter it lowered, are lifted and lowered in the new row too", async () => {
      const { tripId } = await world();
      const k = wa();
      await presence(tripId, k, { first: min(0), last: min(9), blocked: "infinity", count: 3, promptAt: min(8) });
      await run(tripId);
      const read = async () => (await pool.query("SELECT blocked_until::text AS b, prompt_count, last_prompt_at FROM control_plane.trip_identities WHERE trip_id = $1 AND sender_key = $2", [tripId, k])).rows[0];
      assert.deepEqual([(await read()).b, (await read()).prompt_count], ["infinity", 3]);
      await pool.query("UPDATE control_plane.whatsapp_chat_presence SET blocked_until = NULL, prompt_count = 1, last_prompt_at = NULL WHERE trip_id = $1 AND sender_id = $2", [tripId, k]);
      const second = await run(tripId);
      assert.equal(second.steps.presence.updated, 1, reportLine(second));
      assert.deepEqual([(await read()).b, (await read()).prompt_count, (await read()).last_prompt_at], [null, 1, null]);
      const third = await run(tripId);
      assert.equal(total(third, "created") + total(third, "updated"), 0, reportLine(third));
    });
    test("merged onto a row the shadow already made: older first, newer last, a username untouched, a name never overwritten", async () => {
      const { tripId } = await world();
      const k = wa();
      await setIdentity(pool, tripId, "whatsapp", k, { username: "zack", decidedBy: "organizer", verifiedVia: "organizer_confirmed", at: min(10), displayName: "Zack" });
      await link(tripId, { channel: "whatsapp", key: k, username: "zack", via: "organizer_confirmed", name: "Zack", at: min(10) });
      await presence(tripId, k, { first: min(-60), last: min(50), photo: min(40), name: "Pushname", count: 3 });
      const report = await run(tripId);
      const r = (await row(tripId, "whatsapp", k))!;
      assert.equal(r.participant_username, "zack"); assert.equal(r.display_name, "Zack"); assert.deepEqual(r.first_seen_at, min(-60)); assert.deepEqual(r.last_seen_at, min(50));
      assert.deepEqual(r.last_photo_at, min(40)); assert.equal(r.prompt_count, 3);
      assert.equal(report.steps.presence.updated, 1);
      // an older presence row does not move the times back
      await pool.query("UPDATE control_plane.whatsapp_chat_presence SET last_seen_at = $2, first_seen_at = $2 WHERE trip_id = $1", [tripId, min(5)]);
      const after = await run(tripId);
      assert.equal(total(after, "updated"), 0);
      assert.deepEqual((await row(tripId, "whatsapp", k))!.last_seen_at, min(50));
    });
    test("an undecided sender's name is kept; a decided sender's presence name is dropped", async () => {
      const { tripId } = await world();
      const undecided = wa(), decided = wa();
      await presence(tripId, undecided, { name: "Visitor" });
      await presence(tripId, decided, { name: "Stale pushname" });
      await link(tripId, { channel: "whatsapp", key: decided, username: "gil", via: "group_membership", name: "Gil" });
      await run(tripId);
      assert.equal((await row(tripId, "whatsapp", undecided))!.display_name, "Visitor");
      assert.equal((await row(tripId, "whatsapp", decided))!.display_name, "Gil");
    });
  });

  describe("step 4: the site, through the existing GET routes", () => {
    test("a site assignment with no control-plane row is created as site_assignment/site; the roster's name is the trip name; no phone anywhere", async () => {
      const { tripId } = await world();
      const k = wa();
      const report = await run(tripId, { siteReader: site({ roster: [["noa", "Noa Levi"]], senders: [ssender({ ref: k, username: "noa", firstSeen: min(-5).toISOString(), lastSeen: min(9).toISOString(), lastPhotoAt: min(8).toISOString(), name: "+972 50 123 4567" })] }) });
      assert.equal(report.steps.site.created, 1, reportLine(report));
      const r = (await row(tripId, "whatsapp", k))!;
      assert.equal(r.participant_username, "noa"); assert.equal(r.verified_via, "site_assignment"); assert.equal(r.decided_by, "site"); assert.equal(r.display_name, "Noa Levi");
      assert.deepEqual(r.first_seen_at, min(-5)); assert.deepEqual(r.last_seen_at, min(9)); assert.deepEqual(r.last_photo_at, min(8));
      assert.ok(!JSON.stringify(r).includes("+972"), "the site's name field (which can hold a pushname or a number) is never copied");
      assert.equal(report.site.senders, "ok");
      const again = await run(tripId, { siteReader: site({ roster: [["noa", "Noa Levi"]], senders: [ssender({ ref: k, username: "noa", firstSeen: min(-5).toISOString(), lastSeen: min(9).toISOString(), lastPhotoAt: min(8).toISOString() })] }) });
      assert.equal(total(again, "created") + total(again, "updated"), 0, reportLine(again));
    });
    test("a site agreeing with an existing link does not upgrade its provenance", async () => {
      const { tripId } = await world();
      const k = wa();
      await link(tripId, { channel: "whatsapp", key: k, username: "gil", via: "group_membership", name: "Gil" });
      await run(tripId, { siteReader: site({ roster: [["gil", "Gil"]], senders: [ssender({ ref: k, username: "gil" })] }) });
      const r = (await row(tripId, "whatsapp", k))!;
      assert.equal(r.decided_by, "self"); assert.equal(r.verified_via, "group_membership");
    });
    test("a site ignore makes an ignored row with decided_by site, and it beats a group link for that sender", async () => {
      const { tripId } = await world();
      const k = wa();
      await link(tripId, { channel: "whatsapp", key: k, username: "gil", via: "group_membership", name: "Gil" });
      const report = await run(tripId, { siteReader: site({ roster: [["gil", "Gil"]], senders: [ssender({ ref: k, username: "gil", ignored: true, lastSeen: min(3).toISOString() })] }) });
      const r = (await row(tripId, "whatsapp", k))!;
      assert.deepEqual([r.state, r.decided_by, r.participant_username], ["ignored", "site", null]);
      assert.ok(report.steps.whatsappLinks.skipped >= 1, "the suspended link is counted, not silently dropped");
      const result = await resolveIdentity(pool, tripId, "whatsapp", k);
      assert.equal(result.kind === "found" && result.identity.username, null, "an ignored sender is nobody");
    });
    test("a removed member is not resurrected: the site's stale assignment of a name off the roster is skipped, and so is a revoked invite's name", async () => {
      const { tripId } = await world();
      const stale = wa(), revoked = wa(), fine = wa();
      const user = await mkUser(pool, "Gone Gil"); await mkMember(pool, tripId, user, "member");
      await pool.query(
        `INSERT INTO control_plane.site_invites (id, trip_id, created_by, intended_display_name, runtime_username, token_digest, state, expires_at, redeemed_by, redeemed_at)
         VALUES ($1, $2, $3, 'x', 'gil', $4, 'revoked', now() + interval '1 day', $3, now())`, [`invite_${hex(10)}`, tripId, user, `sha256:${hex(32)}`]);
      const report = await run(tripId, { siteReader: site({
        roster: [["noa", "Noa"], ["gil", "Gil"]],
        senders: [ssender({ ref: stale, username: "removed_user" }), ssender({ ref: revoked, username: "gil" }), ssender({ ref: fine, username: "noa" })],
      }) });
      assert.equal(await row(tripId, "whatsapp", stale), undefined, "not on the roster");
      assert.equal((await row(tripId, "whatsapp", revoked))?.participant_username ?? null, null, "the writer's removal guard stands even where the roster still lists the name");
      assert.equal((await row(tripId, "whatsapp", fine))!.participant_username, "noa");
      assert.ok(report.steps.site.skipped >= 2, reportLine(report));
    });
    test("a member removed with the real removeMember, who had only a trip password (no invite), is not re-created by the site step", async () => {
      const { tripId, ownerId } = await world();
      const user = await mkUser(pool, "Pass Word"); await mkMember(pool, tripId, user, "member");
      await pool.query("INSERT INTO control_plane.web_password_credentials (user_id, trip_id, runtime_username, password_hash) VALUES ($1, $2, 'pwd', $3)", [user, tripId, "h".repeat(40)]);
      const { removeMember } = await import("../src/member-removal.js");
      const removed = await removeMember(pool, { tripId, actorUserId: ownerId, targetUserId: user });
      assert.equal(removed.ok, true, JSON.stringify(removed));
      const k = wa(), t = tg();
      const report = await run(tripId, { siteReader: site({ roster: [["pwd", "Pass"]], senders: [ssender({ ref: k, username: "pwd" })], telegram: [{ telegramId: t, username: "pwd" }] }) });
      assert.equal((await row(tripId, "whatsapp", k))?.participant_username ?? null, null, "no named row on WhatsApp for a removed member");
      assert.equal((await row(tripId, "telegram", t))?.participant_username ?? null, null, "no named row on Telegram for a removed member");
      assert.ok(report.steps.site.skipped >= 2, reportLine(report));
    });
    test("the removal is remembered with the switch OFF too, so it still holds when the switch is turned on; a person added back (a credential names the username again) is not removed", async () => {
      const { tripId, ownerId } = await world({ off: true });
      const user = await mkUser(pool, "Pass Word"); await mkMember(pool, tripId, user, "member");
      await pool.query("INSERT INTO control_plane.web_password_credentials (user_id, trip_id, runtime_username, password_hash) VALUES ($1, $2, 'pwd', $3)", [user, tripId, "h".repeat(40)]);
      const { removeMember } = await import("../src/member-removal.js");
      assert.equal((await removeMember(pool, { tripId, actorUserId: ownerId, targetUserId: user })).ok, true);
      assert.deepEqual((await pool.query("SELECT runtime_username FROM control_plane.trip_removed_usernames WHERE trip_id = $1", [tripId])).rows, [{ runtime_username: "pwd" }]);
      await enable(tripId, "single_identity", true);
      const k = wa();
      await run(tripId, { siteReader: site({ roster: [["pwd", "Pass"]], senders: [ssender({ ref: k, username: "pwd" })] }) });
      assert.equal((await row(tripId, "whatsapp", k))?.participant_username ?? null, null, "switched on afterwards: still not re-created");
      // Added back by SOMEBODY ELSE: a credential names the username again. The site's old number-to-name mapping (no time, or older than the removal)
      // is still not theirs (R2-2: it was a test of the opposite before PR 6a); a decision the site made AFTER the removal is.
      const again = await mkUser(pool, "Pass Again"); await mkMember(pool, tripId, again, "member");
      await pool.query("INSERT INTO control_plane.web_password_credentials (user_id, trip_id, runtime_username, password_hash) VALUES ($1, $2, 'pwd', $3)", [again, tripId, "h".repeat(40)]);
      await run(tripId, { siteReader: site({ roster: [["pwd", "Pass"]], senders: [ssender({ ref: k, username: "pwd" })] }) });
      assert.equal((await row(tripId, "whatsapp", k))?.participant_username ?? null, null, "the old mapping, with no time, is not the new holder's number");
      await run(tripId, { siteReader: site({ roster: [["pwd", "Pass"]], senders: [ssender({ ref: k, username: "pwd", assignedAt: new Date(Date.now() + 3600e3).toISOString() })] }) });
      assert.equal((await row(tripId, "whatsapp", k))!.participant_username, "pwd", "an assignment made after the removal stands");
    });
    test("F3: an UNUSED invite for a removed username is an offer, not a person: it does not bring the removed person's sender back; a REDEEMED invite alone does not either (R2-2), only a later site decision does", async () => {
      const { tripId, ownerId } = await world();
      const user = await mkUser(pool, "Pass Word"); await mkMember(pool, tripId, user, "member");
      await pool.query("INSERT INTO control_plane.web_password_credentials (user_id, trip_id, runtime_username, password_hash) VALUES ($1, $2, 'pwd', $3)", [user, tripId, "h".repeat(40)]);
      const { removeMember } = await import("../src/member-removal.js");
      assert.equal((await removeMember(pool, { tripId, actorUserId: ownerId, targetUserId: user })).ok, true);
      const inviteId = `invite_${hex(10)}`;
      await pool.query(
        `INSERT INTO control_plane.site_invites (id, trip_id, created_by, intended_display_name, runtime_username, token_digest, state, expires_at)
         VALUES ($1, $2, $3, 'Pass', 'pwd', $4, 'unused', now() + interval '1 day')`, [inviteId, tripId, ownerId, `sha256:${hex(32)}`]);
      const k = wa();
      const read = site({ roster: [["pwd", "Pass"]], senders: [ssender({ ref: k, username: "pwd" })] });
      await run(tripId, { siteReader: read });
      assert.equal((await row(tripId, "whatsapp", k))?.participant_username ?? null, null, "an unused invite does not clear the removal");
      const direct = await setIdentity(pool, tripId, "whatsapp", k, { username: "pwd", decidedBy: "organizer", verifiedVia: "organizer_confirmed", at: new Date() });
      assert.deepEqual([direct.kind, (direct as { reason?: string }).reason], ["superseded", "removed"], "the writer's own guard says the same");
      // Somebody redeems the invite: a person has taken the name, so it is no longer a removed one.
      const taker = await mkUser(pool, "Taker"); await mkMember(pool, tripId, taker, "member");
      await pool.query("UPDATE control_plane.site_invites SET state = 'redeemed', redeemed_by = $2, redeemed_at = now() WHERE id = $1", [inviteId, taker]);
      await run(tripId, { siteReader: read });
      assert.equal((await row(tripId, "whatsapp", k))?.participant_username ?? null, null, "a redeemed invite alone does not give the old number to the new holder (R2-2)");
      await run(tripId, { siteReader: site({ roster: [["pwd", "Pass"]], senders: [ssender({ ref: k, username: "pwd", assignedAt: new Date(Date.now() + 3600e3).toISOString() })] }) });
      assert.equal((await row(tripId, "whatsapp", k))!.participant_username, "pwd", "an assignment the site made after the removal stands");
    });
    test("NIT: the record of the removed names is its own savepoint: when it fails, the clearing of the member's identity rows still stands, the removal still succeeds, and one fixed line says the record is missing", async () => {
      const { tripId, ownerId } = await world();
      const user = await mkUser(pool, "Pass Word"); await mkMember(pool, tripId, user, "member");
      await pool.query("INSERT INTO control_plane.web_password_credentials (user_id, trip_id, runtime_username, password_hash) VALUES ($1, $2, 'pwd', $3)", [user, tripId, "h".repeat(40)]);
      const k = wa();
      assert.equal((await setIdentity(pool, tripId, "whatsapp", k, { username: "pwd", decidedBy: "organizer", verifiedVia: "organizer_confirmed", at: new Date() })).kind, "written");
      await pool.query(`CREATE OR REPLACE FUNCTION control_plane.idn_test_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by test' USING ERRCODE = '23514'; END $$`);
      await pool.query("CREATE TRIGGER idn_test_refuse BEFORE INSERT ON control_plane.trip_removed_usernames FOR EACH ROW EXECUTE FUNCTION control_plane.idn_test_refuse()");
      const written: string[] = [];
      const realWrite = process.stderr.write.bind(process.stderr);
      (process.stderr as any).write = (chunk: unknown, ...rest: unknown[]) => { written.push(String(chunk)); return (realWrite as any)(chunk, ...rest); };
      try {
        const { removeMember } = await import("../src/member-removal.js");
        const removed = await removeMember(pool, { tripId, actorUserId: ownerId, targetUserId: user });
        assert.equal(removed.ok, true, JSON.stringify(removed));
      } finally {
        (process.stderr as any).write = realWrite;
        await pool.query("DROP TRIGGER IF EXISTS idn_test_refuse ON control_plane.trip_removed_usernames");
      }
      const left = (await row(tripId, "whatsapp", k))!;
      assert.deepEqual([left.participant_username, left.decided_by, left.state], [null, "organizer", "ignored"], "the member's identity row is now the removal's nameless row (R2-2)");
      assert.equal((await pool.query("SELECT 1 FROM control_plane.trip_removed_usernames WHERE trip_id = $1", [tripId])).rowCount, 0);
      assert.equal((await pool.query("SELECT 1 FROM control_plane.trip_memberships WHERE trip_id = $1 AND user_id = $2 AND status = 'revoked'", [tripId, user])).rowCount, 1, "access ended");
      const text = written.join("");
      assert.ok(text.includes("identity.removal_record_failed") && text.includes("23514"), text);
      assert.ok(!text.includes("pwd") && !text.includes(tripId), "the line carries no name and no trip");
    });
    test("F4 (the noa fixture): an organizer's Release is never beaten by the site's timeless assignment; it is counted as a conflict, and the sender stays released", async () => {
      const { tripId } = await world();
      const k = wa();
      assert.equal((await setIdentity(pool, tripId, "whatsapp", k, { username: "noa", decidedBy: "organizer", verifiedVia: "organizer_confirmed", at: new Date(Date.now() - 2 * 3600e3) })).kind, "written");
      assert.equal((await setIdentity(pool, tripId, "whatsapp", k, { username: null, decidedBy: "organizer", at: new Date(Date.now() - 3600e3) })).kind, "written");
      const read = site({ roster: [["noa", "Noa"]], senders: [ssender({ ref: k, username: "noa" })] });
      const first = await run(tripId, { siteReader: read });
      const r = (await row(tripId, "whatsapp", k))!;
      assert.deepEqual([r.participant_username, r.decided_by], [null, "organizer"], "the Release stands");
      assert.ok(first.steps.site.conflicts >= 1, reportLine(first));
      const again = await run(tripId, { siteReader: read });
      assert.equal((await row(tripId, "whatsapp", k))!.participant_username, null, "and again");
      assert.ok(again.steps.site.conflicts >= 1);
    });
    test("a roster that cannot be read: nothing the site says about WHO is trusted, times and ignores still are; the report says so", async () => {
      const { tripId } = await world();
      const k = wa(), ig = wa();
      const report = await run(tripId, { siteReader: site({ roster: null, senders: [ssender({ ref: k, username: "noa", lastSeen: min(4).toISOString() }), ssender({ ref: ig, ignored: true })] }) });
      assert.equal(report.site.roster, "unreachable");
      assert.equal((await row(tripId, "whatsapp", k))!.participant_username, null);
      assert.ok((await row(tripId, "whatsapp", k)), "the sender is still seen");
      assert.equal((await row(tripId, "whatsapp", ig))!.state, "ignored");
    });
    test("every site read that is not ok is a no-op, never 'empty': a 409 feature_off, an unavailable route, an unreachable site, no reader at all", async () => {
      const { tripId } = await world();
      const k = wa();
      await link(tripId, { channel: "whatsapp", key: k, username: "gil", via: "group_membership" });
      for (const kind of ["feature_off", "unavailable", "unreachable"] as const) {
        const report = await run(tripId, { siteReader: site({ roster: [["gil", "Gil"]], senders: kind }) });
        assert.equal(report.site.senders, kind);
        assert.equal((await row(tripId, "whatsapp", k))!.participant_username, "gil", "the link stands");
      }
      const none = await run(tripId, { siteReader: null });
      assert.deepEqual(none.site, { roster: "no_reader", senders: "no_reader", telegram: "no_reader" });
      const throwing: SiteReader = { roster: async () => { throw new Error("boom"); }, senders: async () => { throw new Error("boom"); }, telegramIds: async () => { throw new Error("boom"); } };
      const crashed = await run(tripId, { siteReader: throwing });
      assert.deepEqual(crashed.site, { roster: "unreachable", senders: "unreachable", telegram: "unreachable" });
    });
    test("the site is not asked for what its switch has off: no senders call without whatsapp_identity_link, and photo switches off is feature_off, not 'ok'", async () => {
      const { tripId } = await world();
      await enable(tripId, "whatsapp_identity_link", false);
      let calls = 0;
      const counting: SiteReader = { roster: async () => [], senders: async () => { calls += 1; return { kind: "ok", senders: [] }; }, telegramIds: async () => "feature_off" };
      const report = await run(tripId, { siteReader: counting });
      assert.equal(calls, 0, "no call to a route the site answers 409 to");
      assert.deepEqual(report.site, { roster: "ok", senders: "feature_off", telegram: "feature_off" });
      assert.ok(reportLine(report).includes("feature_off"), reportLine(report));
    });
    test("a site Telegram id with no control-plane row is created; one the control plane already holds is left; an id of a name off the roster is skipped", async () => {
      const { tripId } = await world();
      const a = tg(), held = tg(), stale = tg();
      await link(tripId, { channel: "telegram", key: held, username: "zack", via: "group_chat_claim" });
      const report = await run(tripId, { siteReader: site({
        roster: [["noa", "Noa"], ["zack", "Zack"]],
        telegram: [{ telegramId: a, username: "noa" }, { telegramId: held, username: "zack" }, { telegramId: stale, username: "ghost" }],
      }) });
      const r = (await row(tripId, "telegram", a))!;
      assert.deepEqual([r.participant_username, r.verified_via, r.decided_by], ["noa", "site_assignment", "site"]);
      assert.equal((await row(tripId, "telegram", held))!.verified_via, "group_chat_claim");
      assert.equal(await row(tripId, "telegram", stale), undefined);
      assert.ok(report.steps.site.skipped >= 1);
    });
  });

  describe("step 5: conflicts are never merged and never chosen", () => {
    test("the site names a different traveller for a sender than the control plane's link: the sender is written undecided, and the report counts it", async () => {
      const { tripId } = await world();
      const k = wa();
      await link(tripId, { channel: "whatsapp", key: k, username: "gil", via: "organizer_confirmed" });
      const report = await run(tripId, { siteReader: site({ roster: [["gil", "Gil"], ["noa", "Noa"]], senders: [ssender({ ref: k, username: "noa", lastSeen: min(3).toISOString() })] }) });
      const r = (await row(tripId, "whatsapp", k))!;
      assert.deepEqual([r.participant_username, r.state, r.decided_by], [null, "seen", null]);
      assert.equal(report.conflicts, 1);
      assert.equal(total(report, "conflicts"), 1);
      assert.match(reportLine(report), /conflicts=1/);
      assert.ok(!reportLine(report).includes("gil") && !reportLine(report).includes("noa") && !reportLine(report).includes(k), "counts and fixed words only");
      assert.ok(!reportLog(report).includes("gil") && !reportLog(report).includes(k) && !reportLog(report).includes(tripId));
      const again = await run(tripId, { siteReader: site({ roster: [["gil", "Gil"], ["noa", "Noa"]], senders: [ssender({ ref: k, username: "noa", lastSeen: min(3).toISOString() })] }) });
      assert.equal(again.conflicts, 1, "still a conflict, still not chosen");
      assert.equal((await row(tripId, "whatsapp", k))!.participant_username, null);
    });
    test("one traveller on two senders (the control plane's link on one, the site's assignment on the other): both contested, neither written named", async () => {
      const { tripId } = await world();
      const a = wa(), b = wa();
      await link(tripId, { channel: "whatsapp", key: a, username: "gil", via: "group_membership" });
      const report = await run(tripId, { siteReader: site({ roster: [["gil", "Gil"]], senders: [ssender({ ref: b, username: "gil", lastSeen: min(2).toISOString() })] }) });
      assert.equal(report.conflicts, 2);
      assert.equal((await row(tripId, "whatsapp", a))!.participant_username, null);
      assert.equal((await row(tripId, "whatsapp", b))!.participant_username, null);
      assert.equal((await row(tripId, "whatsapp", a))!.state, "seen");
    });
    test("a traveller a live row already holds keeps it: the other sender that claims them is the contested one", async () => {
      const { tripId } = await world();
      const holder = wa(), claimant = wa();
      await setIdentity(pool, tripId, "whatsapp", holder, { username: "gil", decidedBy: "site", verifiedVia: "site_assignment", at: min(1), displayName: "Gil" });
      await link(tripId, { channel: "whatsapp", key: claimant, username: "gil", via: "group_membership" });
      const report = await run(tripId);
      assert.equal((await row(tripId, "whatsapp", holder))!.participant_username, "gil", "the existing holder keeps its row");
      assert.equal((await row(tripId, "whatsapp", claimant))!.participant_username, null);
      assert.equal(report.conflicts, 1);
    });
    test("two Telegram ids claiming one traveller (control plane and site): contested, each undecided", async () => {
      const { tripId } = await world();
      const a = tg(), b = tg();
      await link(tripId, { channel: "telegram", key: a, username: "zack", via: "group_chat_claim" });
      const report = await run(tripId, { siteReader: site({ roster: [["zack", "Zack"]], telegram: [{ telegramId: b, username: "zack" }] }) });
      assert.equal(report.conflicts, 2);
      assert.equal((await row(tripId, "telegram", a))!.participant_username, null);
      assert.ok(await row(tripId, "telegram", b), "the contested sender is still seen");
    });
  });

  describe("safety", () => {
    test("a dry run writes nothing, and reports exactly what the real run then does", async () => {
      const { tripId, ownerId } = await world();
      const k1 = wa(), k2 = wa(), k3 = wa(), t1 = tg();
      await link(tripId, { channel: "telegram", key: t1, username: "dana", via: "interview_chat", role: "organizer" });
      await link(tripId, { channel: "whatsapp", key: k1, username: "gil", via: "group_membership" });
      await link(tripId, { channel: "whatsapp", key: k2, username: null, via: "dashboard_code", account: ownerId });
      await presence(tripId, k1, { last: min(30), count: 2 }); await presence(tripId, k3, { state: "ignored", ignoredBy: "organizer" });
      const reader = site({ roster: [["noa", "Noa"], ["gil", "Gil"]], senders: [ssender({ ref: wa(), username: "noa" })] });
      const dry = done(await backfillTripIdentities(pool, tripId, { siteReader: reader }));
      assert.equal(dry.dryRun, true, "dry run is the default");
      assert.equal((await all(tripId)).length, 0, "nothing was written");
      const real = await run(tripId, { siteReader: reader });
      assert.deepEqual({ ...dry, dryRun: false }, real, "the dry run's report is the real run's");
      assert.ok(total(real, "created") >= 5);
    });
    test("with the switch OFF neither a dry run nor an execute reads or writes the new table, takes its lock, or even opens a transaction", async () => {
      const { tripId } = await world({ off: true });
      await link(tripId, { channel: "whatsapp", key: wa(), username: "gil", via: "group_membership" });
      const seenSql: string[] = [];
      const spy = new Proxy(pool, { get: (target, prop) => (prop === "query" ? (sql: unknown, ...rest: unknown[]) => { seenSql.push(String(sql)); return (target.query as any)(sql, ...rest); } : prop === "connect" ? async () => { throw new Error("must not connect"); } : (target as any)[prop]) });
      assert.deepEqual(await backfillTripIdentities(spy as never, tripId, {}), { kind: "disabled", dryRun: true });
      assert.deepEqual(await backfillTripIdentities(spy as never, tripId, { dryRun: false }), { kind: "disabled", dryRun: false });
      assert.ok(seenSql.every((sql) => !sql.includes("trip_identities") && !sql.includes("pg_advisory")), "no read or write of the new table, no lock");
      assert.equal((await all(tripId)).length, 0);
      // and the old path's removeMember is not made to wait by an operator's dry run of an off trip
      const owner = await mkUser(pool, "Owner R"); await mkMember(pool, tripId, owner, "owner");
      const target = await mkUser(pool, "Target R"); await mkMember(pool, tripId, target, "member");
      const { removeMember } = await import("../src/member-removal.js");
      const t0 = Date.now();
      const [, removed] = await Promise.all([backfillTripIdentities(pool, tripId, {}), removeMember(pool, { tripId, actorUserId: owner, targetUserId: target })]);
      assert.equal((removed as { ok: boolean }).ok, true);
      assert.ok(Date.now() - t0 < 4000);
    });
    test("an unknown trip is refused, in both modes, before the switch is looked at", async () => {
      assert.deepEqual(await backfillTripIdentities(pool, "trip_does_not_exist", { dryRun: false }), { kind: "unknown_trip", dryRun: false });
      assert.deepEqual(await backfillTripIdentities(pool, "trip_does_not_exist", {}), { kind: "unknown_trip", dryRun: true });
      assert.deepEqual(await backfillTripIdentities(pool, "", {}), { kind: "unknown_trip", dryRun: true });
    });
    test("a higher-ranked decision is never downgraded, and a later organizer decision is never undone by an older link", async () => {
      const { tripId } = await world();
      const a = wa(), b = wa();
      await setIdentity(pool, tripId, "whatsapp", a, { username: "noa", decidedBy: "organizer", verifiedVia: "organizer_confirmed", at: min(500), displayName: "Noa" });
      await link(tripId, { channel: "whatsapp", key: a, username: "gil", via: "group_membership", at: min(5) });
      await setIdentity(pool, tripId, "whatsapp", b, { username: "zack", decidedBy: "organizer", verifiedVia: "organizer_confirmed", at: min(10) });
      await link(tripId, { channel: "whatsapp", key: b, username: "zack", via: "group_membership", at: min(20) });
      const report = await run(tripId);
      assert.equal((await row(tripId, "whatsapp", a))!.participant_username, "noa", "an older self link does not undo a later organizer");
      assert.equal((await row(tripId, "whatsapp", a))!.decided_by, "organizer");
      assert.equal((await row(tripId, "whatsapp", b))!.decided_by, "organizer", "a self link does not replace an organizer's provenance of the same person");
      assert.ok(report.steps.whatsappLinks.skipped >= 1, reportLine(report));
    });
    test("an organizer's later decision beats an older organizer link; the later organizer wins", async () => {
      const { tripId } = await world();
      const a = wa();
      await setIdentity(pool, tripId, "whatsapp", a, { username: "noa", decidedBy: "organizer", verifiedVia: "organizer_confirmed", at: min(5) });
      await link(tripId, { channel: "whatsapp", key: a, username: "gil", via: "organizer_confirmed", at: min(50) });
      await run(tripId);
      assert.equal((await row(tripId, "whatsapp", a))!.participant_username, "gil");
    });
    test("DECISION (spec section 6 says a username is never replaced by null; the old tables are the truth while the switch is being rolled out): an organizer-confirmed row with no old link behind it IS cleared, and a self claim then takes the name", async () => {
      const { tripId } = await world();
      const org = wa(), claimant = wa();
      await setIdentity(pool, tripId, "whatsapp", org, { username: "gil", decidedBy: "organizer", verifiedVia: "organizer_confirmed", at: min(5) });
      assert.deepEqual(await resolveWhatsAppPerson(pool, tripId, org), null, "the old resolver already says nobody");
      await link(tripId, { channel: "whatsapp", key: claimant, username: "gil", via: "group_membership", at: min(9) });
      const report = await run(tripId);
      assert.equal((await row(tripId, "whatsapp", org))!.participant_username, null);
      assert.equal((await row(tripId, "whatsapp", claimant))!.participant_username, "gil");
      assert.equal(report.steps.whatsappLinks.cleared, 1, reportLine(report));
      assert.equal(report.conflicts, 0);
    });
    test("a link the old tables no longer hold is cleared from the new row, but not one decided within the grace period, not a site assignment, and not a Release's decision", async () => {
      const { tripId } = await world();
      const stale = wa(), fresh = wa(), siteMade = wa(), released = wa(), movedFrom = wa(), movedTo = wa();
      for (const [k, name] of [[stale, "gil"], [fresh, "noa"], [movedFrom, "zack"]] as const) {
        await pool.query(
          `INSERT INTO control_plane.trip_identities (id, trip_id, channel, sender_key, participant_username, verified_via, decided_by, decided_at, state, first_seen_at, last_seen_at)
           VALUES ($1, $2, 'whatsapp', $3, $4, 'group_membership', 'self', $5, 'seen', $5, $5)`,
          [`tid_${hex()}`, tripId, k, name, k === fresh ? new Date(Date.now() - 30_000) : min(1)]);
      }
      await pool.query(
        `INSERT INTO control_plane.trip_identities (id, trip_id, channel, sender_key, participant_username, verified_via, decided_by, decided_at, state, first_seen_at, last_seen_at)
         VALUES ($1, $2, 'whatsapp', $3, 'avi', 'site_assignment', 'site', $4, 'seen', $4, $4)`, [`tid_${hex()}`, tripId, siteMade, min(1)]);
      await setIdentity(pool, tripId, "whatsapp", released, { username: null, decidedBy: "organizer", at: min(2) });
      await pool.query(`INSERT INTO control_plane.trip_identities (id, trip_id, channel, sender_key, state, decided_by, decided_at, first_seen_at, last_seen_at) VALUES ($1, $2, 'whatsapp', $3, 'seen', 'organizer', $4, $4, $4)`, [`tid_${hex()}`, tripId, released, min(2)]).catch(() => undefined);
      // zack moved from one sender to another in the old tables while the shadow was off: the new row of the old sender is cleared first, so the traveller is free.
      await link(tripId, { channel: "whatsapp", key: movedTo, username: "zack", via: "group_membership", at: min(9) });
      const report = await run(tripId);
      assert.equal((await row(tripId, "whatsapp", stale))!.participant_username, null);
      assert.equal((await row(tripId, "whatsapp", stale))!.verified_via, null);
      assert.equal((await row(tripId, "whatsapp", fresh))!.participant_username, "noa", "inside the grace period");
      assert.equal((await row(tripId, "whatsapp", siteMade))!.participant_username, "avi");
      assert.equal((await row(tripId, "whatsapp", movedFrom))!.participant_username, null);
      assert.equal((await row(tripId, "whatsapp", movedTo))!.participant_username, "zack");
      assert.equal(report.steps.whatsappLinks.cleared, 2);
      assert.equal(report.conflicts, 0);
      assert.ok(STALE_GRACE_MS >= 60_000);
    });
    test("advisory-lock interleaving: a live writer holding the trip's lock makes the backfill wait, and it then completes with the writer's row intact", async () => {
      const { tripId } = await world();
      const k = wa(), live = wa();
      await link(tripId, { channel: "whatsapp", key: k, username: "gil", via: "group_membership" });
      const holder = await pool.connect();
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtext($1))", [identityLockKey(tripId)]);
      let finished = false;
      const running = backfillTripIdentities(pool, tripId, { dryRun: false }).then((r) => { finished = true; return r; });
      await new Promise((resolve) => setTimeout(resolve, 400));
      assert.equal(finished, false, "the backfill waits for the lock a live writer holds");
      await holder.query(
        `INSERT INTO control_plane.trip_identities (id, trip_id, channel, sender_key, participant_username, verified_via, decided_by, decided_at, state, first_seen_at, last_seen_at)
         VALUES ($1, $2, 'whatsapp', $3, 'noa', 'organizer_confirmed', 'organizer', now(), 'seen', now(), now())`, [`tid_${hex()}`, tripId, live]);
      await holder.query("COMMIT"); holder.release();
      const report = done(await running);
      assert.equal(report.steps.whatsappLinks.created, 1);
      assert.equal((await row(tripId, "whatsapp", live))!.participant_username, "noa", "the live writer's row is intact");
      assert.equal((await row(tripId, "whatsapp", k))!.participant_username, "gil");
    });
    test("while a real backfill run is open, a live writer of the same trip waits for it, then writes (the lock is held for the whole run)", async () => {
      const { tripId } = await world();
      const k = wa(), bad = wa(), liveKey = wa();
      await link(tripId, { channel: "whatsapp", key: k, username: "gil", via: "group_membership" });
      await link(tripId, { channel: "whatsapp", key: bad, username: "noa", via: "group_membership" });
      // A trigger that sleeps on one row holds the run open inside its transaction (and therefore inside the trip lock).
      await pool.query(`CREATE OR REPLACE FUNCTION control_plane.idn_test_slow() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.sender_key = '${bad}' THEN PERFORM pg_sleep(1.5); END IF; RETURN NEW; END $$`);
      await pool.query("CREATE TRIGGER idn_test_slow BEFORE INSERT ON control_plane.trip_identities FOR EACH ROW EXECUTE FUNCTION control_plane.idn_test_slow()");
      try {
        let backfillDone = false, writerDone = false;
        const running = backfillTripIdentities(pool, tripId, { dryRun: false }).then((r) => { backfillDone = true; return r; });
        await new Promise((resolve) => setTimeout(resolve, 500));
        assert.equal(backfillDone, false, "the run is still open");
        const writer = setIdentity(pool, tripId, "whatsapp", liveKey, { username: "avi", decidedBy: "self", verifiedVia: "group_membership", at: min(1) })
          .then((r) => { writerDone = true; assert.equal(backfillDone, true, "the writer finished only after the run did"); return r; });
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.equal(writerDone, false, "the live writer waits for the run's lock");
        done(await running);
        assert.equal((await writer).kind, "written");
        assert.equal((await row(tripId, "whatsapp", liveKey))!.participant_username, "avi");
      } finally {
        await pool.query("DROP TRIGGER IF EXISTS idn_test_slow ON control_plane.trip_identities");
        await pool.query("DROP FUNCTION IF EXISTS control_plane.idn_test_slow()");
      }
    });
    test("one operation that fails is counted and skipped, and the rest of the run commits (a real database failure, injected by a trigger)", async () => {
      const { tripId } = await world();
      const good = wa(), bad = wa();
      await link(tripId, { channel: "whatsapp", key: good, username: "gil", via: "group_membership" });
      await link(tripId, { channel: "whatsapp", key: bad, username: "noa", via: "group_membership" });
      await pool.query(`CREATE OR REPLACE FUNCTION control_plane.idn_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.sender_key = '${bad}' THEN RAISE EXCEPTION 'injected'; END IF; RETURN NEW; END $$`);
      await pool.query("CREATE TRIGGER idn_test_fail BEFORE INSERT OR UPDATE ON control_plane.trip_identities FOR EACH ROW EXECUTE FUNCTION control_plane.idn_test_fail()");
      const lines: string[] = [];
      try {
        const report = done(await backfillTripIdentities(pool, tripId, { dryRun: false, log: (l) => lines.push(l) }));
        assert.equal(report.steps.whatsappLinks.failed, 1, reportLine(report));
        assert.equal(report.steps.whatsappLinks.created, 1);
        assert.equal((await row(tripId, "whatsapp", good))!.participant_username, "gil");
        assert.equal(await row(tripId, "whatsapp", bad), undefined);
        assert.ok(lines.every((l) => !l.includes(bad) && !l.includes("noa") && !l.includes("injected")), lines.join("\n"));
        assert.ok(lines.some((l) => l.includes("identity.backfill_op_failed")));
      } finally {
        await pool.query("DROP TRIGGER IF EXISTS idn_test_fail ON control_plane.trip_identities");
      }
    });
  });

  describe("the new writers", () => {
    test("clearLink: undecides a named or account row, keeps times and state, and leaves a Release's decision, an ignored row and an undecided one alone", async () => {
      const { tripId, ownerId } = await world();
      const named = wa(), me = wa(), release = wa(), ignored = wa(), plain = wa();
      await setIdentity(pool, tripId, "whatsapp", named, { username: "gil", decidedBy: "self", verifiedVia: "group_membership", at: min(1), displayName: "Gil" });
      await setAccountLink(pool, tripId, me, { accountUserId: ownerId, at: min(1) });
      await setIdentity(pool, tripId, "whatsapp", release, { username: "noa", decidedBy: "organizer", verifiedVia: "organizer_confirmed", at: min(1) });
      await setIdentity(pool, tripId, "whatsapp", release, { username: null, decidedBy: "organizer", at: min(2) });
      await ignoreSender(pool, tripId, "whatsapp", ignored, { decidedBy: "organizer", at: min(1) });
      await mergePresence(pool, tripId, "whatsapp", plain, { firstSeenAt: min(1), lastSeenAt: min(1) });
      assert.deepEqual(await clearLink(pool, tripId, "whatsapp", named), { kind: "written", created: false });
      assert.deepEqual(await clearLink(pool, tripId, "whatsapp", me), { kind: "written", created: false });
      for (const k of [release, ignored, plain, wa()]) assert.equal((await clearLink(pool, tripId, "whatsapp", k)).kind, "unchanged");
      const r = (await row(tripId, "whatsapp", named))!;
      assert.deepEqual([r.participant_username, r.verified_via, r.decided_by, r.account_user_id, r.display_name, r.state], [null, null, null, null, null, "seen"]);
      assert.deepEqual(r.first_seen_at, min(1));
      assert.equal((await row(tripId, "whatsapp", release))!.decided_by, "organizer", "a Release's decision stands");
      assert.deepEqual(await clearLink(pool, tripId, "sms", named), { kind: "rejected", reason: "channel" });
    });
    test("setAccountLink: creates, is idempotent, sets the account on an undecided row, and refuses a named, an ignored or a malformed one", async () => {
      const { tripId, ownerId } = await world();
      const k = wa();
      assert.deepEqual(await setAccountLink(pool, tripId, k, { accountUserId: ownerId, at: min(1) }), { kind: "written", created: true });
      assert.deepEqual(await setAccountLink(pool, tripId, k, { accountUserId: ownerId, at: min(2) }), { kind: "unchanged" });
      const u = wa();
      await mergePresence(pool, tripId, "whatsapp", u, { firstSeenAt: min(1), lastSeenAt: min(1) });
      assert.deepEqual(await setAccountLink(pool, tripId, u, { accountUserId: ownerId, at: min(2) }), { kind: "written", created: false });
      const n = wa();
      await setIdentity(pool, tripId, "whatsapp", n, { username: "gil", decidedBy: "self", verifiedVia: "group_membership", at: min(1) });
      assert.deepEqual(await setAccountLink(pool, tripId, n, { accountUserId: ownerId, at: min(2) }), { kind: "superseded", reason: "rank" });
      const i = wa();
      await ignoreSender(pool, tripId, "whatsapp", i, { decidedBy: "site", at: min(1) });
      assert.deepEqual(await setAccountLink(pool, tripId, i, { accountUserId: ownerId, at: min(2) }), { kind: "superseded", reason: "ignored" });
      assert.deepEqual(await setAccountLink(pool, tripId, "nope", { accountUserId: ownerId, at: min(2) }), { kind: "rejected", reason: "sender_key" });
      assert.deepEqual(await setAccountLink(pool, tripId, wa(), { accountUserId: "", at: min(2) }), { kind: "rejected", reason: "username" });
      const off = await world({ off: true });
      assert.deepEqual(await setAccountLink(pool, off.tripId, wa(), { accountUserId: off.ownerId, at: min(2) }), { kind: "disabled" });
    });
    test("a \"me\" row keeps no push name: setAccountLink erases one a sighting made, and a later sighting or presence merge does not write one", async () => {
      const { tripId, ownerId } = await world();
      const k = wa();
      const { recordSighting } = await import("../src/identity/write.js");
      await recordSighting(pool, tripId, "whatsapp", k, { at: min(1), displayName: "Push Name" }, { switchOn: async () => true });
      assert.equal((await row(tripId, "whatsapp", k))!.display_name, "Push Name");
      await setAccountLink(pool, tripId, k, { accountUserId: ownerId, at: min(2) });
      assert.equal((await row(tripId, "whatsapp", k))!.display_name, null);
      await recordSighting(pool, tripId, "whatsapp", k, { at: min(30), displayName: "Push Again" }, { switchOn: async () => true });
      await mergePresence(pool, tripId, "whatsapp", k, { firstSeenAt: min(0), lastSeenAt: min(40), displayName: "Phone Name" });
      assert.equal((await row(tripId, "whatsapp", k))!.display_name, null, "the old path's presence write erases the name once a link exists; the new row never takes one");
    });
    test("mergePresence: refuses a bad shape before any query, never nulls a username, and a left only lands where the old row is at least as new", async () => {
      const { tripId } = await world();
      assert.deepEqual(await mergePresence(pool, tripId, "whatsapp", "nope", { firstSeenAt: min(1), lastSeenAt: min(1) }), { kind: "rejected", reason: "sender_key" });
      assert.deepEqual(await mergePresence(pool, tripId, "whatsapp", wa(), { firstSeenAt: min(1), lastSeenAt: min(1), promptCount: -1 }), { kind: "rejected", reason: "check" });
      assert.deepEqual(await mergePresence(pool, tripId, "whatsapp", wa(), { firstSeenAt: min(1), lastSeenAt: min(1), blockedUntil: "x; DROP TABLE" }), { kind: "rejected", reason: "time" });
      const k = wa();
      assert.deepEqual(await mergePresence(pool, tripId, "whatsapp", k, { firstSeenAt: min(1), lastSeenAt: min(10), left: true }), { kind: "written", created: true });
      assert.equal((await row(tripId, "whatsapp", k))!.state, "left");
      assert.deepEqual(await mergePresence(pool, tripId, "whatsapp", k, { firstSeenAt: min(1), lastSeenAt: min(10), left: true }), { kind: "unchanged" });
      // the shadow saw them speak again after the old row's last seen: the old 'left' does not undo that
      await pool.query("UPDATE control_plane.trip_identities SET state = 'seen', last_seen_at = $2 WHERE trip_id = $1 AND sender_key = $3", [tripId, min(60), k]);
      assert.deepEqual(await mergePresence(pool, tripId, "whatsapp", k, { firstSeenAt: min(1), lastSeenAt: min(10), left: true }), { kind: "unchanged" });
      assert.equal((await row(tripId, "whatsapp", k))!.state, "seen");
    });
  });

  describe("parity with the old resolvers, sender by sender", () => {
    test("every shape of old data, backfilled: where the old and the new resolver differ it is a listed difference, and nowhere else", async () => {
      const { tripId, ownerId } = await world();
      const member = await mkUser(pool, "Gil"); await mkMember(pool, tripId, member, "member");
      const member2 = await mkUser(pool, "Ofer"); await mkMember(pool, tripId, member2, "member");
      const owner2 = await mkUser(pool, "Dana Two"); await mkMember(pool, tripId, owner2, "owner");
      const cases: Record<string, string> = {};
      const add = (name: string) => (cases[name] = wa());
      await link(tripId, { channel: "whatsapp", key: add("group"), username: "gil", via: "group_membership", name: "Gil" });
      await link(tripId, { channel: "whatsapp", key: add("organizer_confirmed"), username: "noa", via: "organizer_confirmed", name: "Noa" });
      await link(tripId, { channel: "whatsapp", key: add("dashboard_named"), username: "dana", via: "dashboard_code", account: ownerId, name: "Dana" });
      await link(tripId, { channel: "whatsapp", key: add("dashboard_me_owner"), username: null, via: "dashboard_code", account: owner2 });
      await link(tripId, { channel: "whatsapp", key: add("dashboard_me_member"), username: null, via: "dashboard_code", account: member });
      await link(tripId, { channel: "whatsapp", key: add("suspended_group"), username: "avi", via: "group_membership", name: "Avi" });
      await presence(tripId, cases.suspended_group!, { state: "ignored", ignoredBy: "site" });
      await link(tripId, { channel: "whatsapp", key: add("ignored_account"), username: "ofer", via: "dashboard_code", account: member2, name: "Ofer" });
      await presence(tripId, cases.ignored_account!, { state: "ignored", ignoredBy: "site" });
      await link(tripId, { channel: "whatsapp", key: add("left_linked"), username: "lea", via: "group_membership", name: "Lea" });
      await presence(tripId, cases.left_linked!, { state: "left", last: min(5) });
      await presence(tripId, add("undecided"), { name: "Visitor" });
      await presence(tripId, add("ignored_only"), { state: "ignored", ignoredBy: "organizer" });
      await run(tripId);
      const known: Record<string, string[]> = {
        // An ignored sender is nobody in the new table whatever links it holds. The old resolver agrees for a suspended GROUP link (it returns
        // null for it) but honours an ACCOUNT link of an ignored sender (never suspended). Listed, not fixed, here: the rule is PR 2's and PR 3's.
        ignored_account: ["person_missing_in_new"],
        // The new resolver reads `left` as no person; the old one keeps the link (AC-14).
        left_linked: ["person_missing_in_new"],
      };
      for (const [name, key] of Object.entries(cases)) {
        const old = await resolveWhatsAppPerson(pool, tripId, key);
        const diff = diffIdentity("whatsapp", old, await resolveIdentity(pool, tripId, "whatsapp", key));
        assert.deepEqual(diff.kinds, known[name] ?? [], `${name}: ${JSON.stringify(diff)}`);
      }
    });
    test("Telegram links agree with resolveTripPerson on username and display name; the role is the derived one", async () => {
      const { tripId } = await world();
      const k = tg();
      await link(tripId, { channel: "telegram", key: k, username: "zack", via: "group_chat_claim", name: "Zack" });
      await run(tripId);
      const old = await resolveTripPerson(pool, tripId, k);
      const now = await resolveIdentity(pool, tripId, "telegram", k);
      assert.deepEqual(diffIdentity("telegram", old, now).kinds, []);
    });
  });

  test("the report line and the log line carry counts and fixed words, never a key, a name or a trip", async () => {
    const { tripId } = await world();
    const k = wa();
    await link(tripId, { channel: "whatsapp", key: k, username: "gil_secret_name", via: "group_membership", name: "Gil Secret" });
    const report = await run(tripId);
    for (const text of [reportLine(report), reportLog(report)]) {
      for (const secret of [k, "gil_secret_name", "Gil Secret", tripId]) assert.ok(!text.includes(secret), text);
    }
    assert.equal(reportLine({ kind: "disabled", dryRun: false }), "identity backfill: disabled");
  });
});
