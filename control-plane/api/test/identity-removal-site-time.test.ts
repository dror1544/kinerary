/**
 * Single-message-identity PR 6a, the two prerequisites from the PR 5 review.
 *
 * R2-1  An organizer's assignment made on the SITE after an organizer Release here never took effect, because the site's senders list carried no time.
 *       It now serves `assignedAt`; the control plane's site follow and backfill let a strictly LATER site decision beat the Release, and keep the Release
 *       against an older one, against one with no time (a site from before the field) and against an equal one.
 * R2-2  A member is removed; a DIFFERENT person redeems a new invite for the same username; the removed person's WhatsApp number, still mapped to that
 *       username on the site, must not become that person. `removeMember` leaves a nameless organizer-decided row for each Telegram / WhatsApp sender, and
 *       the site follow and the backfill refuse a site mapping that is not later than the removal of its username (unless the very account that was removed
 *       holds the name again).
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type pg from "pg";
import { setFeatureSwitch } from "../src/feature-switches.js";
import { backfillTripIdentities, type SiteReader } from "../src/identity/backfill.js";
import { removedAccountOf, siteNameStands, type RemovalFacts } from "../src/identity/removal.js";
import { resolveIdentity } from "../src/identity/resolve.js";
import { resetShadowCaches } from "../src/identity/shadow.js";
import { followIdentityForTrip, siteAssignmentCandidates, type SiteFollowMemory } from "../src/identity/site-follow.js";
import { recordSighting, setIdentity } from "../src/identity/write.js";
import { removeMember } from "../src/member-removal.js";
import type { SiteSender } from "../src/relay/whatsapp/identity-claim.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { freshDatabase, mkMember, mkTrip, mkUser } from "./support/whatsapp-fixture.js";

const SKIP = !testDatabaseUrl();
const wa = () => `wa_${randomBytes(16).toString("hex")}`;
const hex = (n: number) => randomBytes(n).toString("hex");
const ssender = (o: Partial<SiteSender> & { ref: string }): SiteSender => ({ name: null, firstSeen: null, lastSeen: null, lastPhotoAt: null, photoCount: 0, username: null, ignored: false, ...o });
const iso = (ms: number) => new Date(ms).toISOString();

describe("siteNameStands (pure)", () => {
  const T = Date.parse("2026-12-10T10:00:00.000Z");
  /** `removedBy`: account -> when it first redeemed the name (default: a week before the removal). */
  const facts = (holder?: string, removedBy: string[] = [], joined: number | null = T - 7 * 86400e3): RemovalFacts => ({
    removedAt: new Map([["noa", new Date(T)]]),
    removedBy: new Map(removedBy.length ? [["noa", new Map(removedBy.map((account) => [account, joined === null ? null : new Date(joined)] as const))]] : []),
    holders: new Map(holder ? [["noa", holder]] : []),
  });
  test("no removal record: it stands; a removal: only a strictly later site decision, or the very account holding the name again", () => {
    assert.equal(siteNameStands("gil", null, facts()), true, "no record for the name");
    assert.equal(siteNameStands("noa", iso(T + 1), facts()), true, "later");
    assert.equal(siteNameStands("noa", iso(T), facts()), false, "equal is not later");
    assert.equal(siteNameStands("noa", iso(T - 1), facts()), false, "older");
    assert.equal(siteNameStands("noa", null, facts()), false, "no time (an older site): fail safe");
    assert.equal(siteNameStands("noa", "not a time", facts()), false, "unreadable time");
    assert.equal(siteNameStands("noa", iso(T - 1), facts("user_a"), "user_a"), true, "the removed account holds the name again");
    assert.equal(siteNameStands("noa", iso(T - 1), facts("user_b"), "user_a"), false, "somebody else holds it");
    assert.equal(siteNameStands("noa", iso(T - 1), facts(), "user_a"), false, "nobody holds it");
    assert.equal(siteNameStands("noa", iso(T - 1), facts("user_a", ["user_a"])), true, "no row of its own, but a trace names the removed account and that account holds the name again");
    assert.equal(siteNameStands("noa", iso(T - 1), facts("user_b", ["user_a"])), false, "a trace names another account");
    // Round 2 (B1): the trace is about the NAME; it points at the number's owner only when it can point at nobody else.
    assert.equal(siteNameStands("noa", iso(T - 1), facts("user_b", ["user_a", "user_b"])), false, "two removed accounts held the name: the number may be either's");
    assert.equal(siteNameStands("noa", iso(T - 1), facts("user_a", ["user_a", "user_b"])), false, "even for one of them");
    assert.equal(siteNameStands("noa", iso(T - 1), facts("user_a", ["user_a"], T - 1)), false, "the site's mapping is not later than the account joined: not known to be its number");
    assert.equal(siteNameStands("noa", iso(T - 1), facts("user_a", ["user_a"], T - 2)), true, "the mapping is later than it joined");
    assert.equal(siteNameStands("noa", iso(T - 1), facts("user_a", ["user_a"], null)), false, "when it joined is not known: refused");
    assert.equal(siteNameStands("noa", iso(T - 1), facts("user_a", ["user_a"], T - 1), "user_a"), true, "a row of the account's OWN (the removal's, kept its account) needs no such evidence");
    assert.equal(removedAccountOf("noa", iso(T - 1), facts("user_a", ["user_a"], T - 2)), "user_a");
    assert.equal(removedAccountOf("noa", iso(T - 1), facts("user_a", ["user_a", "user_b"])), null);
    assert.equal(removedAccountOf("noa", iso(T - 1), facts()), null, "a name with only the record (no account), e.g. a trip password's removal: nobody to name");
  });
  test("siteAssignmentCandidates: a later site decision beats an organizer's Release; an older, an equal and a timeless one do not", () => {
    const k = wa();
    const read = (assignedAt: string | null) => ({ kind: "ok" as const, senders: [ssender({ ref: k, username: "noa", assignedAt })] });
    const release = [{ sender_key: k, participant_username: null, state: "seen", decided_by: "organizer", decided_at: new Date(T) }];
    assert.deepEqual(siteAssignmentCandidates(read(iso(T + 1000)), release), [{ ref: k, username: "noa" }]);
    for (const at of [iso(T - 1000), iso(T), null]) assert.deepEqual(siteAssignmentCandidates(read(at), release), [], String(at));
    // The old shape of a row (no decided_at) is still the old answer.
    assert.deepEqual(siteAssignmentCandidates(read(iso(T + 1000)), [{ sender_key: k, participant_username: null, state: "seen", decided_by: "organizer" }]), []);
  });
});

