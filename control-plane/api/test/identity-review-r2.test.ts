/**
 * Single-message-identity PR 6a, boundary review round 2 (PR #973): three defects that were left with the read switch ON, each pinned by who a number
 * resolves to (the answer the photo saver is given), the row, and a re-run that changes nothing.
 *
 *   B1  "The same person came back" was decided by the NAME. The name's holder was compared with ANY account whose removal left a trace on the name,
 *       and the tombstone the backfill writes for a number only the site knew kept "the one account in the traces", who need not own the number.
 *       X4: the number was A's; A removed, B redeemed the name, B removed, B back. X5: the same, A having only a trip password.
 *   B2  A row the PREVIOUS release copied after a removal (site_assignment, same name as the site's) was never examined again: the equal names
 *       skipped the removal test (X6).
 *   B3  The round-1 release of a site-made row overrode a standing LINK for good: the link's claim is dated at the link, older than the release, so
 *       the site's later assignment of the same person (or a move of the linked number) was never used (X1, X1c, X3). A link of a person's own (a
 *       dashboard code, X2) still outlives the site's Unassign / re-assign; an organizer's later confirmation still repairs a release (X10).
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type pg from "pg";
import { setFeatureSwitch } from "../src/feature-switches.js";
import { backfillTripIdentities, type SiteReader } from "../src/identity/backfill.js";
import { resolveIdentity } from "../src/identity/resolve.js";
import { resetShadowCaches, shadowSettled } from "../src/identity/shadow.js";
import { followIdentityForTrip, type SiteFollowMemory } from "../src/identity/site-follow.js";
import { ignoreSender, setIdentity } from "../src/identity/write.js";
import { removeMember } from "../src/member-removal.js";
import { syncSiteDecisions, type SiteSender } from "../src/relay/whatsapp/identity-claim.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { freshDatabase, mkMember, mkTrip, mkUser } from "./support/whatsapp-fixture.js";

const SKIP = !testDatabaseUrl();
const wa = () => `wa_${randomBytes(16).toString("hex")}`;
const hex = (n: number) => randomBytes(n).toString("hex");
const ssender = (o: Partial<SiteSender> & { ref: string }): SiteSender => ({ name: null, firstSeen: null, lastSeen: null, lastPhotoAt: null, photoCount: 0, username: null, ignored: false, assignedAt: null, ...o });
const iso = (ms: number) => new Date(ms).toISOString();
const H = 3600e3;

describe("boundary review round 2 (database)", { skip: SKIP }, () => {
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
  const sweep = async (tripId: string, senders: SiteSender[], memory: SiteFollowMemory = new Map(), roster: Array<[string, string]> | null = ROSTER) => {
    await syncSiteDecisions(pool, { kind: "ok", senders }, tripId);
    await shadowSettled();
    return followIdentityForTrip(pool, tripId, { kind: "ok", senders }, { siteReader: readerOf(senders, roster), memory });
  };
  const backfill = (tripId: string, senders: SiteSender[], dryRun = false) => backfillTripIdentities(pool, tripId, { dryRun, siteReader: readerOf(senders) });
  const changes = (report: Awaited<ReturnType<typeof backfill>>) =>
    report.kind === "done" ? (["created", "updated", "cleared", "conflicts"] as const).reduce((n, key) => n + (["telegramLinks", "whatsappLinks", "presence", "site"] as const).reduce((m, step) => m + report.steps[step][key], 0), 0) : -1;
  const who = async (tripId: string, key: string) => {
    const r = await resolveIdentity(pool, tripId, "whatsapp", key);
    return r.kind === "found" ? r.identity.username : r.kind === "none" ? "none" : r.kind;
  };
  /** An invite for `username` redeemed by `by` `agoMs` ago (state redeemed or revoked). */
  const redeem = async (tripId: string, createdBy: string, username: string, by: string, agoMs = 0, state = "redeemed") => pool.query(
    `INSERT INTO control_plane.site_invites (id, trip_id, created_by, intended_display_name, runtime_username, token_digest, state, expires_at, redeemed_by, redeemed_at)
     VALUES ($1, $2, $3, 'x', $4, $5, $7, now() + interval '1 day', $6, now() - ($8 || ' milliseconds')::interval)`, [`invite_${hex(10)}`, tripId, createdBy, username, `sha256:${hex(32)}`, by, state, String(agoMs)]);
  /** A traveller who joined by invite `agoMs` ago. */
  const joined = async (tripId: string, ownerId: string, name: string, username: string, agoMs: number) => {
    const a = await mkUser(pool, name); await mkMember(pool, tripId, a, "member"); await redeem(tripId, ownerId, username, a, agoMs); return a;
  };
  const remove = async (tripId: string, ownerId: string, a: string) => assert.equal((await removeMember(pool, { tripId, actorUserId: ownerId, targetUserId: a })).ok, true);
  const comeBack = async (tripId: string, ownerId: string, a: string, username: string) => {
    await pool.query("UPDATE control_plane.trip_memberships SET status = 'active' WHERE trip_id = $1 AND user_id = $2", [tripId, a]);
    await redeem(tripId, ownerId, username, a);
  };
  const link = (tripId: string, key: string, username: string, via: "organizer_confirmed" | "dashboard_code", acct: string | null, agoMs: number) => pool.query(
    `INSERT INTO control_plane.trip_person_links (id, trip_id, telegram_user_id, participant_username, display_name, role, verified_via, platform, account_user_id, created_at)
     VALUES ($1, $2, $3, $4, $4, 'participant', $5, 'whatsapp', $6, now() - ($7 || ' milliseconds')::interval)`, [`tpl_${hex(16)}`, tripId, key, username, via, acct, String(agoMs)]);

  describe("B1: the number's owner, not the name's holder", () => {
    const MAPPED = () => Date.now() - 24 * H; // the site named the number a day ago
    const mapped = (k: string) => ssender({ ref: k, username: "noa", assignedAt: iso(MAPPED()), firstSeen: iso(Date.now() - 48 * H), lastSeen: iso(Date.now() - 30 * H) });

    test("X4: A's number (only the site knows it); A removed, B takes the name, B removed, B invited back: the first sweep does not credit B's name to A's number", async () => {
      const { tripId, ownerId } = await world();
      const k = wa();
      const a = await joined(tripId, ownerId, "A", "noa", 48 * H);
      await remove(tripId, ownerId, a);
      const b = await joined(tripId, ownerId, "B", "noa", 2 * H);
      await remove(tripId, ownerId, b);
      await comeBack(tripId, ownerId, b, "noa");
      const m = mapped(k);
      const memory: SiteFollowMemory = new Map();
      for (let i = 0; i < 3; i += 1) { await sweep(tripId, [m], memory); await backfill(tripId, [m]); }
      assert.notEqual(await who(tripId, k), "noa", "B is not the person whose number this is");
      const r = await row(tripId, k);
      assert.notEqual(r?.participant_username ?? null, "noa");
      assert.equal(r?.account_user_id ?? null, null, "the tombstone names no account: two removed people held the name, so nobody is known to own the number");
      assert.equal(changes(await backfill(tripId, [m], true)), 0, "a re-run changes nothing");
    });

    test("X4c: the same with a sweep after every step stays nobody", async () => {
      const { tripId, ownerId } = await world();
      const k = wa(); const m = mapped(k);
      const memory: SiteFollowMemory = new Map();
      const a = await joined(tripId, ownerId, "A", "noa", 48 * H);
      await remove(tripId, ownerId, a); await sweep(tripId, [m], memory);
      const b = await joined(tripId, ownerId, "B", "noa", 2 * H); await sweep(tripId, [m], memory);
      await remove(tripId, ownerId, b); await sweep(tripId, [m], memory);
      await comeBack(tripId, ownerId, b, "noa"); await sweep(tripId, [m], memory); await backfill(tripId, [m]);
      assert.notEqual(await who(tripId, k), "noa");
    });

    test("X5: A had only a trip PASSWORD (a removal leaves no account on the name); B redeemed it and was removed; a sweep tombstones the number; B back does not lift it", async () => {
      const { tripId, ownerId } = await world();
      const k = wa();
      const a = await mkUser(pool, "A"); await mkMember(pool, tripId, a, "member");
      await pool.query("INSERT INTO control_plane.web_password_credentials(user_id, trip_id, runtime_username, password_hash) VALUES ($1, $2, 'noa', $3)", [a, tripId, "h".repeat(40)]);
      await remove(tripId, ownerId, a);
      const b = await joined(tripId, ownerId, "B", "noa", 2 * H);
      await remove(tripId, ownerId, b);
      const m = mapped(k);
      await sweep(tripId, [m]);
      const tomb = await row(tripId, k);
      assert.equal(tomb?.state, "ignored", "the sweep tombstones the number");
      assert.equal(tomb?.account_user_id ?? null, null, "and does not guess whose it was");
      await comeBack(tripId, ownerId, b, "noa");
      await sweep(tripId, [m]); await backfill(tripId, [m]);
      assert.notEqual(await who(tripId, k), "noa", "B returning does not lift it");
      assert.equal((await row(tripId, k))?.participant_username ?? null, null);
      // Only a decision made on the site after all this lifts it.
      await sweep(tripId, [{ ...m, assignedAt: iso(Date.now() + 60_000) }]);
      assert.equal(await who(tripId, k), "noa", "the organizer's later decision on the site stands");
    });

    test("the genuine same person back still re-attaches (the site's mapping was made while that account held the name; a sweep may or may not have run in between)", async () => {
      for (const sweepBetween of [false, true]) {
        const { tripId, ownerId } = await world();
        const k = wa(); const m = mapped(k);
        const a = await joined(tripId, ownerId, "Original Noa", "noa", 72 * H);
        await remove(tripId, ownerId, a);
        if (sweepBetween) {
          await sweep(tripId, [m]);
          const r = await row(tripId, k);
          assert.deepEqual([r?.participant_username ?? null, r?.state, r?.account_user_id], [null, "ignored", a], "the one removed account is kept: the mapping is later than it joined");
        }
        assert.notEqual(await who(tripId, k), "noa", "while removed");
        await comeBack(tripId, ownerId, a, "noa");
        await sweep(tripId, [m]); await backfill(tripId, [m]);
        assert.equal(await who(tripId, k), "noa", `the same person is back (sweep between: ${sweepBetween})`);
      }
    });

    test("a mapping that is OLDER than the removed account's own invite cannot be said to be that account's number: refused, and only a later decision lifts it (fail safe)", async () => {
      const { tripId, ownerId } = await world();
      const k = wa(); const m = mapped(k);
      const a = await joined(tripId, ownerId, "Original Noa", "noa", 2 * H); // joined AFTER the site named the number
      await remove(tripId, ownerId, a);
      await sweep(tripId, [m]);
      assert.equal((await row(tripId, k))?.account_user_id ?? null, null);
      await comeBack(tripId, ownerId, a, "noa");
      await sweep(tripId, [m]); await backfill(tripId, [m]);
      assert.notEqual(await who(tripId, k), "noa");
      await sweep(tripId, [{ ...m, assignedAt: iso(Date.now() + 60_000) }]);
      assert.equal(await who(tripId, k), "noa");
    });
  });

  describe("B2: a row the previous release copied after a removal", () => {
    test("X6: bob's number copied as site_assignment AFTER A was removed and B holds the name: the next sweep takes it back, and the number is nobody's (not B's)", async () => {
      const { tripId, ownerId } = await world();
      const k = wa();
      const a = await joined(tripId, ownerId, "A", "noa", 48 * H);
      await remove(tripId, ownerId, a);
      await joined(tripId, ownerId, "B", "noa", 2 * H);
      // What the previous release wrote: it did not know the site's old mapping was A's.
      await setIdentity(pool, tripId, "whatsapp", k, { username: "noa", decidedBy: "site", verifiedVia: "site_assignment", at: new Date(Date.now() - H) });
      assert.equal(await who(tripId, k), "noa", "the base-shaped row credits the name");
      const m = ssender({ ref: k, username: "noa", assignedAt: iso(Date.now() - 24 * H) });
      const memory: SiteFollowMemory = new Map();
      assert.equal((await sweep(tripId, [m], memory)).assignments, "ran", "the five-minute sweep starts a run for it, not only the hourly backfill");
      assert.notEqual(await who(tripId, k), "noa");
      for (let i = 0; i < 3; i += 1) { await sweep(tripId, [m], memory); await backfill(tripId, [m]); }
      assert.notEqual(await who(tripId, k), "noa");
      assert.equal((await sweep(tripId, [m], memory)).assignments, "none", "settled: no work for the sweep");
      assert.equal(changes(await backfill(tripId, [m], true)), 0, "a re-run changes nothing");
    });

    test("the same row, when the site decided AFTER the removal, is kept", async () => {
      const { tripId, ownerId } = await world();
      const k = wa();
      const a = await joined(tripId, ownerId, "A", "noa", 48 * H);
      await remove(tripId, ownerId, a);
      await joined(tripId, ownerId, "B", "noa", 2 * H);
      const m = ssender({ ref: k, username: "noa", assignedAt: iso(Date.now() + 60_000) });
      await setIdentity(pool, tripId, "whatsapp", k, { username: "noa", decidedBy: "site", verifiedVia: "site_assignment", at: new Date(Date.now() - H) });
      await sweep(tripId, [m]); await backfill(tripId, [m]);
      assert.equal(await who(tripId, k), "noa");
    });
  });

  describe("B3: the site's own decision on a number the site made, while a link stands", () => {
    const T = () => Date.now() - 6 * H;
    /** A number the site names noa, copied by the first sweep, then confirmed by the organizer on the dashboard (a link; the row stays the site's). */
    const confirmed = async (via: "organizer_confirmed" | "dashboard_code" = "organizer_confirmed") => {
      const { tripId, ownerId } = await world();
      const k = wa(); const t = T(); const memory: SiteFollowMemory = new Map();
      await sweep(tripId, [ssender({ ref: k, username: "noa", assignedAt: iso(t) })], memory);
      assert.deepEqual([(await row(tripId, k))!.verified_via, (await row(tripId, k))!.decided_by], ["site_assignment", "site"]);
      const acct = via === "dashboard_code" ? await joined(tripId, ownerId, "Noa", "noa", 72 * H) : null;
      await link(tripId, k, "noa", via, acct, 2 * H);
      return { tripId, ownerId, k, t, memory };
    };
    const settle = async (tripId: string, senders: SiteSender[], memory: SiteFollowMemory) => {
      for (let i = 0; i < 3; i += 1) { await sweep(tripId, senders, memory); await backfill(tripId, senders); }
    };

    test("X1: Unassign, then the SAME person assigned again, twice over: the site's newest word is used each time", async () => {
      const { tripId, k, t, memory } = await confirmed();
      for (const cycle of [1, 2]) {
        const un = [ssender({ ref: k, username: null, assignedAt: iso(t + cycle * 2 * H) })];
        await settle(tripId, un, memory);
        assert.equal(await who(tripId, k), null, `unassigned (cycle ${cycle})`);
        const again = [ssender({ ref: k, username: "noa", assignedAt: iso(t + cycle * 2 * H + H) })];
        await settle(tripId, again, memory);
        assert.equal(await who(tripId, k), "noa", `assigned again (cycle ${cycle})`);
        assert.equal(changes(await backfill(tripId, again, true)), 0, `a re-run changes nothing (cycle ${cycle})`);
      }
    });

    test("X1, in the same second: the re-assign carries the same time as the Unassign", async () => {
      const { tripId, k, t, memory } = await confirmed();
      const un = [ssender({ ref: k, username: null, assignedAt: iso(t + H) })];
      await settle(tripId, un, memory);
      assert.equal(await who(tripId, k), null);
      const again = [ssender({ ref: k, username: "noa", assignedAt: iso(t + H) })];
      await settle(tripId, again, memory);
      assert.equal(await who(tripId, k), "noa");
    });

    test("X1c: the row was the organizer's confirmation first, the site ignored then re-assigned it, and a second Unassign / assign follows", async () => {
      const { tripId, ownerId } = await world();
      const k = wa(); const t = T(); const memory: SiteFollowMemory = new Map();
      await setIdentity(pool, tripId, "whatsapp", k, { username: "noa", decidedBy: "organizer", verifiedVia: "organizer_confirmed", at: new Date(t - 4 * H) });
      await link(tripId, k, "noa", "organizer_confirmed", null, 5 * H);
      void ownerId;
      await ignoreSender(pool, tripId, "whatsapp", k, { decidedBy: "site", at: new Date(t) });
      const first = [ssender({ ref: k, username: "noa", assignedAt: iso(t + H) })];
      await settle(tripId, first, memory);
      assert.equal(await who(tripId, k), "noa", "assigned again after the ignore");
      const un = [ssender({ ref: k, username: null, assignedAt: iso(t + 2 * H) })];
      await settle(tripId, un, memory);
      assert.equal(await who(tripId, k), null, "the second Unassign");
      const again = [ssender({ ref: k, username: "noa", assignedAt: iso(t + 3 * H) })];
      await settle(tripId, again, memory);
      assert.equal(await who(tripId, k), "noa", "the second assign");
    });

    test("X3: the site MOVES the linked number to another traveller: the row follows the site (through the sweep, and through the backfill alone), and settles", async () => {
      for (const road of ["sweep", "backfill"] as const) {
        const { tripId, k, t, memory } = await confirmed();
        const moved = [ssender({ ref: k, username: "gil", assignedAt: iso(t + H) })];
        if (road === "sweep") await settle(tripId, moved, memory);
        else for (let i = 0; i < 3; i += 1) await backfill(tripId, moved);
        assert.equal(await who(tripId, k), "gil", road);
        assert.equal(changes(await backfill(tripId, moved, true)), 0, `${road}: a re-run changes nothing, and counts no conflict`);
      }
    });

    test("X2 (stays): a person's own dashboard-code link outlives the site's Unassign and re-assign of the number", async () => {
      const { tripId, ownerId } = await world();
      const k = wa(); const t = T(); const memory: SiteFollowMemory = new Map();
      const acct = await joined(tripId, ownerId, "Noa", "noa", 72 * H);
      await link(tripId, k, "noa", "dashboard_code", acct, 5 * H);
      await setIdentity(pool, tripId, "whatsapp", k, { username: "noa", decidedBy: "self", verifiedVia: "dashboard_code", at: new Date(t - 4 * H), accountUserId: acct });
      await settle(tripId, [ssender({ ref: k, username: null, assignedAt: iso(t) })], memory);
      assert.equal(await who(tripId, k), "noa", "the site's Unassign does not undo a person's own link");
      await settle(tripId, [ssender({ ref: k, username: "noa", assignedAt: iso(t + H) })], memory);
      assert.equal(await who(tripId, k), "noa");
      assert.deepEqual([(await row(tripId, k))!.verified_via, (await row(tripId, k))!.decided_by], ["dashboard_code", "self"]);
    });

    test("X10 (stays): after the site's release, the organizer's NEW confirmation (which also names the traveller on the site) repairs the row, and later sweeps keep it", async () => {
      const { tripId, k, t, memory } = await confirmed();
      const un = [ssender({ ref: k, username: null, assignedAt: iso(t + H) })];
      await settle(tripId, un, memory);
      assert.equal(await who(tripId, k), null);
      // The dashboard's confirm writes the site's list too (the claim PUTs the assignment), so the site now names the traveller, dated now.
      await setIdentity(pool, tripId, "whatsapp", k, { username: "noa", decidedBy: "organizer", verifiedVia: "organizer_confirmed", at: new Date() });
      assert.equal(await who(tripId, k), "noa");
      const named = [ssender({ ref: k, username: "noa", assignedAt: iso(Date.now() + 1000) })];
      await settle(tripId, named, memory);
      assert.equal(await who(tripId, k), "noa", "the later confirmation stands through the next sweeps and backfills");
      assert.equal(changes(await backfill(tripId, named, true)), 0, "a re-run changes nothing");
    });
  });
});
