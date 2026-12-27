/**
 * The five-minute site sweep, for the new identity record (single-message-identity project, PR 5; `identity/site-follow.ts` and `presence-sweep.ts`).
 *
 *   - A SITE-ONLY ASSIGNMENT (an organizer assigns a sender on the site's Photo senders page; the control plane has no row) becomes an identity row
 *     `site_assignment` / `site`, by the PR 4 backfill's own plan: the roster must vouch, a removed member does not come back (a password-only one
 *     included), one traveller is never given to two senders, a disagreement with a link here is not merged. Behind `single_identity`.
 *   - The site's mirror is pushed as repair, for the switch-on trips only.
 *   - SWITCH OFF: no read of the table, no backfill, no push; the old follow is exactly as it was.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type pg from "pg";
import { setFeatureSwitch } from "../src/feature-switches.js";
import type { SiteReader } from "../src/identity/backfill.js";
import type { MirrorPut, MirrorRow, MirrorSite } from "../src/identity/mirror.js";
import { resetShadowCaches, shadowSettled } from "../src/identity/shadow.js";
import { SITE_ASSIGNMENT_RETRY_MS, followIdentityForTrip, siteAssignmentCandidates, type SiteFollowMemory } from "../src/identity/site-follow.js";
import { removeMember } from "../src/member-removal.js";
import type { SenderSite, SiteSender, SiteSenderRead } from "../src/relay/whatsapp/identity-claim.js";
import { sweepWhatsAppPresence } from "../src/relay/whatsapp/presence-sweep.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { freshDatabase, mkMember, mkTrip, mkUser } from "./support/whatsapp-fixture.js";

const SKIP = !testDatabaseUrl();
const wa = () => `wa_${randomBytes(16).toString("hex")}`;
const ssender = (o: Partial<SiteSender> & { ref: string }): SiteSender => ({ name: null, firstSeen: null, lastSeen: null, lastPhotoAt: null, photoCount: 0, username: null, ignored: false, ...o });

describe("siteAssignmentCandidates (pure)", () => {
  const read = (senders: SiteSender[]): SiteSenderRead => ({ kind: "ok", senders });
  test("a sender the site names, that is not ignored and whose row here names nobody (or is missing), is a candidate; nothing else is", () => {
    const [a, b, c, d, e] = [wa(), wa(), wa(), wa(), wa()];
    const got = siteAssignmentCandidates(read([
      ssender({ ref: a, username: "noa" }), ssender({ ref: b, username: "gil" }), ssender({ ref: c, username: "ofer" }), ssender({ ref: d, ignored: true, username: "x" }), ssender({ ref: e }),
    ]), [
      { sender_key: b, participant_username: "gil", state: "seen" }, // already named here
      { sender_key: c, participant_username: null, state: "seen" }, // undecided here: a candidate
    ]);
    assert.deepEqual(got, [{ ref: a, username: "noa" }, { ref: c, username: "ofer" }]);
    assert.deepEqual(siteAssignmentCandidates({ kind: "unreachable" }, []), []);
    // F4: an organizer's Release (a row with no name, decided by an organizer) is not something the timeless site assignment may override.
    assert.deepEqual(siteAssignmentCandidates(read([ssender({ ref: a, username: "noa" })]), [{ sender_key: a, participant_username: null, state: "seen", decided_by: "organizer" }]), [], "an organizer's Release is not a candidate");
    assert.deepEqual(siteAssignmentCandidates(read([ssender({ ref: a, username: "noa" })]), [{ sender_key: a, participant_username: null, state: "ignored" }]), [], "an ignored row here is not touched");
  });
});

describe("the site sweep for the identity record (database)", { skip: SKIP }, () => {
  let pool: pg.Pool;
  before(async () => { pool = await freshDatabase(); });
  after(async () => { await pool?.end(); });

  const enable = async (tripId: string, name: string, on = true) => {
    assert.ok((await setFeatureSwitch(pool, { switch: name, enabled: on, scope: "trip", trip: tripId, live: true, by: "test" })).ok);
    resetShadowCaches(pool);
  };
  const world = async (o: { identity?: boolean; link?: boolean } = {}) => {
    const tripId = await mkTrip(pool);
    const ownerId = await mkUser(pool, "Dana Owner");
    await mkMember(pool, tripId, ownerId, "owner");
    if (o.identity !== false) await enable(tripId, "single_identity");
    if (o.link !== false) await enable(tripId, "whatsapp_identity_link");
    return { tripId, ownerId };
  };
  const readerOf = (o: { roster?: Array<[string, string]> | null; senders: SiteSender[] }): SiteReader => ({
    roster: async () => (o.roster === null ? null : (o.roster ?? [["noa", "Noa"], ["gil", "Gil"], ["ofer", "Ofer"]]).map(([username, name]) => ({ username, name }))),
    senders: async () => ({ kind: "ok", senders: o.senders }),
    telegramIds: async () => [],
  });
  const row = async (tripId: string, key: string) =>
    (await pool.query("SELECT * FROM control_plane.trip_identities WHERE trip_id = $1 AND channel = 'whatsapp' AND sender_key = $2", [tripId, key])).rows[0] as Record<string, any> | undefined;
  const count = async (tripId: string) => Number((await pool.query("SELECT count(*) FROM control_plane.trip_identities WHERE trip_id = $1", [tripId])).rows[0].count);
  const mirrorRec = () => { const calls: Array<readonly MirrorRow[]> = []; const trips: string[] = []; const site: MirrorSite = { put: async (t, rows) => { trips.push(t); calls.push([...rows]); return { kind: "ok", stored: rows.length, refused: 0 } as MirrorPut; } }; return { site, calls, trips }; };
  const memory = (): SiteFollowMemory => new Map();

  test("a SITE-ONLY assignment becomes an identity row (site_assignment, decided by the site); a second round changes nothing", async () => {
    const { tripId } = await world();
    const k = wa();
    const senders = [ssender({ ref: k, username: "noa", firstSeen: "2026-12-01T10:00:00.000Z", lastSeen: "2026-12-04T10:00:00.000Z" })];
    const m = memory();
    const first = await followIdentityForTrip(pool, tripId, { kind: "ok", senders }, { siteReader: readerOf({ senders }), memory: m });
    assert.equal(first.assignments, "ran");
    const r = (await row(tripId, k))!;
    assert.deepEqual([r.participant_username, r.verified_via, r.decided_by, r.state], ["noa", "site_assignment", "site", "seen"]);
    const again = await followIdentityForTrip(pool, tripId, { kind: "ok", senders }, { siteReader: readerOf({ senders }), memory: m });
    assert.equal(again.assignments, "none", "the row now names the traveller: nothing to make");
    assert.equal(await count(tripId), 1);
  });

  test("SWITCH OFF: nothing is read or written, the backfill is never called and nothing is pushed (the whatsapp link switch alone changes nothing here)", async () => {
    const { tripId } = await world({ identity: false });
    const k = wa();
    const senders = [ssender({ ref: k, username: "noa" })];
    let backfills = 0;
    const { site, calls } = mirrorRec();
    const result = await followIdentityForTrip(pool, tripId, { kind: "ok", senders }, {
      siteReader: readerOf({ senders }), mirror: site, memory: memory(), backfill: (async () => { backfills += 1; return { kind: "disabled", dryRun: false }; }) as never,
    });
    assert.deepEqual(result, { assignments: "disabled", mirror: "disabled" });
    assert.equal(backfills, 0);
    assert.equal(await count(tripId), 0);
    assert.deepEqual(calls, []);
  });

  test("a traveller the site's ROSTER does not list is not made (the name must be vouched for); an unreadable roster vouches for nobody", async () => {
    const { tripId } = await world();
    const [a, b] = [wa(), wa()];
    const senders = [ssender({ ref: a, username: "ghost" }), ssender({ ref: b, username: "noa" })];
    await followIdentityForTrip(pool, tripId, { kind: "ok", senders }, { siteReader: readerOf({ senders }), memory: memory() });
    assert.equal((await row(tripId, a))?.participant_username ?? null, null);
    assert.equal((await row(tripId, b))!.participant_username, "noa");
    const other = await world();
    const c = wa();
    const sc = [ssender({ ref: c, username: "noa" })];
    await followIdentityForTrip(pool, other.tripId, { kind: "ok", senders: sc }, { siteReader: readerOf({ senders: sc, roster: null }), memory: memory() });
    assert.equal((await row(other.tripId, c))?.participant_username ?? null, null, "with the roster unreadable nobody is named from the site");
  });

  test("a member REMOVED here (an invite, and one who had only a trip password) is not re-created from the site's stale assignment", async () => {
    const { tripId, ownerId } = await world();
    const invited = await mkUser(pool, "Invited"); await mkMember(pool, tripId, invited, "member");
    await pool.query(
      `INSERT INTO control_plane.site_invites (id, trip_id, created_by, intended_display_name, runtime_username, token_digest, state, expires_at, redeemed_by, redeemed_at)
       VALUES ('invite_' || substr(md5(random()::text), 1, 16), $1, $2, 'Gil', 'gil', 'sha256:' || md5(random()::text) || md5(random()::text), 'redeemed', now() + interval '1 day', $3, now())`,
      [tripId, ownerId, invited],
    );
    const pwd = await mkUser(pool, "Pass Word"); await mkMember(pool, tripId, pwd, "member");
    await pool.query("INSERT INTO control_plane.web_password_credentials (user_id, trip_id, runtime_username, password_hash) VALUES ($1, $2, 'ofer', $3)", [pwd, tripId, "h".repeat(40)]);
    assert.equal((await removeMember(pool, { tripId, actorUserId: ownerId, targetUserId: invited })).ok, true);
    assert.equal((await removeMember(pool, { tripId, actorUserId: ownerId, targetUserId: pwd })).ok, true);
    const [a, b] = [wa(), wa()];
    const senders = [ssender({ ref: a, username: "gil" }), ssender({ ref: b, username: "ofer" })];
    // The site's roster still lists both: the control plane never told it.
    await followIdentityForTrip(pool, tripId, { kind: "ok", senders }, { siteReader: readerOf({ senders }), memory: memory() });
    assert.equal((await row(tripId, a))?.participant_username ?? null, null);
    assert.equal((await row(tripId, b))?.participant_username ?? null, null);
  });

  test("one traveller on two senders is given to neither, and the same candidate set is not tried again for an hour (a contested sender stays undecided by design)", async () => {
    const { tripId } = await world();
    const [a, b] = [wa(), wa()];
    const senders = [ssender({ ref: a, username: "noa" }), ssender({ ref: b, username: "noa" })];
    const m = memory();
    let t = 5_000_000;
    let runs = 0;
    const counting = async (...args: Parameters<typeof import("../src/identity/backfill.js").backfillTripIdentities>) => {
      runs += 1;
      return (await import("../src/identity/backfill.js")).backfillTripIdentities(...args);
    };
    const deps = { siteReader: readerOf({ senders }), memory: m, now: () => t, backfill: counting as never };
    assert.equal((await followIdentityForTrip(pool, tripId, { kind: "ok", senders }, deps)).assignments, "ran");
    assert.equal((await row(tripId, a))?.participant_username ?? null, null);
    assert.equal((await row(tripId, b))?.participant_username ?? null, null);
    t += 5 * 60_000;
    assert.equal((await followIdentityForTrip(pool, tripId, { kind: "ok", senders }, deps)).assignments, "known");
    assert.equal(runs, 1, "not run again inside the hour");
    t += SITE_ASSIGNMENT_RETRY_MS;
    assert.equal((await followIdentityForTrip(pool, tripId, { kind: "ok", senders }, deps)).assignments, "ran");
    assert.equal(runs, 2);
  });

  test("a sender an organizer here already named differently is not overwritten by the site (the disagreement is counted, not merged)", async () => {
    const { tripId } = await world();
    const k = wa();
    await pool.query(
      `INSERT INTO control_plane.trip_identities (id, trip_id, channel, sender_key, participant_username, verified_via, decided_by, decided_at, state, first_seen_at, last_seen_at)
       VALUES ('tid_' || md5(random()::text), $1, 'whatsapp', $2, 'gil', 'organizer_confirmed', 'organizer', now(), 'seen', now(), now())`, [tripId, k]);
    const senders = [ssender({ ref: k, username: "noa" })];
    const result = await followIdentityForTrip(pool, tripId, { kind: "ok", senders }, { siteReader: readerOf({ senders }), memory: memory() });
    assert.equal(result.assignments, "none", "the row names someone: not a site-only assignment");
    assert.equal((await row(tripId, k))!.participant_username, "gil");
  });

  test("a backfill that throws is one fixed line and a retry next round; the mirror still goes", async () => {
    const { tripId } = await world();
    const k = wa();
    const senders = [ssender({ ref: k, username: "noa" })];
    const lines: string[] = [];
    const { site, calls } = mirrorRec();
    const m = memory();
    const deps = { siteReader: readerOf({ senders }), mirror: site, memory: m, log: (l: string) => lines.push(l), backfill: (async () => { throw Object.assign(new Error(`boom ${k} noa`), { code: "57014" }); }) as never };
    const result = await followIdentityForTrip(pool, tripId, { kind: "ok", senders }, deps);
    assert.equal(result.mirror, "pushed");
    assert.equal(calls.length, 1);
    assert.equal(m.has(tripId), false, "nothing remembered: the next round tries again");
    const text = lines.join("\n");
    assert.ok(text.includes("identity.site_assignment_failed") && text.includes("57014"));
    for (const secret of [k, "noa", tripId, "boom"]) assert.ok(!text.includes(secret));
  });

  test("THE SWEEP: a trip whose only fact is a site-only assignment is swept (it was never listed before), the old follow is as it was for a trip with the switch off, and the mirror is pushed for the switch-on trip only", async () => {
    const on = await world();
    const off = await world({ identity: false });
    const k = wa(), k2 = wa();
    const sendersOf: Record<string, SiteSender[]> = { [on.tripId]: [ssender({ ref: k, username: "noa" })], [off.tripId]: [ssender({ ref: k2, username: "noa" })] };
    const asked: string[] = [];
    const site: SenderSite = {
      roster: async () => null, assign: async () => ({ kind: "unavailable" }), unassign: async () => ({ kind: "unavailable" }),
      senders: async (tripId) => { asked.push(tripId); return { kind: "ok", senders: sendersOf[tripId] ?? [] }; },
    };
    const { site: mirror, calls, trips } = mirrorRec();
    const round = await sweepWhatsAppPresence({ db: pool, site, identity: { siteReader: readerOf({ senders: sendersOf[on.tripId]! }), mirror, memory: memory() } }, { purge: false, site: true });
    await shadowSettled();
    assert.equal((await row(on.tripId, k))!.participant_username, "noa", "made by the sweep");
    assert.equal(await count(off.tripId), 0, "the switch-off trip: nothing of the new table");
    // (Every trip in this database with the switch on is pushed; the switch-off trip is not.)
    assert.ok(trips.includes(on.tripId) && !trips.includes(off.tripId), "the switch-on trip's mirror is pushed, the switch-off trip's is not");
    assert.ok(calls[trips.indexOf(on.tripId)]!.some((r) => r.senderKey === k && r.username === "noa"));
    assert.equal(round.followed, 0, "the old rule lists nothing here (no link, no hidden row): the old follow is exactly as it was");
    assert.ok(!asked.includes(off.tripId), "a trip with neither the identity nor a link to follow is not asked (the old rule)");
  });

  test("F2: the identity part is apart from the old follow: when its trip list throws, the old WhatsApp follow still runs for every trip it lists, and the failure is one fixed line of its own", async () => {
    const { tripId } = await world({ identity: true, link: true });
    await pool.query("UPDATE control_plane.trips SET slug = 'retired-' || slug WHERE id <> $1 AND slug NOT LIKE 'retired-%'", [tripId]);
    await pool.query(
      `INSERT INTO control_plane.trip_person_links (id, trip_id, telegram_user_id, participant_username, display_name, role, verified_via, platform)
       VALUES ('tpl_' || md5(random()::text), $1, $2, 'noa', 'noa', 'participant', 'group_membership', 'whatsapp')`, [tripId, wa()]);
    const asked: string[] = [];
    const site: SenderSite = { roster: async () => null, assign: async () => ({ kind: "unavailable" }), unassign: async () => ({ kind: "unavailable" }), senders: async (t) => { asked.push(t); return { kind: "ok", senders: [] }; } };
    const lines: string[] = [];
    const failing = new Proxy(pool, {
      get(target, prop) {
        if (prop === "query") return (sql: unknown, ...rest: unknown[]) => {
          if (typeof sql === "string" && sql.includes("IS TRUE")) throw Object.assign(new Error("list failed"), { code: "57014" });
          return (target.query as (...a: unknown[]) => unknown)(sql, ...rest);
        };
        const value = (target as unknown as Record<string | symbol, unknown>)[prop];
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    }) as pg.Pool;
    const { site: mirror, calls } = mirrorRec();
    const round = await sweepWhatsAppPresence({ db: failing, site, log: (l: string) => lines.push(l), identity: { siteReader: readerOf({ senders: [] }), mirror, memory: memory() } } as never, { purge: false, site: true });
    assert.equal(round.followed, 1, "the old follow ran for the trip it lists");
    assert.deepEqual(asked, [tripId]);
    const text = lines.join("\n");
    assert.ok(text.includes("identity.site_follow_failed") && text.includes('"stage":"list"'), text);
    assert.ok(!text.includes("whatsapp.site_follow_failed"), "the old follow did not fail");
    assert.deepEqual(calls, [], "and the identity part did nothing");
    // The same trip with the identity part not wired at all is the same old round (the switch-off path costs one list read and nothing else).
    asked.length = 0;
    const plain = await sweepWhatsAppPresence({ db: pool, site }, { purge: false, site: true });
    assert.equal(plain.followed, 1);
    assert.deepEqual(asked, [tripId]);
    await pool.query("DELETE FROM control_plane.trip_person_links WHERE trip_id = $1", [tripId]); // later tests read "nothing to follow" from this database
  });

  test("with no identity part wired the sweep is exactly the old one: no table read, no site call beyond the old list", async () => {
    const { tripId } = await world();
    const k = wa();
    const senders = [ssender({ ref: k, username: "noa" })];
    let asked = 0;
    const site: SenderSite = { roster: async () => null, assign: async () => ({ kind: "unavailable" }), unassign: async () => ({ kind: "unavailable" }), senders: async () => { asked += 1; return { kind: "ok", senders }; } };
    await sweepWhatsAppPresence({ db: pool, site }, { purge: false, site: true });
    await shadowSettled();
    assert.equal(asked, 0, "not listed by the old rule (no link, no hidden row), and the new part is not wired");
    assert.equal((await row(tripId, k)), undefined);
  });
});
