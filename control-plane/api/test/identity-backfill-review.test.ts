/**
 * Round-1 boundary-review findings on the backfill (single-message-identity PR 4), each as a regression with the REAL old-path operation where there
 * is one: B1 (a stale owner account kept on a row naming the same traveller), C1 (an organizer's Release taken while the switch was off must not be
 * erased by the stale clear), C2 (the site step and the stale clear see one state: a re-run changes nothing), C3 (an owner's "me" link replacing a
 * traveller's link), and N2 (Telegram's service account is not a person; see also identity-telegram-seen.test.ts).
 *
 * Needs a scratch database (`CONTROL_PLANE_TEST_DATABASE_URL`, your own `cptest_<name>`).
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type pg from "pg";
import { removeWhatsAppConnection, resolveWhatsAppPerson } from "../src/chat-binding-codes.js";
import { resolveTripPerson } from "../src/chat-router.js";
import { setFeatureSwitch } from "../src/feature-switches.js";
import { STEPS, backfillTripIdentities, reportLine, type BackfillReport, type SiteReader } from "../src/identity/backfill.js";
import { diffIdentity, resolveIdentity } from "../src/identity/resolve.js";
import { identityShadow, resetShadowCaches, shadowSettled } from "../src/identity/shadow.js";
import { identityLockKey, recordSighting, setIdentity } from "../src/identity/write.js";
import { releaseSelfLink } from "../src/relay/telegram-identity.js";
import { claimWhatsAppTraveller, reconcileIdentityLinks, releaseIdentityLink, setSenderIgnored, type SenderSite, type SiteSender } from "../src/relay/whatsapp/identity-claim.js";
import type { RosterPerson } from "../src/people.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";
import { freshDatabase, mkMember, mkTrip, mkUser, openBinding, waSender } from "./support/whatsapp-fixture.js";

const SKIP = !testDatabaseUrl();
const hex = (n = 16) => randomBytes(n).toString("hex");
const T0 = new Date("2026-12-10T10:00:00Z");
const min = (m: number) => new Date(T0.getTime() + m * 60_000);
let tgCounter = 7771001000;
const tg = () => String(++tgCounter);

describe("round-1 review regressions (database)", { skip: SKIP }, () => {
  let pool: pg.Pool;
  before(async () => { pool = await freshDatabase(); });
  after(async () => { await pool?.end(); });

  const sw = async (tripId: string, on: boolean, name = "single_identity") => {
    const result = await setFeatureSwitch(pool, { switch: name, enabled: on, scope: "trip", trip: tripId, live: true, by: "test" });
    assert.ok(result.ok, JSON.stringify(result));
    resetShadowCaches(pool);
  };
  const world = async () => {
    const tripId = await mkTrip(pool);
    const ownerId = await mkUser(pool, "Dana Owner");
    await mkMember(pool, tripId, ownerId, "owner");
    await sw(tripId, true);
    return { tripId, ownerId };
  };
  const link = async (tripId: string, o: { channel: "telegram" | "whatsapp"; key: string; username: string | null; via: string; account?: string | null; at?: Date; name?: string | null }) => {
    const id = `tpl_${hex()}`;
    await pool.query(
      `INSERT INTO control_plane.trip_person_links (id, trip_id, telegram_user_id, participant_username, display_name, role, verified_via, platform, account_user_id, created_at)
       VALUES ($1, $2, $3, $4, $9, 'participant', $5, $6, $7, $8)`,
      [id, tripId, o.key, o.username, o.via, o.channel, o.account ?? null, o.at ?? min(1), o.name ?? null]);
    return id;
  };
  const row = async (tripId: string, channel: string, key: string) =>
    (await pool.query("SELECT * FROM control_plane.trip_identities WHERE trip_id = $1 AND channel = $2 AND sender_key = $3", [tripId, channel, key])).rows[0] as Record<string, any> | undefined;
  const run = async (tripId: string, siteReader?: SiteReader) => {
    const report = await backfillTripIdentities(pool, tripId, { dryRun: false, ...(siteReader ? { siteReader } : {}) });
    assert.equal(report.kind, "done", JSON.stringify(report));
    return report as Extract<BackfillReport, { kind: "done" }>;
  };
  const changes = (report: Extract<BackfillReport, { kind: "done" }>) => STEPS.reduce((n, step) => n + report.steps[step].created + report.steps[step].updated + report.steps[step].cleared + report.steps[step].failed, 0);
  const noopSite: SenderSite = {
    roster: async () => [{ username: "gil", name: "Gil", role: "member", family: null, telegramLinked: false, lastLoginAt: null } as RosterPerson],
    senders: async () => ({ kind: "ok", senders: [] }), assign: async () => ({ kind: "ok", recredited: 0 }), unassign: async () => ({ kind: "ok", recredited: 0 }),
  };
  const agree = async (tripId: string, key: string) => {
    const old = await resolveWhatsAppPerson(pool, tripId, key);
    return diffIdentity("whatsapp", old, await resolveIdentity(pool, tripId, "whatsapp", key));
  };

  // ── B1 ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  describe("B1: a stale account on a row naming the same traveller", () => {
    /** The owner's me-connection with traveller gil (old link + open private binding), backfilled, then Removed on the dashboard with the switch OFF. */
    const staleOwnerAccount = async () => {
      const { tripId, ownerId } = await world();
      const s = waSender();
      const bindingId = await openBinding(pool, { tripId, chatId: s.chatId, platform: "whatsapp" });
      await link(tripId, { channel: "whatsapp", key: s.senderId, username: "gil", via: "dashboard_code", account: ownerId, at: new Date(Date.now() - 86_400_000), name: "Gil" });
      assert.equal(changes(await run(tripId)), 1);
      assert.equal((await row(tripId, "whatsapp", s.senderId))!.account_user_id, ownerId);
      await sw(tripId, false);
      const removed = await removeWhatsAppConnection(pool, { tripId, bindingId });
      assert.ok((removed as { ok?: boolean }).ok !== false, JSON.stringify(removed));
      await shadowSettled(); // the queued shadow task reads the switch when it RUNS: let it run while the switch is off
      assert.equal(await resolveWhatsAppPerson(pool, tripId, s.senderId), null, "the old path forgot the number");
      assert.equal((await row(tripId, "whatsapp", s.senderId))!.account_user_id, ownerId, "the switch was off: the shadow did not run, the row is stale");
      return { tripId, s };
    };
    test("the number then self-claims the same traveller (old path with the switch on): the account is dropped, and the resolvers agree", async () => {
      const { tripId, s } = await staleOwnerAccount();
      await sw(tripId, true);
      const claimed = await claimWhatsAppTraveller({ db: pool, site: noopSite }, { tripId, senderId: s.senderId, username: "gil", via: "group_membership", selfClaim: true });
      assert.equal(claimed.ok, true);
      await shadowSettled();
      const r = (await row(tripId, "whatsapp", s.senderId))!;
      assert.equal(r.participant_username, "gil"); assert.equal(r.account_user_id, null, "the stale owner account is gone");
      assert.equal(r.decided_by, "self", "the decision and its rank are untouched");
      assert.equal((await agree(tripId, s.senderId)).outcome, "match");
      const again = await run(tripId);
      assert.equal(again.steps.whatsappLinks.created + again.steps.whatsappLinks.updated + again.steps.whatsappLinks.cleared, 0, reportLine(again));
    });
    test("or while the switch is still off: the backfill's re-run repairs it (updated, not unchanged), and the resolvers then agree", async () => {
      const { tripId, s } = await staleOwnerAccount();
      const claimed = await claimWhatsAppTraveller({ db: pool, site: noopSite }, { tripId, senderId: s.senderId, username: "gil", via: "group_membership", selfClaim: true });
      assert.equal(claimed.ok, true);
      await shadowSettled();
      await sw(tripId, true);
      assert.notEqual((await agree(tripId, s.senderId)).outcome, "match", "the stale row answers organizer where the old path answers participant");
      const report = await run(tripId);
      assert.equal(report.steps.whatsappLinks.updated, 1, reportLine(report));
      assert.equal((await row(tripId, "whatsapp", s.senderId))!.account_user_id, null);
      const after = await agree(tripId, s.senderId);
      // The one difference left is the trip name the fixture's own link never had (a name is not this finding's); role and traveller agree.
      assert.deepEqual(after.kinds.filter((kind) => kind !== "display_name_differs"), [], JSON.stringify(after));
      const resolved = await resolveIdentity(pool, tripId, "whatsapp", s.senderId);
      assert.deepEqual([resolved.kind === "found" && resolved.identity.username, resolved.kind === "found" && resolved.identity.role], ["gil", "participant"]);
      const stable = await run(tripId);
      assert.equal(stable.steps.whatsappLinks.created + stable.steps.whatsappLinks.updated + stable.steps.whatsappLinks.cleared, 0, "stable");
    });
    test("setIdentity: an omitted account is kept, an explicit one that differs replaces it at equal rank, and a different traveller still needs rank", async () => {
      const { tripId, ownerId } = await world();
      const k = `wa_${hex()}`;
      await setIdentity(pool, tripId, "whatsapp", k, { username: "gil", decidedBy: "self", verifiedVia: "dashboard_code", at: min(1), accountUserId: ownerId });
      assert.deepEqual(await setIdentity(pool, tripId, "whatsapp", k, { username: "gil", decidedBy: "self", verifiedVia: "group_membership", at: min(2) }), { kind: "unchanged" });
      assert.equal((await row(tripId, "whatsapp", k))!.account_user_id, ownerId);
      assert.deepEqual(await setIdentity(pool, tripId, "whatsapp", k, { username: "gil", decidedBy: "self", verifiedVia: "group_membership", at: min(2), accountUserId: null }), { kind: "written", created: false });
      const r = (await row(tripId, "whatsapp", k))!;
      assert.deepEqual([r.account_user_id, r.verified_via, r.decided_by], [null, "dashboard_code", "self"]);
      assert.deepEqual(await setIdentity(pool, tripId, "whatsapp", k, { username: "gil", decidedBy: "self", verifiedVia: "group_membership", at: min(3), accountUserId: null }), { kind: "unchanged" });
    });
  });

  // ── C1 ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  describe("C1: an organizer's Release taken while the switch was off", () => {
    test("WhatsApp: the Release is written (unassigned, organizer), not erased; a later self claim is superseded by rank; a re-run changes nothing", async () => {
      const { tripId } = await world();
      const k = `wa_${hex()}`;
      const linkId = await link(tripId, { channel: "whatsapp", key: k, username: "alice", via: "group_membership", at: new Date(Date.now() - 86_400_000) });
      await run(tripId);
      await sw(tripId, false);
      const site: SenderSite = { ...noopSite };
      assert.deepEqual(await releaseIdentityLink({ db: pool, site }, { tripId, linkId }), { ok: true });
      await shadowSettled();
      assert.equal((await row(tripId, "whatsapp", k))!.participant_username, "alice", "the shadow was off");
      await sw(tripId, true);
      const report = await run(tripId);
      assert.equal(report.steps.whatsappLinks.cleared, 1, reportLine(report));
      const r = (await row(tripId, "whatsapp", k))!;
      assert.deepEqual([r.participant_username, r.verified_via, r.decided_by], [null, null, "organizer"], "the Release, as a live one leaves it");
      assert.ok(r.decided_at instanceof Date);
      assert.equal(changes(await run(tripId)), 0);
      assert.deepEqual(await setIdentity(pool, tripId, "whatsapp", k, { username: "alice", decidedBy: "self", verifiedVia: "group_membership", at: new Date(Date.now() + 60_000) }), { kind: "superseded", reason: "rank" });
    });
    test("Telegram: the blocked identity prompt is read, the Release is written, a later self claim is superseded, and an unreleased stale link is still just cleared", async () => {
      const { tripId } = await world();
      const released = tg(), dropped = tg();
      const linkId = await link(tripId, { channel: "telegram", key: released, username: "bob", via: "group_chat_claim", at: new Date(Date.now() - 86_400_000) });
      await link(tripId, { channel: "telegram", key: dropped, username: "cleo", via: "group_chat_claim", at: new Date(Date.now() - 86_400_000) });
      await run(tripId);
      await sw(tripId, false);
      const out = await releaseSelfLink(pool, { site: { clearTelegramId: async () => ({ kind: "ok" }) } as never }, { tripId, linkId, now: new Date() });
      assert.equal((out as { ok: boolean }).ok, true, JSON.stringify(out));
      await shadowSettled();
      await pool.query("DELETE FROM control_plane.trip_person_links WHERE trip_id = $1 AND telegram_user_id = $2", [tripId, dropped]);
      await sw(tripId, true);
      const report = await run(tripId);
      assert.equal(report.steps.telegramLinks.cleared, 2, reportLine(report));
      const r = (await row(tripId, "telegram", released))!;
      assert.deepEqual([r.participant_username, r.verified_via, r.decided_by], [null, null, "organizer"]);
      const d = (await row(tripId, "telegram", dropped))!;
      assert.deepEqual([d.participant_username, d.decided_by, d.decided_at], [null, null, null], "no Release on the old side: cleared as before");
      assert.equal(changes(await run(tripId)), 0);
      assert.deepEqual(await setIdentity(pool, tripId, "telegram", released, { username: "bob", decidedBy: "self", verifiedVia: "group_chat_claim", at: new Date(Date.now() + 60_000) }), { kind: "superseded", reason: "rank" });
      assert.equal((await setIdentity(pool, tripId, "telegram", dropped, { username: "cleo", decidedBy: "self", verifiedVia: "group_chat_claim", at: new Date(Date.now() + 60_000) })).kind, "written");
      const old = await resolveTripPerson(pool, tripId, released);
      assert.equal(old, null, "the old path agrees: nobody");
    });
  });

  // ── C2 ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  describe("C2: the stale clear and the site step see one state", () => {
    const senderOf = (ref: string, username: string): SiteSender => ({ ref, name: null, firstSeen: min(0).toISOString(), lastSeen: min(2).toISOString(), lastPhotoAt: null, photoCount: 0, username, ignored: false });
    const reader = (senders: SiteSender[], roster: Array<[string, string]>): SiteReader => ({
      roster: async () => roster.map(([username, name]) => ({ username, name })),
      senders: async () => ({ kind: "ok", senders }),
      telegramIds: async () => [],
    });
    test("a stale self row the site still names the same traveller for is NOT cleared and NOT upgraded to site rank; runs 1, 2 and 3 all change nothing", async () => {
      const { tripId } = await world();
      await sw(tripId, true, "whatsapp_identity_link");
      const k = `wa_${hex()}`;
      await setIdentity(pool, tripId, "whatsapp", k, { username: "noa", decidedBy: "self", verifiedVia: "group_membership", at: min(1) });
      const site = reader([senderOf(k, "noa")], [["noa", "Noa"]]);
      for (let i = 1; i <= 3; i += 1) {
        const report = await run(tripId, site);
        assert.equal(report.steps.whatsappLinks.cleared, 0, `run ${i}: ${reportLine(report)}`);
        if (i > 1) assert.equal(changes(report), 0, `run ${i}: ${reportLine(report)}`); // run 1 may widen the row's times from the site's
        const r = (await row(tripId, "whatsapp", k))!;
        assert.deepEqual([r.participant_username, r.verified_via, r.decided_by], ["noa", "group_membership", "self"], `run ${i}: never upgraded to site rank`);
      }
    });
    test("a stale self row the site names a DIFFERENT traveller for: cleared and given to the site's name in run 1; runs 2 and 3 change nothing", async () => {
      const { tripId } = await world();
      await sw(tripId, true, "whatsapp_identity_link");
      const k = `wa_${hex()}`;
      await setIdentity(pool, tripId, "whatsapp", k, { username: "noa", decidedBy: "self", verifiedVia: "group_membership", at: min(1) });
      const site = reader([senderOf(k, "avi")], [["noa", "Noa"], ["avi", "Avi"]]);
      const first = await run(tripId, site);
      assert.equal(first.steps.whatsappLinks.cleared, 1, reportLine(first));
      assert.ok(first.steps.site.created + first.steps.site.updated >= 1, reportLine(first));
      const r = (await row(tripId, "whatsapp", k))!;
      assert.deepEqual([r.participant_username, r.verified_via, r.decided_by], ["avi", "site_assignment", "site"]);
      for (let i = 2; i <= 3; i += 1) assert.equal(changes(await run(tripId, site)), 0, `run ${i}`);
    });
    test("a stale self row and a site that cannot be read: cleared (nothing vouches for it), and stable", async () => {
      const { tripId } = await world();
      const k = `wa_${hex()}`;
      await setIdentity(pool, tripId, "whatsapp", k, { username: "noa", decidedBy: "self", verifiedVia: "group_membership", at: min(1) });
      assert.equal((await run(tripId)).steps.whatsappLinks.cleared, 1);
      assert.equal(changes(await run(tripId)), 0);
    });
  });

  // ── C3 ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  describe("C3: the owner's 'me' link replaced a traveller's link, and the shadow of it was lost", () => {
    test("the row that still names a traveller is cleared and takes the account: the new resolver then answers like the old one; a re-run changes nothing", async () => {
      const { tripId, ownerId } = await world();
      const member = await mkUser(pool, "Member Bob"); await mkMember(pool, tripId, member, "member");
      const k = `wa_${hex()}`;
      await setIdentity(pool, tripId, "whatsapp", k, { username: "bob", decidedBy: "self", verifiedVia: "dashboard_code", at: min(1), accountUserId: member });
      await link(tripId, { channel: "whatsapp", key: k, username: null, via: "dashboard_code", account: ownerId, at: min(5) });
      const report = await run(tripId);
      assert.equal(report.steps.whatsappLinks.cleared, 1, reportLine(report));
      const r = (await row(tripId, "whatsapp", k))!;
      assert.deepEqual([r.participant_username, r.account_user_id, r.verified_via], [null, ownerId, "dashboard_code"]);
      assert.equal((await agree(tripId, k)).outcome, "match");
      const result = await resolveIdentity(pool, tripId, "whatsapp", k);
      assert.equal(result.kind === "found" && result.identity.role, "organizer");
      assert.equal(changes(await run(tripId)), 0);
    });
    test("a row a site assignment made is not cleared by it (the site is the truth for it): the 'me' link is reported skipped, not forced", async () => {
      const { tripId, ownerId } = await world();
      const k = `wa_${hex()}`;
      await setIdentity(pool, tripId, "whatsapp", k, { username: "bob", decidedBy: "site", verifiedVia: "site_assignment", at: min(1) });
      await link(tripId, { channel: "whatsapp", key: k, username: null, via: "dashboard_code", account: ownerId, at: min(5) });
      const report = await run(tripId);
      assert.equal(report.steps.whatsappLinks.cleared, 0, reportLine(report));
      assert.equal((await row(tripId, "whatsapp", k))!.participant_username, "bob");
      assert.ok(report.steps.whatsappLinks.skipped >= 1, reportLine(report));
    });
  });

  // ── round 2 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

  const rosterOf = (...names: string[]) => names.map((username) => ({ username, name: username.toUpperCase(), role: "member", family: null, telegramLinked: false, lastLoginAt: null }) as RosterPerson);
  const readerOf = (names: string[], senders: SiteSender[]): SiteReader => ({
    roster: async () => names.map((username) => ({ username, name: username.toUpperCase() })),
    senders: async () => ({ kind: "ok", senders }),
    telegramIds: async () => [],
  });
  const siteSenderOf = (ref: string, username: string | null): SiteSender => ({ ref, name: null, firstSeen: new Date(Date.now() - 3_600_000).toISOString(), lastSeen: new Date(Date.now() - 1_800_000).toISOString(), lastPhotoAt: null, photoCount: 0, username, ignored: false });
  const siteFor = (names: string[]): SenderSite => ({ roster: async () => rosterOf(...names), senders: async () => ({ kind: "ok", senders: [] }), assign: async () => ({ kind: "ok", recredited: 0 }), unassign: async () => ({ kind: "ok", recredited: 0 }) });
  const snapshot = async (tripId: string) => (await pool.query("SELECT channel, sender_key, participant_username, verified_via, decided_by, decided_at, state, account_user_id, display_name, blocked_until::text AS blocked_until FROM control_plane.trip_identities WHERE trip_id = $1 ORDER BY channel, sender_key", [tripId])).rows;
  /** Three runs (the clock pushed past the grace period each time): returns the table after each. State must be the end state from run 1 and stable. */
  const threeRuns = async (tripId: string, siteReader?: SiteReader) => {
    const tables: unknown[] = [];
    const base = Date.now() + 10 * 60_000;
    for (let i = 0; i < 3; i += 1) {
      const report = await backfillTripIdentities(pool, tripId, { dryRun: false, now: new Date(base + i * 5 * 60_000), ...(siteReader ? { siteReader } : {}) });
      assert.equal(report.kind, "done");
      tables.push(await snapshot(tripId));
    }
    return tables;
  };

  describe("R2-1: the site naming the same traveller keeps the NAME, never a stale owner account", () => {
    const ownerRemoved = async () => {
      const { tripId, ownerId } = await world();
      await sw(tripId, true, "whatsapp_identity_link");
      const s = waSender();
      const bindingId = await openBinding(pool, { tripId, chatId: s.chatId, platform: "whatsapp" });
      await link(tripId, { channel: "whatsapp", key: s.senderId, username: "gil", via: "dashboard_code", account: ownerId, at: new Date(Date.now() - 86_400_000), name: "Gil" });
      await run(tripId);
      await sw(tripId, false);
      await removeWhatsAppConnection(pool, { tripId, bindingId });
      await shadowSettled();
      await sw(tripId, true);
      assert.equal(await resolveWhatsAppPerson(pool, tripId, s.senderId), null);
      return { tripId, ownerId, s };
    };
    test("the site still names the sender gil (on its roster): the account is dropped, the name and decision stay, runs 1 to 3 are the same", async () => {
      const { tripId, ownerId, s } = await ownerRemoved();
      assert.equal((await row(tripId, "whatsapp", s.senderId))!.account_user_id, ownerId, "the stale account is there before the run");
      const tables = await threeRuns(tripId, readerOf(["gil"], [siteSenderOf(s.senderId, "gil")]));
      const r = (await row(tripId, "whatsapp", s.senderId))!;
      assert.deepEqual([r.participant_username, r.verified_via, r.decided_by, r.account_user_id], ["gil", "dashboard_code", "self", null]);
      const resolved = await resolveIdentity(pool, tripId, "whatsapp", s.senderId);
      assert.equal(resolved.kind === "found" && resolved.identity.role, "participant", "no organizer role from an account the old side no longer has");
      assert.deepEqual(tables[1], tables[0]); assert.deepEqual(tables[2], tables[1]);
    });
    test("control: the site does not name the sender: the row is cleared", async () => {
      const { tripId, s } = await ownerRemoved();
      await threeRuns(tripId, readerOf(["gil"], []));
      const r = (await row(tripId, "whatsapp", s.senderId))!;
      assert.deepEqual([r.participant_username, r.account_user_id, r.decided_by], [null, null, null]);
    });
  });

  describe("R2-2: 'Not a member' (an ignore) and a Release both block for ever on the old side; an ignored presence row is the ignore's", () => {
    const hiddenWhileOff = async (switchOnThroughout: boolean) => {
      const { tripId } = await world();
      await sw(tripId, true, "whatsapp_identity_link");
      const s = waSender();
      await link(tripId, { channel: "whatsapp", key: s.senderId, username: "alice", via: "group_membership", at: new Date(Date.now() - 86_400_000) });
      await pool.query(`INSERT INTO control_plane.whatsapp_chat_presence (id, trip_id, sender_id, first_seen_at, last_seen_at, state) VALUES ($1, $2, $3, now() - interval '2 days', now() - interval '1 hour', 'seen')`, [`wip_${hex()}`, tripId, s.senderId]);
      await run(tripId);
      if (!switchOnThroughout) await sw(tripId, false);
      await reconcileIdentityLinks(pool, tripId, rosterOf("bob")); // alice leaves the roster: the old path deletes her link (no block)
      const rowId = (await pool.query("SELECT id FROM control_plane.whatsapp_chat_presence WHERE trip_id = $1 AND sender_id = $2", [tripId, s.senderId])).rows[0].id as string;
      assert.equal(await setSenderIgnored(pool, { tripId, rowId, ignored: true }), "ok");
      await shadowSettled();
      if (!switchOnThroughout) await sw(tripId, true);
      return { tripId, s };
    };
    test("the link gone and the sender hidden while the switch was off: the sender ends ignored (not Released), a later sighting stores no name, and runs 1 to 3 agree", async () => {
      const { tripId, s } = await hiddenWhileOff(false);
      const tables = await threeRuns(tripId, readerOf(["alice", "bob"], []));
      const r = (await row(tripId, "whatsapp", s.senderId))!;
      assert.deepEqual([r.state, r.participant_username, r.decided_by, r.display_name], ["ignored", null, "organizer", null]);
      await recordSighting(pool, tripId, "whatsapp", s.senderId, { at: new Date(Date.now() + 3 * 3_600_000), displayName: "Taxi Driver" });
      const after = (await row(tripId, "whatsapp", s.senderId))!;
      assert.deepEqual([after.state, after.display_name], ["ignored", null], "a hidden sender's name is never stored");
      assert.deepEqual(tables[1], tables[0]); assert.deepEqual(tables[2], tables[1]);
    });
    test("control: the same old state reached with the switch on throughout gives the same row", async () => {
      const off = await hiddenWhileOff(false);
      const on = await hiddenWhileOff(true);
      await threeRuns(off.tripId, readerOf(["alice", "bob"], [])); await threeRuns(on.tripId, readerOf(["alice", "bob"], []));
      const pick = async (t: string, k: string) => { const r = (await row(t, "whatsapp", k))!; return [r.state, r.participant_username, r.verified_via, r.decided_by, r.display_name]; };
      assert.deepEqual(await pick(off.tripId, off.s.senderId), await pick(on.tripId, on.s.senderId));
      assert.equal((await row(on.tripId, "whatsapp", on.s.senderId))!.state, "ignored");
    });
  });

  describe("R2-6 (changed in PR 5, review F4): a site assignment that carries no time never overrides an organizer's Release", () => {
    test("Released while off, the site still names bob: the Release STANDS, the sender is counted as a conflict, and a re-run and the dry run say the same and change nothing", async () => {
      const { tripId } = await world();
      await sw(tripId, true, "whatsapp_identity_link");
      const k = `wa_${hex()}`;
      const linkId = await link(tripId, { channel: "whatsapp", key: k, username: "alice", via: "group_membership", at: new Date(Date.now() - 86_400_000) });
      await run(tripId);
      await sw(tripId, false);
      assert.deepEqual(await releaseIdentityLink({ db: pool, site: siteFor(["alice", "bob"]) }, { tripId, linkId }), { ok: true });
      await shadowSettled();
      await sw(tripId, true);
      const reader = readerOf(["alice", "bob"], [siteSenderOf(k, "bob")]);
      const now = new Date(Date.now() + 10 * 60_000);
      const dry = await backfillTripIdentities(pool, tripId, { dryRun: true, siteReader: reader, now });
      const first = await backfillTripIdentities(pool, tripId, { dryRun: false, siteReader: reader, now });
      assert.deepEqual({ ...dry, dryRun: false }, first, "the dry run's counts are the real run's");
      const r = (await row(tripId, "whatsapp", k))!;
      // The site's list carries no time, so a claim from it would be stamped `now` and beat the organizer's OLDER Release: it is a conflict instead.
      assert.deepEqual([r.participant_username, r.decided_by, r.state], [null, "organizer", "seen"]);
      assert.ok(first.kind === "done" && first.steps.site.conflicts >= 1, "counted, never merged");
      const before = await snapshot(tripId);
      for (const i of [1, 2]) await backfillTripIdentities(pool, tripId, { dryRun: false, siteReader: reader, now: new Date(now.getTime() + i * 300_000) });
      assert.deepEqual(await snapshot(tripId), before);
    });
  });

  describe("R2-3: an 'already linked' replay mirrors the OLD link's account, never a blanket null", () => {
    const ownersNumberNamingMember = async () => {
      const { tripId, ownerId } = await world();
      await sw(tripId, true, "whatsapp_identity_link");
      const s = waSender();
      await link(tripId, { channel: "whatsapp", key: s.senderId, username: "gil", via: "dashboard_code", account: ownerId, at: new Date(Date.now() - 86_400_000), name: "Gil" });
      await run(tripId);
      return { tripId, ownerId, s };
    };
    const oldLink = async (tripId: string) => (await pool.query("SELECT verified_via, account_user_id FROM control_plane.trip_person_links WHERE trip_id = $1", [tripId])).rows[0] as { verified_via: string; account_user_id: string | null };
    test("the same number self-claims the traveller its me-connection names: the old link is untouched, and the row keeps its account", async () => {
      const { tripId, ownerId, s } = await ownersNumberNamingMember();
      const claimed = await claimWhatsAppTraveller({ db: pool, site: siteFor(["gil"]) }, { tripId, senderId: s.senderId, username: "gil", via: "group_membership", selfClaim: true });
      assert.deepEqual([claimed.ok, (claimed as { already?: boolean }).already], [true, true]);
      await shadowSettled();
      assert.equal((await oldLink(tripId)).account_user_id, ownerId);
      assert.equal((await row(tripId, "whatsapp", s.senderId))!.account_user_id, ownerId);
      const resolved = await resolveIdentity(pool, tripId, "whatsapp", s.senderId);
      assert.equal(resolved.kind === "found" && resolved.identity.role, "organizer", "as the old path (the link's account is the owner's)");
    });
    test("an organizer confirms the same traveller on it: a higher decision, still the account the old link keeps", async () => {
      const { tripId, ownerId, s } = await ownersNumberNamingMember();
      const claimed = await claimWhatsAppTraveller({ db: pool, site: siteFor(["gil"]) }, { tripId, senderId: s.senderId, username: "gil", via: "organizer_confirmed", selfClaim: false });
      assert.equal(claimed.ok, true);
      await shadowSettled();
      assert.equal((await oldLink(tripId)).account_user_id, ownerId);
      const r = (await row(tripId, "whatsapp", s.senderId))!;
      assert.deepEqual([r.decided_by, r.verified_via, r.account_user_id], ["organizer", "organizer_confirmed", ownerId]);
    });
  });

  describe("R2-4: a queued shadow task never applies a stale fact over a newer one", () => {
    /** Two pools stand for two processes: A queues the clear (its switch cache can be stale), the other runs the backfill. */
    const delayedClear = async (freshCacheInA: boolean) => {
      const poolA = testPool({ max: 4 });
      try {
        const { tripId, ownerId } = await world();
        const s = waSender(), other = waSender();
        const bindingId = await openBinding(pool, { tripId, chatId: s.chatId, platform: "whatsapp" });
        await link(tripId, { channel: "whatsapp", key: s.senderId, username: "gil", via: "dashboard_code", account: ownerId, at: new Date(Date.now() - 86_400_000), name: "Gil" });
        await run(tripId);
        const side = await pool.connect();
        await side.query("BEGIN"); await side.query("SELECT pg_advisory_xact_lock(hashtext($1))", [identityLockKey(tripId)]);
        // A's cache says ON, and a slow task of the trip (waiting on the lock) holds A's queue.
        identityShadow(poolA).set(tripId, "whatsapp", other.senderId, { username: "zed", decidedBy: "self", verifiedVia: "group_membership", at: new Date() });
        await new Promise((resolve) => setTimeout(resolve, 150));
        await sw(tripId, false);
        if (freshCacheInA) resetShadowCaches(poolA);
        const removed = await removeWhatsAppConnection(poolA, { tripId, bindingId }); // the old write, the switch off: its clear is queued in A
        assert.ok((removed as { ok?: boolean }).ok !== false);
        await new Promise((resolve) => setTimeout(resolve, 20));
        const newer = new Date();
        await link(tripId, { channel: "whatsapp", key: s.senderId, username: "bob", via: "group_membership", at: newer }); // a newer old link, still off
        await sw(tripId, true);
        const backfill = backfillTripIdentities(pool, tripId, { dryRun: false, now: new Date(Date.now() + 10 * 60_000) });
        await new Promise((resolve) => setTimeout(resolve, 150));
        await side.query("COMMIT"); side.release();
        assert.equal((await backfill).kind, "done");
        await shadowSettled();
        return { tripId, s };
      } finally { await poolA.end(); }
    };
    test("a clear queued while the switch was OFF (A's cache fresh): dropped, the backfill's newer link stands", async () => {
      const { tripId, s } = await delayedClear(true);
      const r = (await row(tripId, "whatsapp", s.senderId))!;
      assert.deepEqual([r.participant_username, r.verified_via], ["bob", "group_membership"]);
    });
    test("a clear queued in a process whose switch cache was STALE (says on): it runs, but not over a row decided after it was queued", async () => {
      const { tripId, s } = await delayedClear(false);
      const r = (await row(tripId, "whatsapp", s.senderId))!;
      assert.deepEqual([r.participant_username, r.verified_via], ["bob", "group_membership"]);
    });
    test("clearLink and setAccountLink carry the guard: a row decided after the task was queued is left alone, an older one is cleared", async () => {
      const { tripId, ownerId } = await world();
      const k = `wa_${hex()}`;
      await setIdentity(pool, tripId, "whatsapp", k, { username: "gil", decidedBy: "self", verifiedVia: "group_membership", at: min(10) });
      const { clearLink } = await import("../src/identity/write.js");
      assert.deepEqual(await clearLink(pool, tripId, "whatsapp", k, { notDecidedAfter: min(5) }), { kind: "superseded", reason: "rank" });
      assert.equal((await row(tripId, "whatsapp", k))!.participant_username, "gil");
      assert.deepEqual(await clearLink(pool, tripId, "whatsapp", k, { notDecidedAfter: min(20) }), { kind: "written", created: false });
      const { setAccountLink } = await import("../src/identity/write.js");
      assert.equal((await setAccountLink(pool, tripId, k, { accountUserId: ownerId, at: min(30) }, { notDecidedAfter: min(20) })).kind, "written");
    });
    test("a task queued while the switch is off writes nothing and says so in fixed words; one queued while it is on still runs", async () => {
      const { tripId } = await world();
      const lines: string[] = [];
      const k = `wa_${hex()}`;
      await sw(tripId, false);
      identityShadow(pool, { log: (l) => lines.push(l) }).set(tripId, "whatsapp", k, { username: "gil", decidedBy: "self", verifiedVia: "group_membership", at: new Date() });
      await shadowSettled();
      assert.equal(await row(tripId, "whatsapp", k), undefined);
      assert.ok(lines.some((l) => l.includes("identity.shadow_skipped") && l.includes("switch_off_when_queued")), lines.join("\n"));
      assert.ok(lines.every((l) => !l.includes(k) && !l.includes("gil")));
      await sw(tripId, true);
      identityShadow(pool).set(tripId, "whatsapp", k, { username: "gil", decidedBy: "self", verifiedVia: "group_membership", at: new Date() });
      await shadowSettled();
      assert.equal((await row(tripId, "whatsapp", k))!.participant_username, "gil");
    });
  });
});