describe("R2-1 and R2-2 (database)", { skip: SKIP }, () => {
  let pool: pg.Pool;
  before(async () => { pool = await freshDatabase(); });
  after(async () => { await pool?.end(); });

  const enable = async (tripId: string, name: string) => {
    assert.ok((await setFeatureSwitch(pool, { switch: name, enabled: true, scope: "trip", trip: tripId, live: true, by: "test" })).ok);
    resetShadowCaches(pool);
  };
  const world = async () => {
    const tripId = await mkTrip(pool);
    const ownerId = await mkUser(pool, "Dana Owner");
    await mkMember(pool, tripId, ownerId, "owner");
    await enable(tripId, "single_identity");
    await enable(tripId, "whatsapp_identity_link");
    return { tripId, ownerId };
  };
  const readerOf = (senders: SiteSender[], roster: Array<[string, string]> = [["noa", "Noa"], ["gil", "Gil"]]): SiteReader => ({
    roster: async () => roster.map(([username, name]) => ({ username, name })),
    senders: async () => ({ kind: "ok", senders }),
    telegramIds: async () => [],
  });
  const row = async (tripId: string, key: string) =>
    (await pool.query("SELECT * FROM control_plane.trip_identities WHERE trip_id = $1 AND channel = 'whatsapp' AND sender_key = $2", [tripId, key])).rows[0] as Record<string, any> | undefined;
  const follow = (tripId: string, senders: SiteSender[], memory: SiteFollowMemory = new Map(), roster?: Array<[string, string]>) =>
    followIdentityForTrip(pool, tripId, { kind: "ok", senders }, { siteReader: readerOf(senders, roster), memory });
  const redeem = async (tripId: string, createdBy: string, username: string, by: string) => pool.query(
    `INSERT INTO control_plane.site_invites (id, trip_id, created_by, intended_display_name, runtime_username, token_digest, state, expires_at, redeemed_by, redeemed_at)
     VALUES ($1, $2, $3, 'x', $4, $5, 'redeemed', now() + interval '1 day', $6, now())`, [`invite_${hex(10)}`, tripId, createdBy, username, `sha256:${hex(32)}`, by]);
  const who = async (tripId: string, key: string) => {
    const r = await resolveIdentity(pool, tripId, "whatsapp", key);
    return r.kind === "found" ? r.identity.username : r.kind === "none" ? "none" : r.kind;
  };

  describe("R2-1: the site's own time decides between a Release here and a later decision there", () => {
    const release = async (tripId: string, k: string, at: number) => {
      assert.equal((await setIdentity(pool, tripId, "whatsapp", k, { username: "noa", decidedBy: "organizer", verifiedVia: "organizer_confirmed", at: new Date(at - 3600e3) })).kind, "written");
      assert.equal((await setIdentity(pool, tripId, "whatsapp", k, { username: null, decidedBy: "organizer", at: new Date(at) })).kind, "written");
    };
    test("a site assignment made AFTER the Release takes effect (through the sweep's follow), dated by the site's own time; a re-run changes nothing", async () => {
      const { tripId } = await world();
      const k = wa();
      const releasedAt = Date.now() - 2 * 3600e3;
      await release(tripId, k, releasedAt);
      const senders = [ssender({ ref: k, username: "gil", assignedAt: iso(releasedAt + 3600e3) })];
      const memory: SiteFollowMemory = new Map();
      assert.equal((await follow(tripId, senders, memory)).assignments, "ran");
      const r = (await row(tripId, k))!;
      assert.deepEqual([r.participant_username, r.verified_via, r.decided_by], ["gil", "site_assignment", "site"]);
      assert.equal(new Date(r.decided_at).toISOString(), iso(releasedAt + 3600e3), "dated by the site, not by the run");
      assert.equal(await who(tripId, k), "gil");
      assert.equal((await follow(tripId, senders, memory)).assignments, "none");
    });
    test("an assignment OLDER than the Release, one made at the same instant and one with NO time (an older site) leave the Release standing", async () => {
      for (const assignedAt of [-3600e3, 0, null] as const) {
        const { tripId } = await world();
        const k = wa();
        const releasedAt = Date.now() - 2 * 3600e3;
        await release(tripId, k, releasedAt);
        const senders = [ssender({ ref: k, username: "gil", assignedAt: assignedAt === null ? null : iso(releasedAt + assignedAt) })];
        await follow(tripId, senders);
        // The hourly backfill too (the sweep's own gate is not the only road in).
        await backfillTripIdentities(pool, tripId, { dryRun: false, siteReader: readerOf(senders) });
        const r = (await row(tripId, k))!;
        assert.deepEqual([r.participant_username, r.decided_by], [null, "organizer"], `assignedAt offset ${assignedAt}`);
      }
    });
    test("the same number named for the same traveller AGAIN with a newer time is a new fact: the sweep tries it inside the hour (the retry memory holds the time)", async () => {
      const { tripId } = await world();
      const k = wa();
      const releasedAt = Date.now() - 4 * 3600e3;
      await release(tripId, k, releasedAt);
      const memory: SiteFollowMemory = new Map();
      // The site names the same traveller for TWO numbers, so the run contests both and leaves them as they were (and the sweep remembers it).
      const other = wa();
      const first = [ssender({ ref: k, username: "gil", assignedAt: iso(releasedAt + 1000) }), ssender({ ref: other, username: "gil" })];
      assert.equal((await follow(tripId, first, memory)).assignments, "ran");
      assert.equal((await row(tripId, k))!.participant_username, null, "contested: the Release stands");
      assert.equal((await follow(tripId, first, memory)).assignments, "known", "the same fact is not retried inside the hour");
      const later = [ssender({ ref: k, username: "gil", assignedAt: iso(releasedAt + 2000) }), ssender({ ref: other, username: "gil" })];
      assert.equal((await follow(tripId, later, memory)).assignments, "ran", "a newer time is a different fact");
    });
  });

  describe("R2-2: a removed member's number is not given to the next holder of the username", () => {
    const setup = async () => {
      const { tripId, ownerId } = await world();
      const a = await mkUser(pool, "Original Noa"); await mkMember(pool, tripId, a, "member");
      await redeem(tripId, ownerId, "noa", a);
      const k = wa();
      const mappedAt = Date.now() - 24 * 3600e3;
      // The number is Noa's: an organizer confirmed it here, and the site maps it to `noa`, dated before everything below.
      assert.equal((await setIdentity(pool, tripId, "whatsapp", k, { username: "noa", decidedBy: "organizer", verifiedVia: "organizer_confirmed", at: new Date(mappedAt), accountUserId: null })).kind, "written");
      const mapped = ssender({ ref: k, username: "noa", assignedAt: iso(mappedAt) });
      return { tripId, ownerId, a, k, mapped, mappedAt };
    };
    const newHolder = async (tripId: string, ownerId: string) => {
      const b = await mkUser(pool, "Someone Else"); await mkMember(pool, tripId, b, "member");
      await redeem(tripId, ownerId, "noa", b);
      return b;
    };

    test("removed, then a DIFFERENT person redeems a new invite for the same username: the old number resolves to nobody, through every road, and stays so", async () => {
      const { tripId, ownerId, a, k, mapped } = await setup();
      assert.equal(await who(tripId, k), "noa");
      assert.equal((await removeMember(pool, { tripId, actorUserId: ownerId, targetUserId: a })).ok, true);
      assert.equal(await who(tripId, k), null, "resolves to nobody at once (a nameless row, not a missing one)");
      const b = await newHolder(tripId, ownerId);
      const memory: SiteFollowMemory = new Map();
      for (let round = 0; round < 2; round += 1) {
        await follow(tripId, [mapped], memory);
        await backfillTripIdentities(pool, tripId, { dryRun: false, siteReader: readerOf([mapped]) });
        // A sighting of the old number does not bring a person back either.
        await recordSighting(pool, tripId, "whatsapp", k, { at: new Date() });
        assert.equal(await who(tripId, k), null, `round ${round}`);
      }
      const r = (await row(tripId, k))!;
      assert.deepEqual([r.participant_username, r.decided_by, r.state, r.account_user_id], [null, "organizer", "ignored", a], "the removal's row, with the removed account kept");
      // The new holder is not the old number's person: nothing resolves to them from that number.
      assert.notEqual(await who(tripId, k), "noa");
      assert.ok(b);
      // The mirror sent to the site names nobody for that number (the row is there, nameless).
      const { rows } = await pool.query("SELECT participant_username FROM control_plane.trip_identities WHERE trip_id = $1 AND sender_key = $2", [tripId, k]);
      assert.deepEqual(rows, [{ participant_username: null }]);
    });

    test("the number the control plane had NO row for (only the site knew it) is refused too: the site's mapping is older than the removal, and has no newer time", async () => {
      const { tripId, ownerId } = await world();
      const a = await mkUser(pool, "Original Noa"); await mkMember(pool, tripId, a, "member");
      await redeem(tripId, ownerId, "noa", a);
      const k = wa();
      const mapped = ssender({ ref: k, username: "noa", assignedAt: iso(Date.now() - 24 * 3600e3) });
      assert.equal((await removeMember(pool, { tripId, actorUserId: ownerId, targetUserId: a })).ok, true);
      await newHolder(tripId, ownerId);
      for (const senders of [[mapped], [{ ...mapped, assignedAt: null }]]) {
        await follow(tripId, senders);
        await backfillTripIdentities(pool, tripId, { dryRun: false, siteReader: readerOf(senders) });
        assert.equal((await row(tripId, k))?.participant_username ?? null, null, `assignedAt ${senders[0]!.assignedAt}`);
      }
    });

    test("an organizer who assigns that number on the site AFTER the removal (to the new holder, say) is a later decision, and stands", async () => {
      const { tripId, ownerId, a, k, mapped } = await setup();
      assert.equal((await removeMember(pool, { tripId, actorUserId: ownerId, targetUserId: a })).ok, true);
      await newHolder(tripId, ownerId);
      await follow(tripId, [mapped]);
      assert.equal(await who(tripId, k), null);
      await follow(tripId, [{ ...mapped, assignedAt: iso(Date.now() + 60_000) }]);
      assert.equal(await who(tripId, k), "noa", "a later organizer decision on the site wins over the removal");
      assert.equal((await row(tripId, k))!.decided_by, "site");
    });

    test("the SAME person invited back and redeeming the name: normal. Their own number follows the site's mapping again", async () => {
      const { tripId, ownerId, a, k, mapped } = await setup();
      assert.equal((await removeMember(pool, { tripId, actorUserId: ownerId, targetUserId: a })).ok, true);
      assert.equal(await who(tripId, k), null);
      // The same account, a fresh invite, redeemed.
      await pool.query("UPDATE control_plane.trip_memberships SET status = 'active' WHERE trip_id = $1 AND user_id = $2", [tripId, a]);
      await redeem(tripId, ownerId, "noa", a);
      await follow(tripId, [mapped]);
      assert.equal(await who(tripId, k), "noa", "the removed account holds the name again: the site's mapping stands");
      const r = (await row(tripId, k))!;
      assert.deepEqual([r.verified_via, r.decided_by, r.state, r.account_user_id], ["site_assignment", "site", "seen", null]);
    });

    test("the removal's row SURVIVES everything the old path does after it: real old links deleted by removeMember, a queued clear, two backfills with the old links gone, the sweep", async () => {
      const { tripId, ownerId, a, k, mapped } = await setup();
      const tgId = String(Math.floor(Math.random() * 1e9) + 2e9);
      for (const [platform, key, via] of [["whatsapp", k, "organizer_confirmed"], ["telegram", tgId, "interview_chat"]] as const) {
        await pool.query(
          `INSERT INTO control_plane.trip_person_links (id, trip_id, telegram_user_id, participant_username, display_name, role, verified_via, platform, account_user_id, created_at)
           VALUES ($1, $2, $3, 'noa', 'Noa', 'participant', $4, $5, NULL, now() - interval '2 days')`, [`tpl_${hex(16)}`, tripId, key, via, platform]);
      }
      await setIdentity(pool, tripId, "telegram", tgId, { username: "noa", decidedBy: "organizer", verifiedVia: "interview_chat", at: new Date(Date.now() - 2 * 86400e3) });
      assert.equal((await removeMember(pool, { tripId, actorUserId: ownerId, targetUserId: a })).ok, true);
      const { identityShadow, shadowSettled } = await import("../src/identity/shadow.js");
      identityShadow(pool).clear(tripId, "whatsapp", k);
      identityShadow(pool).clear(tripId, "telegram", tgId);
      await shadowSettled();
      await newHolder(tripId, ownerId);
      for (let round = 0; round < 2; round += 1) {
        await backfillTripIdentities(pool, tripId, { dryRun: false, siteReader: readerOf([mapped]) });
        await follow(tripId, [mapped]);
      }
      for (const [channel, key] of [["whatsapp", k], ["telegram", tgId]] as const) {
        const r = (await pool.query("SELECT participant_username, decided_by, state, verified_via FROM control_plane.trip_identities WHERE trip_id = $1 AND channel = $2 AND sender_key = $3", [tripId, channel, key])).rows[0];
        assert.deepEqual(r, { participant_username: null, decided_by: "organizer", state: "ignored", verified_via: null }, channel);
      }
    });

    test("the same account coming back and redeeming a DASHBOARD CODE from the old number lifts the removal's row; another account, a claim naming no account, an earlier decision and a Telegram group claim do not", async () => {
      const { tripId, ownerId, a, k } = await setup();
      assert.equal((await removeMember(pool, { tripId, actorUserId: ownerId, targetUserId: a })).ok, true);
      const other = await mkUser(pool, "Somebody Else"); await mkMember(pool, tripId, other, "member");
      await pool.query("UPDATE control_plane.trip_memberships SET status = 'active' WHERE trip_id = $1 AND user_id = $2", [tripId, a]);
      await redeem(tripId, ownerId, "noa", a);
      const later = new Date(Date.now() + 60_000);
      const claim = (over: Record<string, unknown>) => setIdentity(pool, tripId, "whatsapp", k, { username: "noa", decidedBy: "self", verifiedVia: "dashboard_code", at: later, ...over });
      assert.deepEqual([(await claim({ accountUserId: other })).kind], ["superseded"], "another account");
      assert.deepEqual([(await claim({})).kind], ["superseded"], "no account named");
      assert.deepEqual([(await claim({ accountUserId: a, at: new Date(Date.now() - 3600e3) })).kind], ["superseded"], "earlier than the removal");
      assert.deepEqual([(await claim({ accountUserId: a, decidedBy: "system" })).kind], ["superseded"], "below a person's own rank");
      assert.equal(await who(tripId, k), null, "nothing lifted it");
      assert.equal((await claim({ accountUserId: a })).kind, "written");
      assert.equal(await who(tripId, k), "noa");
      // Telegram: the group claim names no account, so it cannot lift the removal (an organizer's confirmation does).
      const id = String(Math.floor(Math.random() * 1e9) + 3e9);
      await setIdentity(pool, tripId, "telegram", id, { username: "noa", decidedBy: "self", verifiedVia: "group_chat_claim", at: new Date(Date.now() - 86400e3) });
      assert.equal((await removeMember(pool, { tripId, actorUserId: ownerId, targetUserId: a })).ok, true);
      await pool.query("UPDATE control_plane.trip_memberships SET status = 'active' WHERE trip_id = $1 AND user_id = $2", [tripId, a]);
      await redeem(tripId, ownerId, "noa", a);
      assert.equal((await setIdentity(pool, tripId, "telegram", id, { username: "noa", decidedBy: "self", verifiedVia: "group_chat_claim", at: new Date(Date.now() + 60_000) })).kind, "superseded");
      assert.equal((await setIdentity(pool, tripId, "telegram", id, { username: "noa", decidedBy: "organizer", verifiedVia: "interview_chat", at: new Date(Date.now() + 120_000) })).kind, "written", "an organizer's decision does");
    });

    test("a removal is still a removal for a Telegram sender: nameless, and a person's own later claim cannot undo an organizer-decided removal", async () => {
      const { tripId, ownerId } = await world();
      const a = await mkUser(pool, "Original Noa"); await mkMember(pool, tripId, a, "member");
      await redeem(tripId, ownerId, "noa", a);
      const id = String(Math.floor(Math.random() * 1e9) + 1e9);
      assert.equal((await setIdentity(pool, tripId, "telegram", id, { username: "noa", decidedBy: "self", verifiedVia: "group_chat_claim", at: new Date(Date.now() - 3600e3) })).kind, "written");
      assert.equal((await removeMember(pool, { tripId, actorUserId: ownerId, targetUserId: a })).ok, true);
      const r = await resolveIdentity(pool, tripId, "telegram", id);
      assert.equal(r.kind === "found" ? r.identity.username : "x", null);
      await newHolder(tripId, ownerId);
      const claim = await setIdentity(pool, tripId, "telegram", id, { username: "noa", decidedBy: "self", verifiedVia: "group_chat_claim", at: new Date() });
      assert.deepEqual([claim.kind, (claim as { reason?: string }).reason], ["superseded", "ignored"], "the removal is an organizer's decision, lifted only by an organizer");
    });
  });
});
