/**
 * The old write sites PR 3 left unshadowed, now shadowed (single-message-identity project, PR 4, item 4).
 *
 * Each test does a REAL old-path operation with `single_identity` on, waits for the background shadow (`shadowSettled`), and then asks the one
 * question that pins the shadow without guessing its semantics site by site: a DRY-RUN BACKFILL of the same trip must find nothing to create,
 * update or clear. The shadow and the backfill are two writers of one fact; if they agree after the operation, the operation is shadowed.
 * The old answer is asserted unchanged in each test (the old resolver is the authority).
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type pg from "pg";
import { closeIfMembershipEnded, issueChatBindingCode, redeemChatBindingCode, removeWhatsAppConnection, resolveWhatsAppPerson } from "../src/chat-binding-codes.js";
import { resolveTripPerson } from "../src/chat-router.js";
import { setFeatureSwitch } from "../src/feature-switches.js";
import { STEPS, backfillTripIdentities, reportLine, type BackfillReport } from "../src/identity/backfill.js";
import { diffIdentity, resolveIdentity } from "../src/identity/resolve.js";
import { resetShadowCaches, shadowSettled } from "../src/identity/shadow.js";
import { digestTelegramId } from "../src/identity.js";
import type { RosterPerson } from "../src/people.js";
import { GROUP_MEMBERSHIP, claimWhatsAppTraveller, type SenderSite } from "../src/relay/whatsapp/identity-claim.js";
import { revokeOrganizerLinkInTx } from "../src/telegram-mini-app.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { freshDatabase, mkMember, mkTrip, mkUser, waSender } from "./support/whatsapp-fixture.js";

const SKIP = !testDatabaseUrl();
const hex = (n = 16) => randomBytes(n).toString("hex");

describe("shadowed old write sites (database)", { skip: SKIP }, () => {
  let pool: pg.Pool;
  before(async () => { pool = await freshDatabase(); });
  after(async () => { await pool?.end(); });

  const enable = async (tripId: string) => {
    const result = await setFeatureSwitch(pool, { switch: "single_identity", enabled: true, scope: "trip", trip: tripId, live: true, by: "test" });
    assert.ok(result.ok);
    resetShadowCaches(pool);
  };
  const world = async (o: { on?: boolean } = {}) => {
    const tripId = await mkTrip(pool);
    const ownerId = await mkUser(pool, "Dana Owner");
    await mkMember(pool, tripId, ownerId, "owner");
    if (o.on !== false) await enable(tripId);
    // The trip's WhatsApp connection (a code can be issued only with it on): not part of what is under test.
    const wa = await setFeatureSwitch(pool, { switch: "whatsapp", enabled: true, scope: "trip", trip: tripId, live: true, by: "test" });
    assert.ok(wa.ok, JSON.stringify(wa));
    return { tripId, ownerId };
  };
  const account = async (tripId: string, username: string, name: string, role: "member" | "organizer" = "member") => {
    const user = await mkUser(pool, name);
    await mkMember(pool, tripId, user, role);
    await pool.query(
      `INSERT INTO control_plane.site_invites (id, trip_id, created_by, intended_display_name, runtime_username, token_digest, state, expires_at, redeemed_by, redeemed_at)
       VALUES ($1,$2,$3,$4,$5,$6,'redeemed',now()+interval '1 day',$3,now())`,
      [`invite_${hex(10)}`, tripId, user, name, username, `sha256:${hex(32)}`]);
    return user;
  };
  const redeemMe = async (tripId: string, userId: string, sender: { senderId: string; chatId: string }) => {
    const issued = await issueChatBindingCode(pool, { tripId, userId, kind: "me" });
    assert.ok(issued.ok);
    const result = await redeemChatBindingCode(pool, { text: `my code ${(issued as { code: string }).code}`, chatId: sender.chatId, senderId: sender.senderId, transportAddress: `${hex(8)}@lid` });
    assert.equal(result.ok, true, JSON.stringify(result));
    await shadowSettled();
    return result;
  };
  const row = async (tripId: string, channel: string, key: string) =>
    (await pool.query("SELECT * FROM control_plane.trip_identities WHERE trip_id = $1 AND channel = $2 AND sender_key = $3", [tripId, channel, key])).rows[0] as Record<string, any> | undefined;
  /** The pin: what a dry-run backfill would still do. */
  const pending = async (tripId: string) => {
    const report = await backfillTripIdentities(pool, tripId, { dryRun: true });
    assert.equal(report.kind, "done");
    const done = report as Extract<BackfillReport, { kind: "done" }>;
    return { text: reportLine(done), n: STEPS.reduce((sum, step) => sum + done.steps[step].created + done.steps[step].updated + done.steps[step].cleared + done.steps[step].failed + done.steps[step].conflicts, 0) };
  };

  test("a dashboard code redeemed by a member with a traveller: the new row names the traveller, holds the account, and matches the old resolver and the backfill", async () => {
    const { tripId } = await world();
    const gil = await account(tripId, "gil", "Gil");
    const s = waSender();
    await redeemMe(tripId, gil, s);
    const r = (await row(tripId, "whatsapp", s.senderId))!;
    assert.deepEqual([r.participant_username, r.verified_via, r.decided_by, r.account_user_id], ["gil", "dashboard_code", "self", gil]);
    const old = await resolveWhatsAppPerson(pool, tripId, s.senderId);
    assert.equal(diffIdentity("whatsapp", old, await resolveIdentity(pool, tripId, "whatsapp", s.senderId)).outcome, "match");
    assert.deepEqual(await pending(tripId), { text: (await pending(tripId)).text, n: 0 });
  });
  test("a dashboard code redeemed by an account with no traveller (the owner's own): a username-less account row, matching the old resolver", async () => {
    const { tripId, ownerId } = await world();
    const s = waSender();
    await redeemMe(tripId, ownerId, s);
    const r = (await row(tripId, "whatsapp", s.senderId))!;
    assert.deepEqual([r.participant_username, r.verified_via, r.decided_by, r.account_user_id], [null, "dashboard_code", null, ownerId]);
    const old = await resolveWhatsAppPerson(pool, tripId, s.senderId);
    assert.deepEqual(old, { username: "", displayName: null, role: "organizer" });
    assert.equal(diffIdentity("whatsapp", old, await resolveIdentity(pool, tripId, "whatsapp", s.senderId)).outcome, "match");
    assert.equal((await pending(tripId)).n, 0);
  });
  test("a rebind: the sender's earlier group link and the account's earlier sender are cleared, the new sender holds the link", async () => {
    const { tripId } = await world();
    const gil = await account(tripId, "gil", "Gil");
    const first = waSender(), second = waSender();
    await redeemMe(tripId, gil, first);
    assert.equal((await row(tripId, "whatsapp", first.senderId))!.participant_username, "gil");
    await redeemMe(tripId, gil, second);
    const old = (await row(tripId, "whatsapp", first.senderId))!;
    assert.deepEqual([old.participant_username, old.verified_via, old.decided_by, old.account_user_id], [null, null, null, null], "the old sender is undecided again, as with no link");
    assert.equal((await row(tripId, "whatsapp", second.senderId))!.participant_username, "gil");
    assert.equal(await resolveWhatsAppPerson(pool, tripId, first.senderId), null);
    assert.equal((await resolveIdentity(pool, tripId, "whatsapp", first.senderId)).kind === "found" && (await resolveIdentity(pool, tripId, "whatsapp", first.senderId) as any).identity.username, null);
    assert.equal((await pending(tripId)).n, 0);
  });
  test("a sender who linked from the group and then redeems a code keeps their traveller: the group claim's row becomes the account's", async () => {
    const { tripId } = await world();
    const gil = await account(tripId, "gil", "Gil");
    const s = waSender();
    const site: SenderSite = {
      roster: async () => [{ username: "gil", name: "Gil", role: "member", family: null, telegramLinked: false, lastLoginAt: null } as RosterPerson],
      senders: async () => ({ kind: "ok", senders: [] }), assign: async () => ({ kind: "ok", recredited: 0 }), unassign: async () => ({ kind: "ok", recredited: 0 }),
    };
    const claimed = await claimWhatsAppTraveller({ db: pool, site }, { tripId, senderId: s.senderId, username: "gil", via: GROUP_MEMBERSHIP, selfClaim: true });
    assert.equal(claimed.ok, true);
    await shadowSettled();
    assert.equal((await row(tripId, "whatsapp", s.senderId))!.verified_via, "group_membership");
    await redeemMe(tripId, gil, s);
    const r = (await row(tripId, "whatsapp", s.senderId))!;
    assert.deepEqual([r.participant_username, r.verified_via, r.account_user_id], ["gil", "dashboard_code", gil]);
    const left = await pending(tripId);
    assert.equal(left.n, 0, left.text);
  });
  test("a group claim passes accountUserId: null explicitly, so a stale account on the row is cleared (an omitted value would keep it and derive its role)", async () => {
    const { tripId, ownerId } = await world();
    const s = waSender();
    await pool.query(
      `INSERT INTO control_plane.trip_identities (id, trip_id, channel, sender_key, verified_via, account_user_id, state, first_seen_at, last_seen_at)
       VALUES ($1, $2, 'whatsapp', $3, 'dashboard_code', $4, 'seen', now(), now())`, [`tid_${hex()}`, tripId, s.senderId, ownerId]);
    const site: SenderSite = {
      roster: async () => [{ username: "gil", name: "Gil", role: "member", family: null, telegramLinked: false, lastLoginAt: null } as RosterPerson],
      senders: async () => ({ kind: "ok", senders: [] }), assign: async () => ({ kind: "ok", recredited: 0 }), unassign: async () => ({ kind: "ok", recredited: 0 }),
    };
    const claimed = await claimWhatsAppTraveller({ db: pool, site }, { tripId, senderId: s.senderId, username: "gil", via: GROUP_MEMBERSHIP, selfClaim: true });
    assert.equal(claimed.ok, true);
    await shadowSettled();
    const r = (await row(tripId, "whatsapp", s.senderId))!;
    assert.equal(r.account_user_id, null);
    const now = await resolveIdentity(pool, tripId, "whatsapp", s.senderId);
    assert.equal(now.kind === "found" && now.identity.role, "participant", "not the owner's");
  });
  test("the dashboard's Remove ends the person link: the sender is undecided in the new record too", async () => {
    const { tripId } = await world();
    const gil = await account(tripId, "gil", "Gil");
    const s = waSender();
    const redeemed = await redeemMe(tripId, gil, s) as { ok: true; bindingId: string };
    assert.deepEqual(await removeWhatsAppConnection(pool, { tripId, bindingId: redeemed.bindingId }), { ok: true });
    await shadowSettled();
    const r = (await row(tripId, "whatsapp", s.senderId))!;
    assert.deepEqual([r.participant_username, r.account_user_id, r.verified_via], [null, null, null]);
    assert.equal(await resolveWhatsAppPerson(pool, tripId, s.senderId), null);
    assert.equal((await pending(tripId)).n, 0);
  });
  test("a membership that ended any other way closes the chat and ends the link: the new record is undecided too", async () => {
    const { tripId } = await world();
    const gil = await account(tripId, "gil", "Gil");
    const s = waSender();
    await redeemMe(tripId, gil, s);
    await pool.query("UPDATE control_plane.trip_memberships SET status = 'revoked' WHERE trip_id = $1 AND user_id = $2", [tripId, gil]);
    assert.deepEqual(await closeIfMembershipEnded(pool, s.chatId), { closed: true });
    await shadowSettled();
    const r = (await row(tripId, "whatsapp", s.senderId))!;
    assert.deepEqual([r.participant_username, r.account_user_id], [null, null]);
    assert.equal((await pending(tripId)).n, 0);
  });
  test("with the switch OFF none of these writes the new table (zero behaviour change)", async () => {
    const { tripId } = await world({ on: false });
    const gil = await account(tripId, "gil", "Gil");
    const s = waSender();
    const redeemed = await redeemMe(tripId, gil, s) as { ok: true; bindingId: string };
    await removeWhatsAppConnection(pool, { tripId, bindingId: redeemed.bindingId });
    await shadowSettled();
    assert.equal(Number((await pool.query("SELECT count(*) FROM control_plane.trip_identities WHERE trip_id = $1", [tripId])).rows[0].count), 0);
    assert.equal(await resolveWhatsAppPerson(pool, tripId, s.senderId), null, "and the old answer is what it was");
  });
  test("the role writes of an Unlink (real revokeOrganizerLinkInTx) need no shadow: the new role is derived, and the answer follows with no identity write; the Restore direction (a fresh organizer link row, as a relink makes it, NOT the real redeem) likewise", async () => {
    const { tripId, ownerId } = await world();
    const key = String(7770001234);
    await pool.query(
      `INSERT INTO control_plane.trip_person_links (id, trip_id, telegram_user_id, participant_username, display_name, role, verified_via, platform)
       VALUES ($1, $2, $3, 'dana', 'Dana', 'organizer', 'interview_chat', 'telegram')`, [`tpl_${hex()}`, tripId, key]);
    const linkId = `tl_${hex()}`;
    await pool.query(
      `INSERT INTO control_plane.telegram_organizer_trip_links(id,user_id,trip_id,telegram_subject_digest,verified_via) VALUES ($1,$2,$3,$4,'enrollment_redemption')`,
      [linkId, ownerId, tripId, digestTelegramId(key)]);
    await backfillTripIdentities(pool, tripId, { dryRun: false });
    const before = (await pool.query("SELECT * FROM control_plane.trip_identities WHERE trip_id = $1 ORDER BY id", [tripId])).rows;
    const asked = async () => ({ old: await resolveTripPerson(pool, tripId, key), now: await resolveIdentity(pool, tripId, "telegram", key) });
    let { old, now } = await asked();
    assert.equal(now.kind === "found" && now.identity.role, "organizer");
    assert.equal(diffIdentity("telegram", old, now).outcome, "match");
    const client = await pool.connect();
    try { await client.query("BEGIN"); assert.equal(await revokeOrganizerLinkInTx(client, ownerId, linkId), true); await client.query("COMMIT"); } finally { client.release(); }
    await shadowSettled();
    ({ old, now } = await asked());
    assert.equal(old?.role, "participant", "the old path demoted the stored role");
    assert.equal(now.kind === "found" && now.identity.role, "participant");
    assert.equal(now.kind === "found" && now.identity.unlinked, true);
    assert.deepEqual(diffIdentity("telegram", old, now).kinds, [], "agreement, with no write to trip_identities at all");
    assert.deepEqual((await pool.query("SELECT * FROM control_plane.trip_identities WHERE trip_id = $1 ORDER BY id", [tripId])).rows, before, "nothing was written");
    // The Restore direction: the organizer link a relink creates, and the role UPDATE `restoreDemotedOrganizerPersonLink` does (the helper is private and
    // runs inside the token redemption, which this test does not drive: that part is NOT exercised here).
    await pool.query(
      `INSERT INTO control_plane.telegram_organizer_trip_links(id,user_id,trip_id,telegram_subject_digest,verified_via) VALUES ($1,$2,$3,$4,'enrollment_redemption')`,
      [`tl_${hex()}`, ownerId, tripId, digestTelegramId(key)]);
    await pool.query("UPDATE control_plane.trip_person_links SET role = 'organizer', demoted_from_role = NULL WHERE trip_id = $1 AND telegram_user_id = $2", [tripId, key]);
    ({ old, now } = await asked());
    assert.equal(old?.role, "organizer");
    assert.equal(now.kind === "found" && now.identity.role, "organizer");
    assert.deepEqual(diffIdentity("telegram", old, now).kinds, []);
    assert.deepEqual((await pool.query("SELECT * FROM control_plane.trip_identities WHERE trip_id = $1 ORDER BY id", [tripId])).rows, before, "still nothing was written");
  });
});
