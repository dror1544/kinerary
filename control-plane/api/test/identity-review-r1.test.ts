/**
 * Single-message-identity PR 6a, boundary review round 1 (PR #973): the defects the review found, each pinned by what it did to a number or a
 * person.
 *
 *   F1  An organizer's Unassign / move / ignore on the SITE of a number the sweep had copied from the site (`site_assignment`) was overridden for ever:
 *       nothing un-named the row, and with the read switch on the photo saver sends the row's name, so the site never consulted its own list again.
 *   F2  A removed member's number that ONLY the site knew (no row here) still credited the new holder of the name: the sweep refused to attach it, but
 *       nothing said "nobody" for that number, so the site fell back to its own list.
 *   F4  A removal older than `trip_removed_usernames` left only a revoked invite behind, which `removedUsername` (the writers) read and
 *       `readRemovalFacts` (the site follow, the backfill) did not.
 *   F5  An organizer's explicit "Not a member" over a removal's row could be lifted by the returning account, because the two looked alike.
 *   F6  The mirror pushed the raw name of a row whose account no longer holds an active membership (the resolver answers nobody for it).
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type pg from "pg";
import { setFeatureSwitch } from "../src/feature-switches.js";
import { backfillTripIdentities, type SiteReader } from "../src/identity/backfill.js";
import { readMirrorRows } from "../src/identity/mirror.js";
import { readRemovalFacts, siteNameStands } from "../src/identity/removal.js";
import { resolveIdentity } from "../src/identity/resolve.js";
import { resetShadowCaches, shadowSettled } from "../src/identity/shadow.js";
import { followIdentityForTrip, type SiteFollowMemory } from "../src/identity/site-follow.js";
import { ignoreSender, recordSighting, setIdentity } from "../src/identity/write.js";
import { removeMember } from "../src/member-removal.js";
import { syncSiteDecisions, type SiteSender } from "../src/relay/whatsapp/identity-claim.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { freshDatabase, mkMember, mkTrip, mkUser } from "./support/whatsapp-fixture.js";

const SKIP = !testDatabaseUrl();
const wa = () => `wa_${randomBytes(16).toString("hex")}`;
const hex = (n: number) => randomBytes(n).toString("hex");
const ssender = (o: Partial<SiteSender> & { ref: string }): SiteSender => ({ name: null, firstSeen: null, lastSeen: null, lastPhotoAt: null, photoCount: 0, username: null, ignored: false, assignedAt: null, ...o });
const iso = (ms: number) => new Date(ms).toISOString();

describe("boundary review round 1 (database)", { skip: SKIP }, () => {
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
  const ROSTER: Array<[string, string]> = [["noa", "Noa"], ["gil", "Gil"], ["ofer", "Ofer"]];
  const readerOf = (senders: SiteSender[], roster: Array<[string, string]> | null = ROSTER): SiteReader => ({
    roster: async () => (roster ? roster.map(([username, name]) => ({ username, name })) : null),
    senders: async () => ({ kind: "ok", senders }),
    telegramIds: async () => [],
  });
  const row = async (tripId: string, key: string) =>
    (await pool.query("SELECT * FROM control_plane.trip_identities WHERE trip_id = $1 AND channel = 'whatsapp' AND sender_key = $2", [tripId, key])).rows[0] as Record<string, any> | undefined;
  /** One sweep: the shadow follow of the site's decisions (ignore / restore), then the site assignments and the mirror. */
  const sweep = async (tripId: string, senders: SiteSender[], memory: SiteFollowMemory = new Map(), roster: Array<[string, string]> | null = ROSTER) => {
    await syncSiteDecisions(pool, { kind: "ok", senders }, tripId);
    await shadowSettled();
    return followIdentityForTrip(pool, tripId, { kind: "ok", senders }, { siteReader: readerOf(senders, roster), memory });
  };
  /** `agoMs`: when the invite was redeemed (round 2: a removed account's mapping counts as its own only if the site mapped the number AFTER it joined). */
  const redeem = async (tripId: string, createdBy: string, username: string, by: string, state = "redeemed", agoMs = 0) => pool.query(
    `INSERT INTO control_plane.site_invites (id, trip_id, created_by, intended_display_name, runtime_username, token_digest, state, expires_at, redeemed_by, redeemed_at)
     VALUES ($1, $2, $3, 'x', $4, $5, $7, now() + interval '1 day', $6, now() - ($8 || ' milliseconds')::interval)`, [`invite_${hex(10)}`, tripId, createdBy, username, `sha256:${hex(32)}`, by, state, String(agoMs)]);
  const who = async (tripId: string, key: string) => {
    const r = await resolveIdentity(pool, tripId, "whatsapp", key);
    return r.kind === "found" ? r.identity.username : r.kind === "none" ? "none" : r.kind;
  };

  describe("F1: the site's organizer changes a number the sweep copied from the site", () => {
    /** A number the site names `noa` (decided at T), copied by the first sweep: verified_via site_assignment, decided_by site. */
    const copied = async () => {
      const { tripId } = await world();
      const k = wa();
      const T = Date.now() - 3 * 3600e3;
      const memory: SiteFollowMemory = new Map();
      assert.equal((await sweep(tripId, [ssender({ ref: k, username: "noa", assignedAt: iso(T) })], memory)).assignments, "ran");
      const r = (await row(tripId, k))!;
      assert.deepEqual([r.participant_username, r.verified_via, r.decided_by], ["noa", "site_assignment", "site"]);
      return { tripId, k, T, memory };
    };

    test("UNASSIGN on the site: the next sweep un-names the row, the sender is nobody, and further sweeps and the backfill leave it so", async () => {
      const { tripId, k, T, memory } = await copied();
      const unassigned = [ssender({ ref: k, username: null, assignedAt: iso(T + 3600e3) })];
      assert.equal((await sweep(tripId, unassigned, memory)).assignments, "ran", "the change starts a run (it is not a candidate by the old reading)");
      assert.equal(await who(tripId, k), null, "nobody");
      const r = (await row(tripId, k))!;
      assert.deepEqual([r.participant_username, r.verified_via, r.decided_by, r.state], [null, null, "site", "seen"]);
      for (let i = 0; i < 2; i += 1) {
        await sweep(tripId, unassigned, memory);
        await backfillTripIdentities(pool, tripId, { dryRun: false, siteReader: readerOf(unassigned) });
        assert.equal(await who(tripId, k), null, `round ${i}`);
      }
      // The organizer assigns it again later on the site: a new fact, and it takes effect.
      await sweep(tripId, [ssender({ ref: k, username: "noa", assignedAt: iso(T + 2 * 3600e3) })], memory);
      assert.equal(await who(tripId, k), "noa");
    });

    test("MOVE on the site to another traveller: the row follows (the old traveller is free), through the sweep and through the backfill alone", async () => {
      for (const road of ["sweep", "backfill"] as const) {
        const { tripId, k, T, memory } = await copied();
        const moved = [ssender({ ref: k, username: "gil", assignedAt: iso(T + 3600e3) })];
        if (road === "sweep") assert.equal((await sweep(tripId, moved, memory)).assignments, "ran");
        else await backfillTripIdentities(pool, tripId, { dryRun: false, siteReader: readerOf(moved) });
        assert.equal(await who(tripId, k), "gil", road);
        const r = (await row(tripId, k))!;
        assert.deepEqual([r.verified_via, r.decided_by], ["site_assignment", "site"], road);
        const second = await backfillTripIdentities(pool, tripId, { dryRun: true, siteReader: readerOf(moved) });
        assert.equal(second.kind === "done" ? second.steps.site.created + second.steps.site.updated + second.steps.site.cleared : -1, 0, `${road}: a re-run changes nothing`);
      }
    });

    test("a move to a name the site's roster does not list, or one removed from the trip, releases the row; with the roster unreadable nothing is released", async () => {
      {
        const { tripId, k, T, memory } = await copied();
        await sweep(tripId, [ssender({ ref: k, username: "stranger", assignedAt: iso(T + 3600e3) })], memory);
        assert.equal(await who(tripId, k), null, "a name nobody on the roster holds is no traveller");
      }
      {
        const { tripId, k, T, memory } = await copied();
        await sweep(tripId, [ssender({ ref: k, username: "gil", assignedAt: iso(T + 3600e3) })], memory, null);
        assert.equal(await who(tripId, k), "noa", "no roster: the site's word is not trusted, and nothing is taken back on a guess");
      }
    });

    test("IGNORE on the site: the row is ignored (nobody), decided by the site", async () => {
      const { tripId, k, T, memory } = await copied();
      await sweep(tripId, [ssender({ ref: k, username: null, ignored: true, assignedAt: iso(T + 3600e3) })], memory);
      const r = (await row(tripId, k))!;
      assert.deepEqual([r.state, r.participant_username, r.decided_by], ["ignored", null, "site"]);
      assert.equal(await who(tripId, k), null);
    });

    test("a SWAP the site made in one go (two numbers exchange travellers): neither row keeps a stale name, and the next sweep gives each the right one", async () => {
      const { tripId } = await world();
      const [a, b] = [wa(), wa()];
      const T = Date.now() - 3 * 3600e3;
      const memory: SiteFollowMemory = new Map();
      await sweep(tripId, [ssender({ ref: a, username: "noa", assignedAt: iso(T) }), ssender({ ref: b, username: "gil", assignedAt: iso(T) })], memory);
      assert.deepEqual([await who(tripId, a), await who(tripId, b)], ["noa", "gil"]);
      const swapped = [ssender({ ref: a, username: "gil", assignedAt: iso(T + 3600e3) }), ssender({ ref: b, username: "noa", assignedAt: iso(T + 3600e3) })];
      await sweep(tripId, swapped, memory);
      const mid = [await who(tripId, a), await who(tripId, b)];
      assert.ok(!mid.includes("noa") || mid[0] === "gil" || mid[1] === "noa", `no number keeps the traveller the site took from it: ${JSON.stringify(mid)}`);
      assert.notDeepEqual(mid, ["noa", "gil"], "the stale names are gone");
      await sweep(tripId, swapped, memory);
      assert.deepEqual([await who(tripId, a), await who(tripId, b)], ["gil", "noa"], "the swap settles within the next round");
    });

    test("a row that is NOT the site's (a person's own dashboard-code link here) is not taken back by the site's silence or disagreement", async () => {
      const { tripId, ownerId } = await world();
      const [k1, k2] = [wa(), wa()];
      for (const [k, name, via] of [[k1, "noa", "Noa"], [k2, "gil", "Gil"]] as const) {
        const acct = await mkUser(pool, via); await mkMember(pool, tripId, acct, "member");
        await redeem(tripId, ownerId, name, acct);
        await pool.query(
          `INSERT INTO control_plane.trip_person_links (id, trip_id, telegram_user_id, participant_username, display_name, role, verified_via, platform, account_user_id, created_at)
           VALUES ($1, $2, $3, $4, $5, 'participant', 'dashboard_code', 'whatsapp', $6, now() - interval '1 day')`, [`tpl_${hex(16)}`, tripId, k, name, via, acct]);
        await setIdentity(pool, tripId, "whatsapp", k, { username: name, decidedBy: "self", verifiedVia: "dashboard_code", at: new Date(Date.now() - 86400e3), accountUserId: acct });
      }
      const senders = [ssender({ ref: k1, username: null, assignedAt: iso(Date.now()) }), ssender({ ref: k2, username: "ofer", assignedAt: iso(Date.now()) })];
      await sweep(tripId, senders);
      await backfillTripIdentities(pool, tripId, { dryRun: false, siteReader: readerOf(senders) });
      assert.deepEqual([(await row(tripId, k1))!.participant_username, (await row(tripId, k2))!.participant_username], ["noa", "gil"]);
    });
  });

  describe("F2: a removed member's number that only the site knew", () => {
    const removedWorld = async () => {
      const { tripId, ownerId } = await world();
      const a = await mkUser(pool, "Original Noa"); await mkMember(pool, tripId, a, "member");
      await redeem(tripId, ownerId, "noa", a);
      const k = wa();
      const mapped = ssender({ ref: k, username: "noa", assignedAt: iso(Date.now() - 24 * 3600e3), firstSeen: iso(Date.now() - 48 * 3600e3), lastSeen: iso(Date.now() - 30 * 3600e3) });
      assert.equal((await removeMember(pool, { tripId, actorUserId: ownerId, targetUserId: a })).ok, true);
      const b = await mkUser(pool, "Someone Else"); await mkMember(pool, tripId, b, "member");
      await redeem(tripId, ownerId, "noa", b);
      return { tripId, ownerId, a, b, k, mapped };
    };
    const removedAt = async (tripId: string) => (await pool.query("SELECT removed_at FROM control_plane.trip_removed_usernames WHERE trip_id = $1 AND runtime_username = 'noa'", [tripId])).rows[0].removed_at as Date;

    test("the sweep that refuses the mapping writes the same nameless organizer-decided row a removal leaves, dated at the removal, so the mirror carries it; a re-run changes nothing", async () => {
      const { tripId, k, mapped } = await removedWorld();
      assert.equal(await row(tripId, k), undefined, "no row to begin with: only the site knew the number");
      const memory: SiteFollowMemory = new Map();
      assert.equal((await sweep(tripId, [mapped], memory)).assignments, "ran");
      const r = (await row(tripId, k))!;
      assert.deepEqual([r.participant_username, r.verified_via, r.decided_by, r.state], [null, null, "organizer", "ignored"]);
      assert.equal(new Date(r.decided_at).getTime(), (await removedAt(tripId)).getTime(), "dated at the removal, so a site decision after it still lifts it");
      assert.equal(await who(tripId, k), null);
      const mirrored = (await readMirrorRows(pool, tripId)).filter((m) => m.senderKey === k);
      assert.deepEqual(mirrored.map((m) => [m.username, m.state, m.decidedBy]), [[null, "ignored", "organizer"]], "the site is told nobody");
      assert.equal((await sweep(tripId, [mapped], memory)).assignments, "none", "settled: nothing more to do");
      const again = await backfillTripIdentities(pool, tripId, { dryRun: true, siteReader: readerOf([mapped]) });
      assert.equal(again.kind === "done" ? again.steps.site.created + again.steps.site.updated + again.steps.presence.created + again.steps.presence.updated : -1, 0);
    });

    test("an undecided row (the number was only seen) is made the same row; a LATER decision on the site (the organizer names a person for it) lifts it", async () => {
      const { tripId, k, mapped } = await removedWorld();
      await recordSighting(pool, tripId, "whatsapp", k, { at: new Date() });
      await sweep(tripId, [mapped]);
      assert.equal((await row(tripId, k))!.state, "ignored");
      await sweep(tripId, [{ ...mapped, assignedAt: iso(Date.now() + 60_000) }]);
      assert.equal(await who(tripId, k), "noa", "a site decision after the removal stands (the organizer decided it)");
    });

    test("a number the control plane already DECIDED about (a person's own link here) is not written over by it", async () => {
      const { tripId, ownerId, k, mapped } = await removedWorld();
      const c = await mkUser(pool, "Gil"); await mkMember(pool, tripId, c, "member");
      await redeem(tripId, ownerId, "gil", c);
      await pool.query(
        `INSERT INTO control_plane.trip_person_links (id, trip_id, telegram_user_id, participant_username, display_name, role, verified_via, platform, account_user_id, created_at)
         VALUES ($1, $2, $3, 'gil', 'Gil', 'participant', 'dashboard_code', 'whatsapp', $4, now() - interval '1 day')`, [`tpl_${hex(16)}`, tripId, k, c]);
      await setIdentity(pool, tripId, "whatsapp", k, { username: "gil", decidedBy: "self", verifiedVia: "dashboard_code", at: new Date(Date.now() - 86400e3), accountUserId: c });
      await sweep(tripId, [mapped]);
      await backfillTripIdentities(pool, tripId, { dryRun: false, siteReader: readerOf([mapped]) });
      assert.equal((await row(tripId, k))!.participant_username, "gil");
    });
  });

  describe("the SAME person back (brief C), through the paths this round added", () => {
    const back = async (tripId: string, ownerId: string, a: string) => {
      await pool.query("UPDATE control_plane.trip_memberships SET status = 'active' WHERE trip_id = $1 AND user_id = $2", [tripId, a]);
      await redeem(tripId, ownerId, "noa", a);
    };
    const setup = async () => {
      const { tripId, ownerId } = await world();
      const a = await mkUser(pool, "Original Noa"); await mkMember(pool, tripId, a, "member");
      await redeem(tripId, ownerId, "noa", a, "redeemed", 72 * 3600e3); // joined three days ago, before the site's mapping (a day old in these tests)
      return { tripId, ownerId, a };
    };

    test("a WhatsApp number only the SITE knew: removed, then the same account invited back and redeemed: the site's mapping stands at once; and when a sweep ran in between (the removal's row, with the removed account), coming back lifts it", async () => {
      for (const sweepBetween of [false, true]) {
        const { tripId, ownerId, a } = await setup();
        const k = wa();
        const mapped = ssender({ ref: k, username: "noa", assignedAt: iso(Date.now() - 24 * 3600e3) });
        assert.equal((await removeMember(pool, { tripId, actorUserId: ownerId, targetUserId: a })).ok, true);
        if (sweepBetween) {
          await sweep(tripId, [mapped]);
          const r = (await row(tripId, k))!;
          assert.deepEqual([r.participant_username, r.state, r.account_user_id], [null, "ignored", a], "the removal's row carries the removed account (one trace names it)");
        }
        assert.ok([null, "none"].includes(await who(tripId, k)), "while removed: nobody");
        await back(tripId, ownerId, a);
        await sweep(tripId, [mapped]);
        assert.equal(await who(tripId, k), "noa", `the same person is back (sweep between: ${sweepBetween})`);
      }
    });

    test("a Telegram id the site maps to the name: removed, a DIFFERENT person takes the name: nobody; the SAME person back: the site's id mapping re-links their own id", async () => {
      for (const same of [false, true]) {
        const { tripId, ownerId, a } = await setup();
        const id = String(Math.floor(Math.random() * 1e9) + 4e9);
        await setIdentity(pool, tripId, "telegram", id, { username: "noa", decidedBy: "self", verifiedVia: "group_chat_claim", at: new Date(Date.now() - 86400e3) });
        assert.equal((await removeMember(pool, { tripId, actorUserId: ownerId, targetUserId: a })).ok, true);
        const holder = same ? a : await mkUser(pool, "Someone Else");
        if (!same) await mkMember(pool, tripId, holder, "member");
        if (same) await pool.query("UPDATE control_plane.trip_memberships SET status = 'active' WHERE trip_id = $1 AND user_id = $2", [tripId, a]);
        await redeem(tripId, ownerId, "noa", holder);
        const reader: SiteReader = { roster: async () => [{ username: "noa", name: "Noa" }], senders: async () => ({ kind: "ok", senders: [] }), telegramIds: async () => [{ telegramId: id, username: "noa" }] };
        await backfillTripIdentities(pool, tripId, { dryRun: false, siteReader: reader });
        const r = await resolveIdentity(pool, tripId, "telegram", id);
        assert.equal(r.kind === "found" ? r.identity.username : "x", same ? "noa" : null, same ? "the same person's own id is theirs again" : "another person's name is not the old id's");
      }
    });
  });

  describe("F4: a removal older than the removed-usernames record", () => {
    test("only a revoked invite is left behind: the follow and the backfill refuse the name as the writers do (unknown or old time: refused); a person who really holds the name again is not refused", async () => {
      const { tripId, ownerId } = await world();
      const a = await mkUser(pool, "Original Noa"), b = await mkUser(pool, "Someone Else"); await mkMember(pool, tripId, b, "member");
      await redeem(tripId, ownerId, "noa", a, "revoked");
      await redeem(tripId, ownerId, "noa", b);
      assert.equal((await pool.query("SELECT 1 FROM control_plane.trip_removed_usernames WHERE trip_id = $1", [tripId])).rowCount, 0, "no record: the seeded case");
      const facts = await readRemovalFacts(pool, tripId, ["noa", "gil"]);
      assert.equal(facts.removedAt.has("noa"), true, "derived from the revoked invite");
      assert.equal(facts.removedAt.has("gil"), false);
      assert.equal(siteNameStands("noa", iso(Date.now() - 365 * 86400e3), facts), false, "an old mapping is refused");
      const k = wa();
      const mapped = ssender({ ref: k, username: "noa", assignedAt: iso(Date.now() - 24 * 3600e3) });
      await sweep(tripId, [mapped]);
      await backfillTripIdentities(pool, tripId, { dryRun: false, siteReader: readerOf([mapped]) });
      assert.notEqual(await who(tripId, k), "noa", "the new holder is not the old number's person");
      await sweep(tripId, [{ ...mapped, assignedAt: iso(Date.now() + 60_000) }]);
      assert.equal(await who(tripId, k), "noa", "a site decision after the removal stands");
    });
    test("a redeemed invite whose account's membership is revoked is a removal with NO time: refused whatever the site says, until the removed account is the holder", async () => {
      const { tripId, ownerId } = await world();
      const a = await mkUser(pool, "Original Noa"); await mkMember(pool, tripId, a, "member", "revoked");
      await redeem(tripId, ownerId, "noa", a);
      const facts = await readRemovalFacts(pool, tripId, ["noa"]);
      assert.equal(facts.removedAt.has("noa"), true);
      assert.equal(siteNameStands("noa", iso(Date.now() + 365 * 86400e3), facts), false, "no removal time: not even a later site time can be compared; refused");
      assert.equal(facts.holders.has("noa"), false, "a removed account is not the holder of the name");
      await pool.query("UPDATE control_plane.trip_memberships SET status = 'active' WHERE trip_id = $1 AND user_id = $2", [tripId, a]);
      const back = await readRemovalFacts(pool, tripId, ["noa"]);
      assert.equal(back.removedAt.has("noa"), false, "an active membership again: not a removal any more");
    });
  });

  describe("F5: an organizer's explicit ignore is not the removal's row", () => {
    const removedNumber = async () => {
      const { tripId, ownerId } = await world();
      const a = await mkUser(pool, "Original Noa"); await mkMember(pool, tripId, a, "member");
      await redeem(tripId, ownerId, "noa", a);
      const k = wa();
      await setIdentity(pool, tripId, "whatsapp", k, { username: "noa", decidedBy: "self", verifiedVia: "dashboard_code", at: new Date(Date.now() - 86400e3), accountUserId: a });
      assert.equal((await removeMember(pool, { tripId, actorUserId: ownerId, targetUserId: a })).ok, true);
      return { tripId, ownerId, a, k };
    };
    const comeBack = async (tripId: string, ownerId: string, a: string) => {
      await pool.query("UPDATE control_plane.trip_memberships SET status = 'active' WHERE trip_id = $1 AND user_id = $2", [tripId, a]);
      await redeem(tripId, ownerId, "noa", a);
    };
    const claim = (tripId: string, k: string, a: string) => setIdentity(pool, tripId, "whatsapp", k, { username: "noa", decidedBy: "self", verifiedVia: "dashboard_code", at: new Date(Date.now() + 60_000), accountUserId: a });

    test("removal only: the returning account lifts it (as before); removal, then the organizer's explicit 'Not a member', then the same claim: it does NOT", async () => {
      const first = await removedNumber();
      await comeBack(first.tripId, first.ownerId, first.a);
      assert.equal((await claim(first.tripId, first.k, first.a)).kind, "written", "a removal's row is lifted by the returning account");

      const second = await removedNumber();
      assert.equal((await ignoreSender(pool, second.tripId, "whatsapp", second.k, { decidedBy: "organizer", at: new Date() })).kind, "written", "the explicit ignore is a decision, not a replay");
      await comeBack(second.tripId, second.ownerId, second.a);
      const out = await claim(second.tripId, second.k, second.a);
      assert.deepEqual([out.kind, (out as { reason?: string }).reason], ["superseded", "ignored"], "an organizer's ignore is lifted only by an organizer");
      assert.equal(await who(second.tripId, second.k), null);
      assert.equal((await row(second.tripId, second.k))!.state, "ignored");
      // An organizer's lift works.
      assert.equal((await setIdentity(pool, second.tripId, "whatsapp", second.k, { username: "noa", decidedBy: "organizer", verifiedVia: "organizer_confirmed", at: new Date(Date.now() + 120_000) })).kind, "written");
    });

    test("an organizer's ignore of a LINKED sender (an account on the row) is not liftable by that account's own claim either", async () => {
      const { tripId, ownerId } = await world();
      const a = await mkUser(pool, "Member"); await mkMember(pool, tripId, a, "member");
      await redeem(tripId, ownerId, "noa", a);
      const k = wa();
      await setIdentity(pool, tripId, "whatsapp", k, { username: "noa", decidedBy: "self", verifiedVia: "dashboard_code", at: new Date(Date.now() - 86400e3), accountUserId: a });
      assert.equal((await ignoreSender(pool, tripId, "whatsapp", k, { decidedBy: "organizer", at: new Date() })).kind, "written");
      const out = await claim(tripId, k, a);
      assert.deepEqual([out.kind, (out as { reason?: string }).reason], ["superseded", "ignored"]);
    });
  });

  describe("F6: the mirror says what the resolver says", () => {
    test("a row naming a traveller whose ACCOUNT has no active membership is pushed nameless (the resolver answers nobody); an active one keeps the name", async () => {
      const { tripId, ownerId } = await world();
      const a = await mkUser(pool, "A"); await mkMember(pool, tripId, a, "member");
      const b = await mkUser(pool, "B"); await mkMember(pool, tripId, b, "member");
      const [ka, kb] = [wa(), wa()];
      await setIdentity(pool, tripId, "whatsapp", ka, { username: "noa", decidedBy: "self", verifiedVia: "dashboard_code", at: new Date(Date.now() - 86400e3), accountUserId: a });
      await setIdentity(pool, tripId, "whatsapp", kb, { username: "gil", decidedBy: "self", verifiedVia: "dashboard_code", at: new Date(Date.now() - 86400e3), accountUserId: b });
      await pool.query("UPDATE control_plane.trip_memberships SET status = 'revoked' WHERE trip_id = $1 AND user_id = $2", [tripId, a]);
      assert.equal(await who(tripId, ka), null, "the resolver: removed");
      const by = Object.fromEntries((await readMirrorRows(pool, tripId)).map((m) => [m.senderKey, m]));
      assert.equal(by[ka]!.username, null, "the mirror does not name a removed account's traveller");
      assert.equal(by[ka]!.decidedBy, "self", "it is still a row the site must answer for (decided)");
      assert.equal(by[kb]!.username, "gil");
      assert.ok(ownerId);
    });

    test("a removal whose clearing FAILS is not silent: one fixed-word line with the SQLSTATE, no id; and a clearing that worked says how many rows it ended (a count, no id)", async () => {
      const { tripId, ownerId } = await world();
      const a = await mkUser(pool, "A"); await mkMember(pool, tripId, a, "member");
      await redeem(tripId, ownerId, "noa", a);
      await setIdentity(pool, tripId, "whatsapp", wa(), { username: "noa", decidedBy: "self", verifiedVia: "dashboard_code", at: new Date(Date.now() - 86400e3), accountUserId: a });
      const lines: string[] = [];
      const original = process.stderr.write.bind(process.stderr);
      (process.stderr as { write: unknown }).write = (chunk: unknown, ...rest: unknown[]) => { lines.push(String(chunk)); return (original as (...args: unknown[]) => boolean)(chunk, ...rest); };
      try {
        await pool.query("CREATE OR REPLACE FUNCTION control_plane.zz_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE = 'P0001'; END $$");
        await pool.query("CREATE TRIGGER zz_refuse BEFORE UPDATE ON control_plane.trip_identities FOR EACH ROW EXECUTE FUNCTION control_plane.zz_refuse()");
        try {
          assert.equal((await removeMember(pool, { tripId, actorUserId: ownerId, targetUserId: a })).ok, true, "the removal itself is not undone by it");
        } finally {
          await pool.query("DROP TRIGGER zz_refuse ON control_plane.trip_identities");
        }
        assert.equal(lines.filter((l) => l.includes("identity.removal_clear_failed")).length, 1, lines.join(""));
        assert.ok(!lines.join("").includes(tripId) && !lines.join("").includes(a), "no id in the line");
        const b = await mkUser(pool, "B"); await mkMember(pool, tripId, b, "member");
        await redeem(tripId, ownerId, "gil", b);
        await setIdentity(pool, tripId, "whatsapp", wa(), { username: "gil", decidedBy: "self", verifiedVia: "dashboard_code", at: new Date(Date.now() - 86400e3), accountUserId: b });
        lines.length = 0;
        assert.equal((await removeMember(pool, { tripId, actorUserId: ownerId, targetUserId: b })).ok, true);
        const ended = lines.filter((l) => l.includes("identity.removal_cleared"));
        assert.equal(ended.length, 1, lines.join(""));
        assert.match(ended[0]!, /"ended":1/);
        assert.ok(!ended[0]!.includes(tripId) && !ended[0]!.includes(b));
      } finally {
        (process.stderr as { write: unknown }).write = original;
      }
    });
  });
});
