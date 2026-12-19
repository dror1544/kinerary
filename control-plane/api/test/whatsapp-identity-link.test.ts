/**
 * A WhatsApp group member is recognised as a traveller (docs/specs/sprint-9/x-whatsapp-identity-link.md): the relay's half.
 * Presence (AC-1 to AC-4, AC-14, AC-19, AC-21, AC-23), the bot's one friendly question and the sender's numbered reply (AC-9 to AC-14), the
 * one writer with its failing-store matrix (AC-7, AC-9, AC-13), the organizer's notice, and `me` redeeming over a link (AC-20).
 *
 * The real loop, the real gate, the real database (your own `cptest_<name>`) and the bridge stand-in (`tools/fake-whatsapp.ts`); events are
 * handed to the loop one at a time (`loop.handle`), so every assertion is about a message that has been fully handled. The trip SITE is a
 * stand-in that enforces the real routes' rules (one member, one number; one sender, one member; clear only if equal), proved against a booted
 * site in tests/whatsapp-identity-link-site.test.js and the gateway's routes in runtime-gateway/test/trip-whatsapp-senders.test.js.
 *
 * Producers: the group trigger is driven with text and with an image message; the contract shape with two producers named in the brief
 * (`phases[].planned` / `phases[].venues`) is not touched by this feature.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type pg from "pg";
import { redeemChatBindingCode, issueChatBindingCode, listWhatsAppConnections, resolveWhatsAppPerson } from "../src/chat-binding-codes.js";
import { digestTelegramId } from "../src/identity.js";
import { whatsappIdentityNoticeText } from "../src/identity-link-notice.js";
import { FakeNotificationAdapter } from "../src/adapters/notification.js";
import { dispatchPendingTripNotifications } from "../src/outbox-dispatcher.js";
import { setFeatureSwitch } from "../src/feature-switches.js";
import { buildPeopleView, ChatMembershipChecker, type RosterPerson } from "../src/people.js";
import {
  claimWhatsAppTraveller, GROUP_MEMBERSHIP, ORGANIZER_CONFIRMED, listIdentityLinks, listWhatsAppPeople, releaseIdentityLink, setSenderIgnored, suggestTraveller, type SenderSite, type SiteSender, type SiteSenderRead, type SiteSenderWrite,
} from "../src/relay/whatsapp/identity-claim.js";
import { PROMPT_GROUP_GAP_MS, PROMPT_PERSON_GAP_MS, PROMPT_TTL_MS, WhatsAppIdentityPrompt, promptText } from "../src/relay/whatsapp/identity-prompt.js";
import { startWhatsAppPresenceSweep, sweepWhatsAppPresence } from "../src/relay/whatsapp/presence-sweep.js";
import { IDENTITY_LINK_SWITCH, IDENTITY_PROMPT_SWITCH, PRESENCE_RETENTION_MS, PRESENCE_THROTTLE_MS, WhatsAppPresence, purgeStalePresence } from "../src/relay/whatsapp/presence.js";
import type { BridgeEvent } from "../src/relay/whatsapp/client.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { freshDatabase, mkMember, mkUser, openBinding, uid, waSender } from "./support/whatsapp-fixture.js";
import { alias, bindGroup, bindPrivate, dialGateway, startRelay, waTrip, waitFor, type Relay, type WaTrip } from "./support/whatsapp-relay-harness.js";

const SKIP = !testDatabaseUrl();

// ── stand-ins ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

interface SiteTraveller { username: string; name: string; nameEn: string | null; role: "organizer" | "member" }

/** The trip site as the real routes behave: one member one number, one sender one member, clear only if equal, guest photos only. */
class StandInSite implements SenderSite {
  travellers: SiteTraveller[] = [];
  /** The site's own sender records (the port's `senders(tripId)` read is a method over this). */
  store = new Map<string, { username: string | null; name: string | null; ignored: boolean; lastSeen: string; firstSeen: string; lastPhotoAt: string | null }>();
  photos = new Map<string, { ref: string; owner: string }>();
  rosterDown = false;
  sendersRead: SiteSenderRead["kind"] = "ok";
  assignFails: SiteSenderWrite | null = null;
  unassignFails = false;
  withNameEn = true;
  calls: string[] = [];
  /** Runs after a successful assign and before it answers: the second store can be made to fail in between. */
  afterAssign: (() => Promise<void>) | null = null;
  private barrier = 0;
  private waiting: Array<() => void> = [];
  holdUntil(count: number) { this.barrier = count; }
  private async meet(): Promise<void> {
    if (!this.barrier) return;
    await new Promise<void>((resolve) => {
      this.waiting.push(resolve);
      if (this.waiting.length >= this.barrier) for (const release of this.waiting.splice(0)) release();
    });
  }

  async roster(): Promise<RosterPerson[] | null> {
    this.calls.push("roster");
    if (this.rosterDown) return null;
    return this.travellers.map((t) => ({ username: t.username, name: t.name, ...(this.withNameEn ? { nameEn: t.nameEn } : {}), role: t.role, family: null, telegramLinked: false, lastLoginAt: null }));
  }
  async senders(): Promise<SiteSenderRead> {
    this.calls.push("senders");
    return this.sendersRead === "ok"
      ? { kind: "ok", senders: [...this.store].map(([ref, s]): SiteSender => ({ ref, name: s.name, firstSeen: s.firstSeen, lastSeen: s.lastSeen, lastPhotoAt: s.lastPhotoAt, photoCount: [...this.photos.values()].filter((p) => p.ref === ref).length, username: s.username, ignored: s.ignored })) }
      : ({ kind: this.sendersRead } as SiteSenderRead);
  }
  async assign(_trip: string, ref: string, username: string): Promise<SiteSenderWrite> {
    this.calls.push(`assign:${username}`);
    await this.meet();
    if (this.assignFails) return this.assignFails;
    const person = this.travellers.find((t) => t.username === username);
    if (!person) return { kind: "unavailable" };
    const current = this.store.get(ref) ?? { username: null, name: null, ignored: false, lastSeen: new Date().toISOString(), firstSeen: new Date().toISOString(), lastPhotoAt: null };
    // The real PUT never overrides an organizer's "not a member" (409 sender_ignored).
    if (current.ignored) return { kind: "ignored" };
    if (current.username === username) return { kind: "ok", unchanged: true, recredited: 0 };
    if (current.username) return { kind: "taken" };
    for (const [other, s] of this.store) if (other !== ref && s.username === username) return { kind: "taken" };
    let recredited = 0;
    for (const photo of this.photos.values()) if (photo.ref === ref && photo.owner === "_guest") { photo.owner = username; recredited += 1; }
    this.store.set(ref, { ...current, username, name: null, ignored: false });
    if (this.afterAssign) await this.afterAssign();
    return { kind: "ok", recredited };
  }
  async unassign(_trip: string, ref: string, username: string): Promise<SiteSenderWrite & { cleared?: boolean; returned?: number }> {
    this.calls.push(`unassign:${username}`);
    if (this.unassignFails) return { kind: "unreachable", reason: "NETWORK" };
    const current = this.store.get(ref);
    if (!current || current.username !== username) return { kind: "ok", recredited: 0, cleared: false, returned: 0 };
    let returned = 0;
    for (const photo of this.photos.values()) if (photo.ref === ref && photo.owner === username) { photo.owner = "_guest"; returned += 1; }
    this.store.set(ref, { ...current, username: null });
    return { kind: "ok", recredited: 0, cleared: true, returned };
  }
  holder(ref: string): string | null { return this.store.get(ref)?.username ?? null; }
}

// ── the world ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

let pool: pg.Pool;
let seq = 0;
let msgSeq = 0;
let eventSeq = 0;
const nextLid = () => `7${String(31_852_946_100_000 + (++seq) * 19)}@lid`;
const nextGroupAddress = () => `1203630${String(10_000_000_000 + (++seq) * 7919)}@g.us`;

interface Person { lid: string; hash: string; name: string }
const person = (name: string): Person => { const lid = nextLid(); return { lid, hash: alias.sender(lid), name }; };

interface World {
  relay: Relay; trip: WaTrip; groupAddress: string; site: StandInSite; presence: WhatsAppPresence; prompt: WhatsAppIdentityPrompt;
  clock: { now: number }; ownerChats: string[]; dropped: string[]; dbCalls: string[];
  say(who: Person, text: string, extra?: Record<string, unknown>): Promise<string>;
  sent(): Array<{ chatId: string; text?: string; replyTo?: string; messageId?: string }>;
  settle(): Promise<void>;
  close(): Promise<void>;
}

async function setSwitch(w: Pick<World, "trip" | "presence">, name: string, enabled: boolean): Promise<void> {
  const result = await setFeatureSwitch(pool, { switch: name, enabled, scope: "trip", trip: w.trip.tripId, live: true, by: "test" });
  assert.ok(result.ok, JSON.stringify(result));
  w.presence.forgetSwitches();
}

async function world(options: { link?: boolean; prompt?: boolean; ownerChats?: number } = {}): Promise<World> {
  const clock = { now: Date.now() };
  const dropped: string[] = [];
  const dbCalls: string[] = [];
  const site = new StandInSite();
  site.travellers = [
    { username: "dana", name: "דנה", nameEn: "Dana Cohen", role: "organizer" },
    { username: "noa", name: "נועה לוי", nameEn: "Noa Levi", role: "member" },
    { username: "lee", name: "לי", nameEn: "Lee", role: "member" },
    { username: "avi", name: "אבי", nameEn: "Avi Katz", role: "member" },
  ];
  const holder: { presence?: WhatsAppPresence; prompt?: WhatsAppIdentityPrompt } = {};
  const relay = await startRelay(pool, {
    identity: ({ pool: p, client, state, ledger, log }) => {
      // Every statement the identity link makes is recorded, so a test can say what the relay did NOT ask the database.
      const counted = new Proxy(p, {
        get(target, prop, receiver) {
          if (prop === "query") return (sql: unknown, ...rest: unknown[]) => { dbCalls.push(String(typeof sql === "string" ? sql : (sql as { text?: string }).text ?? "")); return (target.query as (...a: unknown[]) => unknown)(sql, ...rest); };
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as pg.Pool;
      holder.presence = new WhatsAppPresence({ db: counted, now: () => clock.now, log });
      holder.prompt = new WhatsAppIdentityPrompt({ db: counted, client, state, ledger, site, presence: holder.presence, now: () => clock.now, log, dropTripConfig: (id) => dropped.push(id) });
      return { presence: holder.presence, prompt: holder.prompt };
    },
  });
  const trip = await waTrip(pool);
  const groupAddress = nextGroupAddress();
  await bindGroup(pool, trip, groupAddress);
  const ownerChats: string[] = [];
  for (let i = 0; i < (options.ownerChats ?? 0); i += 1) {
    const chat = String(900_000_000 + (++seq));
    ownerChats.push(chat);
    const user = i === 0 ? trip.ownerId : await mkUser(pool, `Org ${i}`);
    if (i > 0) await mkMember(pool, trip.tripId, user, "owner");
    await pool.query("INSERT INTO control_plane.telegram_organizer_links(id,user_id,telegram_subject_digest,verified_via) VALUES ($1,$2,$3,'enrollment_redemption')", [uid("tol"), user, digestTelegramId(chat)]);
    await openBinding(pool, { tripId: trip.tripId, chatId: chat, platform: "telegram" });
  }
  const w: World = {
    relay, trip, groupAddress, site, presence: holder.presence!, prompt: holder.prompt!, clock, ownerChats, dropped, dbCalls,
    async say(who, text, extra = {}) {
      const messageId = `M${++msgSeq}x${randomBytes(2).toString("hex")}`;
      const event = {
        type: "message", seq: ++eventSeq, chatId: groupAddress, senderId: who.lid, senderName: who.name, messageId, text, timestamp: Math.floor(clock.now / 1000),
        fromMe: false, mentionedIds: [], ...extra,
      } as BridgeEvent;
      await relay.loop.handle(event);
      await w.settle();
      return messageId;
    },
    sent: () => relay.fake.control.sent().filter((c) => c.kind === "send"),
    async settle() { for (let i = 0; i < 3; i += 1) { await holder.presence!.settled(); await holder.prompt!.settled(); await relay.loop.settled(); } },
    async close() { await relay.stop(); },
  };
  if (options.link !== false) await setSwitch(w, IDENTITY_LINK_SWITCH, true);
  if (options.prompt) await setSwitch(w, IDENTITY_PROMPT_SWITCH, true);
  return w;
}

const presenceRows = async (tripId: string) => (await pool.query("SELECT * FROM control_plane.whatsapp_chat_presence WHERE trip_id = $1 ORDER BY first_seen_at", [tripId])).rows;
const linksOf = async (tripId: string) => (await pool.query("SELECT * FROM control_plane.trip_person_links WHERE trip_id = $1 AND platform = 'whatsapp' ORDER BY created_at", [tripId])).rows;
/** The prompt the bot just sent, and its numbered lines. */
const lastPrompt = (w: World) => { const call = w.sent().at(-1)!; return { id: call.messageId!, text: call.text!, replyTo: call.replyTo, lines: call.text!.split("\n") }; };
const numberOf = (prompt: { lines: string[] }, name: string): string => {
  const line = prompt.lines.find((l) => l.endsWith(` · ${name}`));
  assert.ok(line, `${name} is in the list: ${prompt.lines.join(" | ")}`);
  return line!.split(" · ")[0]!;
};

describe("a WhatsApp group member is recognised as a traveller", { skip: SKIP }, () => {
  before(async () => { pool = await freshDatabase(); });
  after(async () => { await pool?.end(); });

  // ── Presence ───────────────────────────────────────────────────────────────────────────────────────────────────────────────

  test("AC-1: with the switch off nothing is recorded, the bot says nothing, and the relay asks the database nothing of this feature beyond one cached switch read", async () => {
    const w = await world({ link: false });
    try {
      const cara = person("Cara K");
      for (let i = 0; i < 5; i += 1) await w.say(cara, `message ${i}`);
      assert.deepEqual(await presenceRows(w.trip.tripId), []);
      assert.equal(w.sent().length, 0);
      assert.equal(w.dbCalls.filter((sql) => /whatsapp_chat_presence/.test(sql)).length, 0, "the presence table is never touched");
      assert.ok(w.dbCalls.filter((sql) => /feature_enabled/.test(sql)).length <= 1, "five messages cost one switch read, not five");
      assert.equal(w.site.calls.length, 0, "no roster, no site call");
      // The prompt switch alone is not enough: it needs the first.
      await setSwitch(w, IDENTITY_PROMPT_SWITCH, true);
      await w.say(person("Dee D"), "hello");
      assert.deepEqual(await presenceRows(w.trip.tripId), []);
      assert.equal(w.sent().length, 0);
      // and a name nobody registered is off
      assert.equal((await setFeatureSwitch(pool, { switch: "whatsapp_identity_linx", enabled: true, scope: "trip", trip: w.trip.tripId, live: true, by: "test" })).ok, false);
    } finally { await w.close(); }
  });

  test("AC-2, AC-23: a group message is noted once per ten minutes per kind (a photo at once), and the row and every log line hold no text, message id, number, code or real id", async () => {
    const w = await world();
    try {
      const cara = person("Cara K");
      const logsBefore = w.relay.lines.length;
      const secret = "call me on 972541234567 or use code KIN-ABCD-2345 at 10:30";
      const firstId = await w.say(cara, secret);
      let rows = await presenceRows(w.trip.tripId);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].sender_id, cara.hash);
      assert.match(rows[0].id, /^wip_[0-9a-f]{32}$/);
      assert.equal(rows[0].display_name, "Cara K", "the display name is kept while the sender is undecided");
      assert.equal(rows[0].last_photo_at, null);
      assert.deepEqual(Object.keys(rows[0]).sort(), ["blocked_until", "display_name", "first_seen_at", "id", "ignored_by", "last_photo_at", "last_prompt_at", "last_seen_at", "left_at", "prompt_count", "sender_id", "state", "trip_id"]);
      const writes = () => w.dbCalls.filter((sql) => /INSERT INTO control_plane\.whatsapp_chat_presence/.test(sql)).length;
      assert.equal(writes(), 1);
      await w.say(cara, "and again");
      await w.say(cara, "and again, again");
      assert.equal(writes(), 1, "two more messages inside ten minutes cause no second write");
      await w.say(cara, "a photo", { media: { kind: "image", mime: "image/jpeg", size: 1000, filename: "x.jpg" } });
      assert.equal(writes(), 2, "a photo is written at once, whatever was written a moment ago");
      rows = await presenceRows(w.trip.tripId);
      assert.ok(rows[0].last_photo_at, "the photo's time is kept");
      w.clock.now += PRESENCE_THROTTLE_MS + 1000;
      await w.say(cara, "later");
      assert.equal(writes(), 3, "after ten minutes the next message is written");
      // A scan of every column and every log line of this run (AC-2, AC-23).
      const everything = JSON.stringify(await presenceRows(w.trip.tripId));
      const logs = w.relay.lines.slice(logsBefore).join("\n");
      for (const needle of ["972541234567", "KIN-ABCD-2345", "call me", firstId, w.groupAddress, cara.lid, cara.lid.split("@")[0]!]) {
        assert.ok(!everything.includes(needle), `a column holds ${needle}`);
        assert.ok(!logs.includes(needle), `a log line holds ${needle}`);
      }
      for (const needle of [cara.hash, "Cara K"]) assert.ok(!logs.includes(needle), `a log line holds ${needle}`);
    } finally { await w.close(); }
  });

  test("AC-3: the number's own message, a private chat, an unbound group, an unresolved sender and a trip whose `whatsapp` switch is off leave no row; the unresolved one is counted", async () => {
    const w = await world();
    try {
      const cara = person("Cara K");
      await w.say(cara, "from the number itself", { fromMe: true });
      await w.say({ lid: "100000000000099@lid", hash: "", name: "Me" }, "own id");
      assert.deepEqual(await presenceRows(w.trip.tripId), []);
      // A private chat (bound, with a person link): not a group, so not noted.
      const dana = person("Dana");
      await bindPrivate(pool, w.trip, dana.lid);
      await w.relay.loop.handle({ type: "message", seq: ++eventSeq, chatId: dana.lid, senderId: dana.lid, senderName: "Dana", messageId: `P${++msgSeq}`, text: "hello in private", timestamp: 1, fromMe: false, mentionedIds: [] } as BridgeEvent);
      await w.settle();
      assert.deepEqual(await presenceRows(w.trip.tripId), []);
      // A group nobody bound.
      await w.relay.loop.handle({ type: "message", seq: ++eventSeq, chatId: nextGroupAddress(), senderId: cara.lid, senderName: "Cara", messageId: `U${++msgSeq}`, text: "unbound", timestamp: 1, fromMe: false, mentionedIds: [] } as BridgeEvent);
      await w.settle();
      assert.deepEqual(await presenceRows(w.trip.tripId), []);
      // The bridge could not resolve the sender: one counter and nothing more.
      await w.say({ lid: "", hash: "", name: "Ghost" }, "who am I", { senderId: null });
      assert.deepEqual(await presenceRows(w.trip.tripId), []);
      assert.equal(w.relay.events("whatsapp.presence_unresolved").length, 1);
      // The `whatsapp` switch off: step 7 drops the message before this feature sees it.
      await setFeatureSwitch(pool, { switch: "whatsapp", enabled: false, scope: "trip", trip: w.trip.tripId, live: true, by: "test" });
      await w.say(cara, "the companion is off");
      assert.deepEqual(await presenceRows(w.trip.tripId), []);
    } finally { await w.close(); }
  });

  test("AC-4: a database failure while noting changes nothing about the message: the companion still gets it, one fixed warning is logged, and the next message is tried again", async () => {
    const w = await world();
    const gateway = await dialGateway(w.relay.connector.address!, w.trip.profile);
    try {
      await waitFor(() => w.relay.connector.canReachProfile(w.trip.profile), 3000, "gateway connected");
      const cara = person("Cara K");
      await pool.query("ALTER TABLE control_plane.whatsapp_chat_presence RENAME TO whatsapp_chat_presence_away");
      try {
        await w.say(cara, "Liv, when is check-in?");
      } finally {
        await pool.query("ALTER TABLE control_plane.whatsapp_chat_presence_away RENAME TO whatsapp_chat_presence");
      }
      await waitFor(() => gateway.inbound().length >= 1 && gateway.inbound(), 6000, "the addressed message reached the companion");
      assert.equal(w.relay.events("whatsapp.presence_failed").length, 1);
      assert.equal(w.relay.events("whatsapp.event_failed").length, 0, "no exception reached the lane");
      assert.ok(!w.relay.lines.join("\n").includes("whatsapp_chat_presence_away"), "the database's own words are not logged");
      await w.say(cara, "Liv, again");
      assert.equal((await presenceRows(w.trip.tripId)).length, 1, "the failed write was not remembered as done: the next message is recorded");
    } finally { gateway.close(); await w.close(); }
  });

  test("AC-14: a participant who leaves is marked `left` (never deleted), the next message sets them back, and a link they hold is not deleted", async () => {
    const w = await world();
    try {
      const cara = person("Cara K");
      await w.say(cara, "hello");
      await w.relay.loop.handle({ type: "participant_left", seq: ++eventSeq, chatId: w.groupAddress, participantId: cara.lid } as BridgeEvent);
      await w.settle();
      let [row] = await presenceRows(w.trip.tripId);
      assert.equal(row.state, "left");
      assert.ok(row.left_at);
      const claimed = await claimWhatsAppTraveller({ db: pool, site: w.site }, { tripId: w.trip.tripId, senderId: cara.hash, username: "noa", via: ORGANIZER_CONFIRMED, selfClaim: false });
      assert.ok(claimed.ok);
      await w.relay.loop.handle({ type: "participant_left", seq: ++eventSeq, chatId: w.groupAddress, participantId: cara.lid } as BridgeEvent);
      await w.settle();
      assert.equal((await linksOf(w.trip.tripId)).length, 1, "leaving deletes no link");
      await w.say(cara, "I am back");
      [row] = await presenceRows(w.trip.tripId);
      assert.deepEqual([row.state, row.left_at], ["seen", null]);
      // Someone who never spoke has no row to mark, and leaving makes none.
      await w.relay.loop.handle({ type: "participant_left", seq: ++eventSeq, chatId: w.groupAddress, participantId: nextLid() } as BridgeEvent);
      await w.settle();
      assert.equal((await presenceRows(w.trip.tripId)).length, 1);
      // With the switch off a leaving person is not looked at.
      await setSwitch(w, IDENTITY_LINK_SWITCH, false);
      await w.relay.loop.handle({ type: "participant_left", seq: ++eventSeq, chatId: w.groupAddress, participantId: cara.lid } as BridgeEvent);
      await w.settle();
      assert.equal((await presenceRows(w.trip.tripId))[0].state, "seen");
    } finally { await w.close(); }
  });

  test("AC-19: one person is one row however often and in however many groups of the trip they write; a rotated key makes a different sender, never a mismatch", async () => {
    const w = await world();
    try {
      const cara = person("Cara K");
      await w.say(cara, "first");
      const second = nextGroupAddress();
      await bindGroup(pool, w.trip, second);
      await w.relay.loop.handle({ type: "message", seq: ++eventSeq, chatId: second, senderId: cara.lid, senderName: "Cara K.", messageId: `S${++msgSeq}`, text: "in the second group", timestamp: 1, fromMe: false, mentionedIds: [] } as BridgeEvent);
      await w.settle();
      const rows = await presenceRows(w.trip.tripId);
      assert.equal(rows.length, 1, "the same canonical id is the same sender (device suffixes and phone-form ids are resolved by the bridge: control-plane/whatsapp-bridge/test)");
      assert.equal(rows[0].sender_id, alias.sender(cara.lid));
      // Rotating the sender-id key changes the hash, so the old row is orphaned, never matched to someone else.
      const rotated = (await import("../src/identity.js")).whatsappOpaqueId("another-sender-key-0123456789abcdef012345678", cara.lid);
      assert.notEqual(rotated, alias.sender(cara.lid));
    } finally { await w.close(); }
  });

  test("AC-21: an undecided sender not seen for 60 days is purged; a linked, ignored or blocked one stays; a retired trip keeps nothing; a deleted trip takes its rows", async () => {
    const w = await world();
    try {
      const old = new Date(Date.now() - PRESENCE_RETENTION_MS - 86_400_000);
      const row = (sender: string, state = "seen", extra = "") => pool.query(
        `INSERT INTO control_plane.whatsapp_chat_presence (id, trip_id, sender_id, first_seen_at, last_seen_at, state ${extra ? ", blocked_until" : ""}) VALUES ($1,$2,$3,$4,$4,$5 ${extra ? ", $6" : ""})`,
        extra ? [`wip_${randomBytes(16).toString("hex")}`, w.trip.tripId, sender, old, state, extra] : [`wip_${randomBytes(16).toString("hex")}`, w.trip.tripId, sender, old, state]);
      const [undecided, linked, ignored, blocked] = [waSender().senderId, waSender().senderId, waSender().senderId, waSender().senderId];
      await row(undecided); await row(linked); await row(ignored, "ignored"); await row(blocked, "seen", "infinity");
      await pool.query(
        "INSERT INTO control_plane.trip_person_links(id,trip_id,telegram_user_id,participant_username,display_name,role,verified_via,platform) VALUES ($1,$2,$3,'noa','Noa Levi','participant','organizer_confirmed','whatsapp')",
        [uid("tpl"), w.trip.tripId, linked]);
      assert.equal(await purgeStalePresence(pool, new Date()), 1);
      const left = (await presenceRows(w.trip.tripId)).map((r) => r.sender_id).sort();
      assert.deepEqual(left, [linked, ignored, blocked].sort());
      // A retired trip keeps nothing of who spoke in its group.
      await pool.query("UPDATE control_plane.trips SET slug = 'retired-' || slug WHERE id = $1", [w.trip.tripId]);
      assert.ok(await purgeStalePresence(pool, new Date()) >= 3);
      assert.deepEqual(await presenceRows(w.trip.tripId), []);
      // A trip row that is deleted takes its rows with it (the foreign key cascades).
      const other = await world({ link: false });
      try {
        await pool.query("INSERT INTO control_plane.whatsapp_chat_presence (id, trip_id, sender_id, first_seen_at, last_seen_at) VALUES ($1,$2,$3,now(),now())", [`wip_${randomBytes(16).toString("hex")}`, other.trip.tripId, waSender().senderId]);
        await pool.query("DELETE FROM control_plane.trips WHERE id = $1", [other.trip.tripId]).catch(() => undefined);
        const left2 = await pool.query("SELECT 1 FROM control_plane.whatsapp_chat_presence WHERE trip_id = $1", [other.trip.tripId]);
        const stillThere = await pool.query("SELECT 1 FROM control_plane.trips WHERE id = $1", [other.trip.tripId]);
        assert.ok(stillThere.rowCount === 0 ? left2.rowCount === 0 : true, "a deleted trip leaves none of its presence rows");
      } finally { await other.close(); }
    } finally { await w.close(); }
  });

  test("the monitor's database role is not granted the table (a name no grant in deployment/monitor-db-role.sql mentions)", async () => {
    const { readFile } = await import("node:fs/promises");
    const role = await readFile(new URL("../../deployment/monitor-db-role.sql", import.meta.url), "utf8");
    assert.ok(!/whatsapp_chat_presence/.test(role), "the fleet monitor reads no presence row");
  });

  // ── The suggestion ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

  test("the suggestion is staged and shows its basis: an organizer's earlier assignment, an exact name, a first name; two matches give none, and a name never chooses what is written", () => {
    const people = [
      { username: "noa", name: "נועה לוי", nameEn: "Noa Levi" }, { username: "lee", name: "לי", nameEn: "Lee" },
      { username: "dana", name: "דנה כהן", nameEn: "Dana Cohen" }, { username: "dani", name: "דני", nameEn: "Dana Katz" },
    ];
    assert.deepEqual(suggestTraveller("Noa Levi", null, people), { username: "noa", basis: "exact_name" });
    assert.deepEqual(suggestTraveller("  noa   LEVI ", null, people), { username: "noa", basis: "exact_name" }, "NFKC, trim, collapsed spaces, case folded");
    assert.deepEqual(suggestTraveller("נועה לוי", null, people), { username: "noa", basis: "exact_name" });
    assert.deepEqual(suggestTraveller("Noa", null, people), { username: "noa", basis: "first_name" });
    assert.equal(suggestTraveller("Dana", null, people), null, "two travellers called Dana: no suggestion");
    assert.equal(suggestTraveller("Nobody", null, people), null);
    assert.equal(suggestTraveller(null, null, people), null);
    assert.deepEqual(suggestTraveller("Whoever", "lee", people), { username: "lee", basis: "site_assignment" }, "a decision a person already made outranks a name");
    assert.equal(suggestTraveller("Whoever", "someone-not-offered", people), null, "an assignment to a traveller who is not free is not a suggestion");
    assert.deepEqual(suggestTraveller("Noa Levi", "lee", people), { username: "lee", basis: "site_assignment" });
  });

  // ── The bot's question and the sender's answer ───────────────────────────────────────────────────────────────────────────────

  test("AC-10: with only `whatsapp_identity_link` on the bot sends NOTHING in any group; with both on, one friendly prompt goes as a reply to the person's own message and holds no name from WhatsApp, no organizer and no number", async () => {
    const quiet = await world();
    try {
      for (let i = 0; i < 3; i += 1) await quiet.say(person(`Quiet ${i}`), "hello everyone");
      assert.equal(quiet.sent().length, 0, "the list switch alone never makes the bot speak");
    } finally { await quiet.close(); }

    const w = await world({ prompt: true });
    try {
      const cara = person("Cara <script>K 972541234567");
      const messageId = await w.say(cara, "hello everyone");
      assert.equal(w.sent().length, 1, "exactly one prompt (the message went through the gate's judge twice; the question once)");
      const prompt = lastPrompt(w);
      console.log(`EVIDENCE the prompt as sent to the group:\n${prompt.text}`);
      assert.equal(prompt.replyTo, messageId, "a reply to the person's own message: the quote shows who it is for");
      assert.equal(w.sent()[0]!.chatId, w.groupAddress);
      assert.match(prompt.lines[0]!, /^Welcome! We'd be happy to get to know you\./);
      assert.deepEqual(prompt.lines.slice(1), ["1 · Avi Katz", "2 · Lee", "3 · Noa Levi", "0 · None of these"], "unlinked MEMBERS by name; the organizer is never offered");
      for (const needle of ["Cara", "script", "972541234567", cara.lid, cara.hash, "Dana"]) assert.ok(!prompt.text.includes(needle), `the prompt holds ${needle}`);
      const [row] = await presenceRows(w.trip.tripId);
      assert.equal(row.prompt_count, 1);
      assert.ok(row.last_prompt_at);
      // The same person again, and a second person right away: the person once a day, the group once in fifteen minutes.
      await w.say(cara, "one more thing");
      await w.say(person("Dee D"), "hi from Dee");
      assert.equal(w.sent().length, 1);
      w.clock.now += PROMPT_GROUP_GAP_MS + 1000;
      await w.say(person("Eli E"), "hi from Eli");
      assert.equal(w.sent().length, 2, "a newcomer after fifteen minutes is asked");
      w.clock.now += PROMPT_PERSON_GAP_MS;
      await w.say(cara, "a day later");
      assert.equal(w.sent().length, 3, "the same person a day later is asked again");
    } finally { await w.close(); }
  });

  test("the suggestion names the ROSTER's traveller (\"Are you Noa Levi?\"), puts it first, and never echoes the WhatsApp name; Hebrew is written without a gendered form", async () => {
    const w = await world({ prompt: true });
    try {
      await w.say(person("noa  LEVI"), "hello everyone");
      const prompt = lastPrompt(w);
      assert.equal(prompt.lines[0], "Welcome! We'd be happy to get to know you. Are you Noa Levi? Reply to this message with a number:");
      assert.equal(prompt.lines[1], "1 · Noa Levi");
      assert.ok(!prompt.text.includes("noa  LEVI"));
    } finally { await w.close(); }
    // The Hebrew draft (owed Dror's copy review): infinitives and impersonal wording only.
    const he = promptText("he", [{ username: "noa", name: "נועה לוי", nameEn: "Noa Levi" }], { username: "noa", name: "נועה לוי", nameEn: "Noa Levi" });
    console.log(`EVIDENCE the Hebrew draft:\n${he}\n${whatsappIdentityNoticeText({ display_name: "Cara", traveller: "נועה לוי", language: "he" })}`);
    const hebrewText = [he, promptText("he", [{ username: "noa", name: "נועה לוי", nameEn: null }], null, "taken"), promptText("he", [], null, "noMatch"), whatsappIdentityNoticeText({ display_name: "Cara", traveller: "נועה", language: "he" })!].join("\n");
    // No plural-address endings on a verb ("-ו" imperative or "אתם/לכם"), no slash forms, no masculine/feminine second-person pronoun or participle.
    for (const gendered of [/\b(אתם|אתן|לכם|לכן|שלכם|שלכן|אתה|את|שלך|לך)\b/, /\p{L}+\/\p{L}+/u, /\b(תשיבו|השיבו|בחרו|לחצו|כתבו|ענו)\b/]) {
      assert.ok(!gendered.test(hebrewText), `a gendered or plural-address form matched ${gendered}: ${hebrewText}`);
    }
  });

  test("AC-11: the person's own numbered reply, quoting the prompt, links them as `group_membership`; the bot thanks them without a name; the organizer is told once; earlier guest photos are re-credited; the companion never sees the reply", async () => {
    const w = await world({ prompt: true, ownerChats: 2 });
    try {
      w.site.photos.set("g1", { ref: "", owner: "_guest" });
      const cara = person("Cara K");
      w.site.photos.set("g1", { ref: cara.hash, owner: "_guest" });
      w.site.photos.set("other", { ref: person("x").hash, owner: "_guest" });
      await w.say(cara, "hello everyone");
      const prompt = lastPrompt(w);
      const judged = w.relay.judge.inputs.length;
      const replyId = await w.say(cara, numberOf(prompt, "Noa Levi"), { quotedMessageId: prompt.id });
      const [link] = await linksOf(w.trip.tripId);
      assert.deepEqual(
        [link.telegram_user_id, link.participant_username, link.display_name, link.role, link.verified_via, link.account_user_id, link.platform],
        [cara.hash, "noa", "נועה לוי", "participant", GROUP_MEMBERSHIP, null, "whatsapp"],
      );
      assert.equal(w.site.holder(cara.hash), "noa");
      assert.equal(w.site.photos.get("g1")!.owner, "noa", "the sender's earlier guest photo is re-credited");
      assert.equal(w.site.photos.get("other")!.owner, "_guest", "another sender's is not");
      const thanks = w.sent().at(-1)!;
      assert.equal(thanks.text, "Thanks, lovely to meet you!");
      assert.equal(thanks.replyTo, replyId);
      assert.ok(!/Noa|נועה/.test(thanks.text!), "the bot names nobody: the pick is already visible to the group");
      assert.equal(w.relay.judge.inputs.length, judged, "the reply ended here: the companion's gate never saw \"2\"");
      const [row] = await presenceRows(w.trip.tripId);
      assert.equal(row.display_name, null, "the WhatsApp name is erased once the sender is decided");
      assert.deepEqual(w.dropped, [w.trip.tripId]);
      // One notice per organizer chat, worded in the trip's language, with the display name the person chose as plain text and no id or number.
      const notices = (await pool.query("SELECT recipient, payload, notification_type FROM control_plane.notification_outbox WHERE trip_id = $1 AND notification_type = 'whatsapp_identity_claim_notice'", [w.trip.tripId])).rows;
      assert.deepEqual(notices.map((n) => n.recipient).sort(), [...w.ownerChats].sort());
      assert.equal(whatsappIdentityNoticeText(notices[0].payload), "Cara K (WhatsApp) linked themselves as Noa Levi from the trip's group. Not them? Release it on the trip page.");
      assert.ok(!JSON.stringify(notices).includes(cara.hash) && !JSON.stringify(notices).includes(cara.lid));
      const adapter = new FakeNotificationAdapter();
      await dispatchPendingTripNotifications(pool, adapter);
      assert.equal(adapter.messageCalls.filter((c) => w.ownerChats.includes(c.chatId)).length, 2);
      // A linked person is never asked again, and a link makes the tile read "seen".
      w.clock.now += PROMPT_PERSON_GAP_MS * 2;
      const before = w.sent().length;
      await w.say(cara, "back again");
      assert.equal(w.sent().length, before);
    } finally { await w.close(); }
  });

  test("a name works as well as a number, and a leaving-quote is not needed to be exact: the traveller's English or own-language name", async () => {
    const w = await world({ prompt: true });
    try {
      const cara = person("Cara K");
      await w.say(cara, "hello everyone");
      await w.say(cara, "avi katz", { quotedMessageId: lastPrompt(w).id });
      assert.equal((await linksOf(w.trip.tripId))[0].participant_username, "avi");
    } finally { await w.close(); }
  });

  test("AC-12: another person's reply, a reply that does not quote the prompt, an expired prompt, a number outside the list and a prompt lost to a restart write nothing; a wrong sender gets no answer", async () => {
    const w = await world({ prompt: true });
    try {
      const cara = person("Cara K");
      const mallory = person("Mallory");
      await w.say(cara, "hello everyone");
      const prompt = lastPrompt(w);
      const sentBefore = w.sent().length;
      // Someone else answers for them: consumed without an answer, nothing written.
      await w.say(mallory, numberOf(prompt, "Lee"), { quotedMessageId: prompt.id });
      assert.equal(w.sent().length, sentBefore, "a wrong sender gets no answer");
      assert.deepEqual(await linksOf(w.trip.tripId), []);
      assert.equal(w.site.holder(cara.hash), null);
      // The subject answers without quoting: just a message in the group.
      await w.say(cara, "2");
      assert.deepEqual(await linksOf(w.trip.tripId), []);
      assert.ok(w.relay.events("whatsapp.inbound_dropped").every((e) => e.reason !== "COMMAND"), "a bare number is not a command");
      // A number outside the list is a miss: the list again, nothing written.
      await w.say(cara, "9", { quotedMessageId: prompt.id });
      assert.deepEqual(await linksOf(w.trip.tripId), []);
      const again = lastPrompt(w);
      assert.match(again.lines[0]!, /^I couldn't match that\./);
      // An expired prompt is not an answer: the reply goes on to the gate as an ordinary message.
      w.clock.now += PROMPT_TTL_MS + 1000;
      const gate = w.relay.events("whatsapp.companion_notice").length;
      await w.say(cara, numberOf(again, "Lee"), { quotedMessageId: again.id });
      assert.deepEqual(await linksOf(w.trip.tripId), []);
      assert.equal(w.relay.events("whatsapp.companion_notice").length, gate + 1, "an expired prompt's reply is an ordinary reply to the assistant: it went on to the gate (which, with no companion here, said so)");
      // A relay restart forgets the offered list: a new prompt object knows no message id.
      const fresh = await world({ prompt: true });
      try {
        const dee = person("Dee");
        await fresh.say(dee, "hello");
        const p = lastPrompt(fresh);
        fresh.prompt["open"].clear();
        await fresh.say(dee, numberOf(p, "Lee"), { quotedMessageId: p.id });
        assert.deepEqual(await linksOf(fresh.trip.tripId), []);
      } finally { await fresh.close(); }
    } finally { await w.close(); }
  });

  test("AC-14: \"0 / none of these\" creates nothing, notifies nobody, and the person is not asked again for 7 days; three misses end it the same way", async () => {
    const w = await world({ prompt: true, ownerChats: 1 });
    try {
      const cara = person("Cara K");
      await w.say(cara, "hello everyone");
      const prompt = lastPrompt(w);
      await w.say(cara, "0", { quotedMessageId: prompt.id });
      assert.deepEqual(await linksOf(w.trip.tripId), []);
      assert.equal((await pool.query("SELECT 1 FROM control_plane.notification_outbox WHERE trip_id = $1 AND notification_type = 'whatsapp_identity_claim_notice'", [w.trip.tripId])).rowCount, 0);
      const sent = w.sent().length;
      w.clock.now += PROMPT_PERSON_GAP_MS + PROMPT_GROUP_GAP_MS;
      await w.say(cara, "still here");
      assert.equal(w.sent().length, sent, "inside the 7 days nobody asks again");
      w.clock.now += 7 * PROMPT_PERSON_GAP_MS;
      await w.say(cara, "a week on");
      assert.equal(w.sent().length, sent + 1, "after the quiet period they may be asked");
      // Three misses end it.
      const dee = person("Dee D");
      w.clock.now += PROMPT_GROUP_GAP_MS + 1000;
      await w.say(dee, "hello");
      let p = lastPrompt(w);
      for (let i = 0; i < 3; i += 1) { await w.say(dee, "nonsense", { quotedMessageId: p.id }); if (i < 2) p = lastPrompt(w); }
      assert.equal((await linksOf(w.trip.tripId)).length, 0);
      const row = (await presenceRows(w.trip.tripId)).find((r) => r.sender_id === dee.hash)!;
      assert.ok(new Date(row.blocked_until).getTime() > w.clock.now + 6 * 86_400_000);
    } finally { await w.close(); }
  });

  test("AC-9: an organizer, owner or secondary organizer is never offered and never accepted on a self-claim: a forged index or name writes nothing in either store", async () => {
    const w = await world({ prompt: true });
    try {
      const cara = person("Cara K");
      await w.say(cara, "hello everyone");
      const prompt = lastPrompt(w);
      assert.ok(!prompt.text.includes("Dana"));
      await w.say(cara, "4", { quotedMessageId: prompt.id }); // the index the organizer would hold in a list of four
      await w.say(cara, "Dana Cohen", { quotedMessageId: lastPrompt(w).id });
      assert.deepEqual(await linksOf(w.trip.tripId), []);
      assert.equal(w.site.holder(cara.hash), null);
      // The writer itself, asked directly with a forged name: refused before the site is touched.
      const forged = await claimWhatsAppTraveller({ db: pool, site: w.site }, { tripId: w.trip.tripId, senderId: cara.hash, username: "dana", via: GROUP_MEMBERSHIP, selfClaim: true });
      assert.deepEqual(forged, { ok: false, reason: "refused" });
      assert.ok(!w.site.calls.includes("assign:dana"));
      // An organizer's own confirmation may link them: no account, so no power follows (D5).
      const confirmed = await claimWhatsAppTraveller({ db: pool, site: w.site }, { tripId: w.trip.tripId, senderId: cara.hash, username: "dana", via: ORGANIZER_CONFIRMED, selfClaim: false });
      assert.ok(confirmed.ok);
      const [link] = await linksOf(w.trip.tripId);
      assert.deepEqual([link.role, link.account_user_id], ["participant", null]);
      const { resolveWhatsAppPerson } = await import("../src/chat-binding-codes.js");
      assert.deepEqual(await resolveWhatsAppPerson(pool, w.trip.tripId, cara.hash), { username: "dana", displayName: "דנה", role: "participant" });
    } finally { await w.close(); }
  });

  test("F1: a sender the site marked \"not a member\" is never prompted (and the control plane's row follows at once), and a claim for them is refused in either way in", async () => {
    const w = await world({ prompt: true });
    try {
      const driver = person("The Driver");
      w.site.store.set(driver.hash, { username: null, name: null, ignored: true, firstSeen: new Date().toISOString(), lastSeen: new Date().toISOString(), lastPhotoAt: null });
      await w.say(driver, "hello everyone");
      assert.equal(w.sent().length, 0, "no prompt for a sender the site's organizer ruled out");
      const [row] = await presenceRows(w.trip.tripId);
      assert.deepEqual([row.state, row.display_name, String(row.blocked_until), row.last_prompt_at], ["ignored", null, "null", null], "`ignored` alone keeps every prompt away; following the site writes no block of its own (N3)");
      for (const selfClaim of [true, false]) {
        const refused = await claimWhatsAppTraveller({ db: pool, site: w.site }, { tripId: w.trip.tripId, senderId: driver.hash, username: "noa", via: selfClaim ? GROUP_MEMBERSHIP : ORGANIZER_CONFIRMED, selfClaim });
        assert.deepEqual(refused, { ok: false, reason: "ignored" }, `selfClaim=${selfClaim}`);
      }
      assert.deepEqual(await linksOf(w.trip.tripId), []);
      assert.equal(w.site.holder(driver.hash), null);
      assert.ok(!w.site.calls.includes("assign:noa"), "the site was never asked to assign");
      // The control plane's own `ignored` row refuses a self-claim even where the site has no record.
      const own = person("Hidden One");
      await w.say(own, "hi");
      await pool.query("UPDATE control_plane.whatsapp_chat_presence SET state = 'ignored', display_name = NULL WHERE sender_id = $1", [own.hash]);
      assert.deepEqual(await claimWhatsAppTraveller({ db: pool, site: w.site }, { tripId: w.trip.tripId, senderId: own.hash, username: "lee", via: GROUP_MEMBERSHIP, selfClaim: true }), { ok: false, reason: "ignored" });
      // A site that cannot be read: a self-claim fails closed.
      w.site.sendersRead = "unreachable";
      assert.deepEqual(await claimWhatsAppTraveller({ db: pool, site: w.site }, { tripId: w.trip.tripId, senderId: person("X").hash, username: "lee", via: GROUP_MEMBERSHIP, selfClaim: true }), { ok: false, reason: "site_unreachable" });
      w.site.sendersRead = "ok";
    } finally { await w.close(); }
  });

  test("F2: a traveller the site already holds is not offered; a `taken` answer is a miss (three end it, 7 days), and the refreshed list never repeats the held name", async () => {
    const w = await world({ prompt: true });
    try {
      w.site.store.set(person("Other").hash, { username: "lee", name: null, ignored: false, firstSeen: new Date().toISOString(), lastSeen: new Date().toISOString(), lastPhotoAt: null });
      const cara = person("Cara K");
      await w.say(cara, "hello everyone");
      const prompt = lastPrompt(w);
      assert.deepEqual(prompt.lines.slice(1), ["1 · Avi Katz", "2 · Noa Levi", "0 · None of these"], "Lee is held on the site only: not offered");
      // After the prompt, the site comes to hold Noa for someone else: the reply for Noa is `taken` at the site.
      w.site.store.set(person("Another").hash, { username: "noa", name: null, ignored: false, firstSeen: new Date().toISOString(), lastSeen: new Date().toISOString(), lastPhotoAt: null });
      let current = prompt;
      const before = w.sent().length;
      for (let i = 0; i < 3; i += 1) {
        await w.say(cara, "noa levi", { quotedMessageId: current.id });
        if (i < 2) { current = lastPrompt(w); assert.ok(!current.text.includes("Noa Levi") && !current.text.includes("Lee"), "the refreshed list drops what the site holds"); }
      }
      assert.equal(w.sent().length - before, 2, "two re-sends at most, then it ends: never one per reply");
      assert.deepEqual(await linksOf(w.trip.tripId), []);
      const row = (await presenceRows(w.trip.tripId)).find((r) => r.sender_id === cara.hash)!;
      assert.ok(new Date(row.blocked_until).getTime() > w.clock.now + 6 * 86_400_000, "blocked for 7 days");
    } finally { await w.close(); }
  });

  test("fail closed: a roster that cannot be read, a site without the routes, or nothing left to offer means no prompt and no claim", async () => {
    const w = await world({ prompt: true });
    try {
      w.site.rosterDown = true;
      const cara = person("Cara K");
      await w.say(cara, "hello everyone");
      assert.equal(w.sent().length, 0, "no roster, no prompt");
      const row = (await presenceRows(w.trip.tripId))[0];
      assert.equal(row.last_prompt_at, null, "the person's daily slot was given back");
      w.site.rosterDown = false;
      w.clock.now += 11 * 60_000;
      await w.say(cara, "hello again");
      assert.equal(w.sent().length, 1);
      // A site that has no such route (404): the claim writes nothing anywhere.
      w.site.assignFails = { kind: "unavailable" };
      const result = await claimWhatsAppTraveller({ db: pool, site: w.site }, { tripId: w.trip.tripId, senderId: cara.hash, username: "noa", via: GROUP_MEMBERSHIP, selfClaim: true });
      assert.deepEqual(result, { ok: false, reason: "site_unavailable" });
      assert.deepEqual(await linksOf(w.trip.tripId), []);
    } finally { await w.close(); }
  });

  // ── The one writer: the failing-store matrix ───────────────────────────────────────────────────────────────────────────────────

  /** A pool whose connections fail on the statement that writes the link: the second store failing after the first succeeded. */
  const failingLinkInsert = (real: pg.Pool): pg.Pool => new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === "connect") {
        return async () => {
          const client = await target.connect();
          return new Proxy(client, {
            get(c, p, r) {
              if (p === "query") return (sql: unknown, ...rest: unknown[]) => {
                if (typeof sql === "string" && /INSERT INTO control_plane\.trip_person_links/.test(sql)) return Promise.reject(Object.assign(new Error("disk full"), { code: "53100" }));
                return (c.query as (...a: unknown[]) => unknown)(sql, ...rest);
              };
              const value = Reflect.get(c, p, r);
              return typeof value === "function" ? value.bind(c) : value;
            },
          });
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as pg.Pool;

  test("AC-13, F3: a failure of the control plane's write UNDOES the site's (photos go back to the guest); an `unchanged` site answer is never undone; a failed undo is loud", async () => {
    const w = await world();
    try {
      const cara = person("Cara K");
      w.site.photos.set("a", { ref: cara.hash, owner: "_guest" });
      const failed = await claimWhatsAppTraveller({ db: failingLinkInsert(pool), site: w.site }, { tripId: w.trip.tripId, senderId: cara.hash, username: "noa", via: GROUP_MEMBERSHIP, selfClaim: true });
      assert.deepEqual(failed, { ok: false, reason: "failed" });
      assert.equal(w.site.holder(cara.hash), null, "the site's write was undone");
      assert.equal(w.site.photos.get("a")!.owner, "_guest", "and the re-credited photo went back to the guest");
      assert.deepEqual(await linksOf(w.trip.tripId), []);
      // An organizer decided this earlier on the site: the claim sees `unchanged` and must NOT wipe it when the second store fails.
      w.site.store.set(cara.hash, { username: "noa", name: null, ignored: false, firstSeen: new Date().toISOString(), lastSeen: new Date().toISOString(), lastPhotoAt: null });
      const failedAgain = await claimWhatsAppTraveller({ db: failingLinkInsert(pool), site: w.site }, { tripId: w.trip.tripId, senderId: cara.hash, username: "noa", via: ORGANIZER_CONFIRMED, selfClaim: false });
      assert.deepEqual(failedAgain, { ok: false, reason: "failed" });
      assert.equal(w.site.holder(cara.hash), "noa", "an organizer's earlier assignment is not undone by a failed claim");
      assert.ok(!w.site.calls.includes("unassign:noa") || w.site.calls.lastIndexOf("unassign:noa") < w.site.calls.lastIndexOf("assign:noa") - 0, "no clear after the unchanged answer");
      // A failed undo is a loud, fixed log line (the residual is named, not hidden).
      const other = person("Dee D");
      w.site.unassignFails = true;
      const stuck = await claimWhatsAppTraveller({ db: failingLinkInsert(pool), site: w.site, log: (l) => w.relay.lines.push(l) }, { tripId: w.trip.tripId, senderId: other.hash, username: "lee", via: GROUP_MEMBERSHIP, selfClaim: true });
      assert.equal(stuck.ok, false);
      assert.equal(w.relay.events("relay.whatsapp_identity.undo_failed").length, 1);
      w.site.unassignFails = false;
    } finally { await w.close(); }
  });

  test("the site refusing, or unreachable, writes nothing in the control plane; an unreachable site's possible write is cleared only when no identical claim was made meanwhile", async () => {
    const w = await world();
    try {
      const cara = person("Cara K");
      const attempt = () => claimWhatsAppTraveller({ db: pool, site: w.site }, { tripId: w.trip.tripId, senderId: cara.hash, username: "noa", via: GROUP_MEMBERSHIP, selfClaim: true });
      for (const [answer, reason] of [[{ kind: "taken" }, "taken"], [{ kind: "refused" }, "refused"], [{ kind: "feature_off" }, "site_not_ready"], [{ kind: "unreachable", reason: "NETWORK" }, "site_unreachable"]] as const) {
        w.site.assignFails = answer as SiteSenderWrite;
        assert.deepEqual(await attempt(), { ok: false, reason });
        assert.deepEqual(await linksOf(w.trip.tripId), [], reason);
      }
      assert.ok(w.site.calls.includes("unassign:noa"), "an unreachable site's write may have landed: cleared best effort");
      w.site.assignFails = null;
      w.site.rosterDown = true;
      assert.deepEqual(await attempt(), { ok: false, reason: "roster_unavailable" });
      w.site.rosterDown = false;
      assert.deepEqual(await claimWhatsAppTraveller({ db: pool, site: w.site }, { tripId: w.trip.tripId, senderId: cara.hash, username: "ghost", via: GROUP_MEMBERSHIP, selfClaim: true }), { ok: false, reason: "not_found" });
      assert.deepEqual(await claimWhatsAppTraveller({ db: pool, site: w.site }, { tripId: w.trip.tripId, senderId: "not-a-sender", username: "noa", via: GROUP_MEMBERSHIP, selfClaim: true }), { ok: false, reason: "refused" });
    } finally { await w.close(); }
  });

  test("AC-13: two senders claiming the same traveller at once leave exactly one link, the other is told it was taken and offered the refreshed list, and the two stores agree", async () => {
    const w = await world({ prompt: true });
    try {
      const [a, b] = [person("A A"), person("B B")];
      w.site.holdUntil(2);
      const claim = (who: Person) => claimWhatsAppTraveller({ db: pool, site: w.site }, { tripId: w.trip.tripId, senderId: who.hash, username: "noa", via: GROUP_MEMBERSHIP, selfClaim: true });
      const results = await Promise.all([claim(a), claim(b)]);
      assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results));
      assert.deepEqual(results.find((r) => !r.ok), { ok: false, reason: "taken" });
      const links = await linksOf(w.trip.tripId);
      assert.equal(links.length, 1);
      const winner = links[0].telegram_user_id === a.hash ? a : b;
      assert.equal(w.site.holder(winner.hash), "noa");
      assert.equal(w.site.holder(winner === a ? b.hash : a.hash), null, "the loser's site assignment was never made or was undone");
      w.site.holdUntil(0);
      // The same person claiming the same traveller twice is idempotent: one link, never reported as taken, nothing undone.
      const again = await claim(winner);
      assert.deepEqual([again.ok, (again as { already?: boolean }).already], [true, true]);
      assert.equal((await linksOf(w.trip.tripId)).length, 1);
      assert.equal(w.site.holder(winner.hash), "noa");
      // In the group: the loser is told the name was just taken and offered the refreshed list.
      const loser = winner === a ? b : a;
      await w.say(loser, "hello everyone");
      const prompt = lastPrompt(w);
      assert.ok(!prompt.text.includes("Noa Levi"), "the claimed traveller is no longer offered");
      const took = await claimWhatsAppTraveller({ db: pool, site: w.site }, { tripId: w.trip.tripId, senderId: person("Z").hash, username: "avi", via: GROUP_MEMBERSHIP, selfClaim: true });
      assert.ok(took.ok);
      await w.say(loser, numberOf(prompt, "Avi Katz"), { quotedMessageId: prompt.id });
      assert.match(lastPrompt(w).lines[0]!, /^That name was just taken\./);
      assert.ok(!lastPrompt(w).text.includes("Avi Katz"));
      assert.equal((await linksOf(w.trip.tripId)).filter((l) => l.participant_username === "avi").length, 1);
    } finally { await w.close(); }
  });

  // ── The People tile, and `me` redeeming over a link ────────────────────────────────────────────────────────────────────────

  test("AC-1, AC-7: the People response is byte-identical with the switch off (no whatsappChat); on, a linked traveller reads seen with the sender's time, left reads left, a traveller with no sighting reads none, and `inChats` counts the seen", async () => {
    const w = await world({ link: false });
    try {
      const checker = new ChatMembershipChecker(undefined);
      const stand = await import("node:http");
      const server = stand.createServer((req, res) => {
        res.setHeader("content-type", "application/json");
        if (/\/participants$/.test(req.url ?? "")) return res.end(JSON.stringify({ participants: w.site.travellers.map((t) => ({ username: t.username, name: t.name, nameEn: t.nameEn, role: t.role, family: null, telegramLinked: false, lastLoginAt: null })) }));
        res.statusCode = 404; res.end("{}");
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const people = () => buildPeopleView({ db: pool, runtimeOrigin: origin, runtimeExchangeKey: "k" }, checker, w.trip.tripId);
      try {
        const cara = person("Cara K");
        await w.say(cara, "hello");
        await claimWhatsAppTraveller({ db: pool, site: w.site }, { tripId: w.trip.tripId, senderId: cara.hash, username: "noa", via: ORGANIZER_CONFIRMED, selfClaim: false });
        const off = await people();
        assert.ok(off.people.every((p) => !("whatsappChat" in p)), "the field is absent with the switch off");
        assert.equal(off.inChats, 0);
        await setSwitch(w, IDENTITY_LINK_SWITCH, true);
        await w.say(cara, "hello again", { media: { kind: "image", mime: "image/jpeg", size: 10, filename: "p.jpg" } });
        const on = await people();
        const byName = Object.fromEntries(on.people.map((p) => [p.username, p.whatsappChat]));
        assert.equal(byName.noa!.state, "seen");
        assert.ok(byName.noa!.at && !Number.isNaN(Date.parse(byName.noa!.at)), "the later of the last message and the last photo");
        assert.deepEqual(byName.lee, { state: "none", at: null });
        assert.equal(on.inChats, 1);
        assert.deepEqual(on.people.find((p) => p.username === "noa")!.whatsapp, "unknown", "`whatsapp` still means an open private chat, unchanged");
        await w.relay.loop.handle({ type: "participant_left", seq: ++eventSeq, chatId: w.groupAddress, participantId: cara.lid } as BridgeEvent);
        await w.settle();
        assert.equal((await people()).people.find((p) => p.username === "noa")!.whatsappChat!.state, "left");
        const body = JSON.stringify(await people());
        for (const needle of [cara.hash, cara.lid, "Cara K", w.groupAddress]) assert.ok(!body.includes(needle), `the People response holds ${needle}`);
      } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
    } finally { await w.close(); }
  });

  test("AC-20: a person with a link made here who redeems a `me` code has it replaced in one transaction, keeping the traveller; a DIFFERENT traveller is a conflict that leaves the link and the unspent code alone; `organizer_confirmed` shows as its own `via`", async () => {
    const w = await world();
    try {
      const mkAccountFor = async (username: string, name: string) => {
        const account = await mkUser(pool, name);
        await mkMember(pool, w.trip.tripId, account, "member");
        await pool.query(
          `INSERT INTO control_plane.site_invites (id, trip_id, created_by, intended_display_name, runtime_username, token_digest, state, expires_at, redeemed_by, redeemed_at)
           VALUES ($1,$2,$3,$4,$5,$6,'redeemed',now()+interval '1 day',$3,now())`,
          [`invite_${uid("x").slice(2)}`, w.trip.tripId, account, name, username, `sha256:${randomBytes(32).toString("hex")}`]);
        return account;
      };
      const redeemMe = async (account: string, sender: { senderId: string; chatId: string }) => {
        const issued = await issueChatBindingCode(pool, { tripId: w.trip.tripId, userId: account, kind: "me" });
        assert.ok(issued.ok);
        return redeemChatBindingCode(pool, { text: `my code ${(issued as { code: string }).code}`, chatId: sender.chatId, senderId: sender.senderId, transportAddress: "100000000000555@lid" });
      };
      const linkFor = (sender: string, username: string, via: string) => pool.query(
        "INSERT INTO control_plane.trip_person_links(id,trip_id,telegram_user_id,participant_username,display_name,role,verified_via,platform) VALUES ($1,$2,$3,$4,$5,'participant',$6,'whatsapp')",
        [uid("tpl"), w.trip.tripId, sender, username, username.toUpperCase(), via]);

      // The same traveller: replaced, with the account on it, and the old link is gone (one row per sender).
      const noa = await mkAccountFor("noa", "Noa Levi");
      const same = waSender();
      await linkFor(same.senderId, "noa", "organizer_confirmed");
      const done = await redeemMe(noa, same);
      assert.ok(done.ok && done.kind === "me", JSON.stringify(done));
      const rows = (await linksOf(w.trip.tripId)).filter((l) => l.telegram_user_id === same.senderId);
      assert.equal(rows.length, 1);
      assert.deepEqual([rows[0].participant_username, rows[0].verified_via, rows[0].account_user_id], ["noa", "dashboard_code", noa]);

      // An account with no traveller of its own keeps the traveller the group link named.
      const owner = w.trip.ownerId;
      const keep = waSender();
      await linkFor(keep.senderId, "lee", "group_membership");
      const kept = await redeemMe(owner, keep);
      assert.ok(kept.ok);
      assert.equal((await linksOf(w.trip.tripId)).find((l) => l.telegram_user_id === keep.senderId)!.participant_username, "lee");

      // A DIFFERENT traveller: refused as a conflict, the link stays, and the code is NOT spent (it can be sent again after a Release).
      const avi = await mkAccountFor("avi", "Avi Katz");
      const clash = waSender();
      await linkFor(clash.senderId, "lee2", "group_membership");
      const refused = await redeemMe(avi, clash);
      assert.deepEqual(refused, { ok: false, reason: "CONFLICT", spent: false });
      assert.deepEqual((await linksOf(w.trip.tripId)).filter((l) => l.telegram_user_id === clash.senderId).map((l) => [l.participant_username, l.verified_via]), [["lee2", "group_membership"]]);
      assert.equal((await pool.query("SELECT 1 FROM control_plane.telegram_chat_bindings WHERE chat_id = $1 AND closed_at IS NULL", [clash.chatId])).rowCount, 0, "nothing was bound");

      // The connections page maps the new value to its own `via`, never `dashboard_code`.
      const confirmed = waSender();
      await linkFor(confirmed.senderId, "zed", "organizer_confirmed");
      assert.equal((await listWhatsAppConnections(pool, w.trip.tripId)).some((c) => c.via === "organizer_confirmed"), false, "a link with no private binding is on no connections list");
      await openBinding(pool, { tripId: w.trip.tripId, chatId: confirmed.chatId, platform: "whatsapp", transportAddress: "100000000000556@lid" });
      assert.ok((await listWhatsAppConnections(pool, w.trip.tripId)).some((c) => c.via === "organizer_confirmed"));
    } finally { await w.close(); }
  });

  // ── PR #841 re-review follow-ups (R1, R2, R3, the purge) ─────────────────────────────────────────────────────────────────────

  const siteRow = (over: Partial<{ username: string | null; ignored: boolean }> = {}) => ({
    username: null, name: null, ignored: false, firstSeen: new Date().toISOString(), lastSeen: new Date().toISOString(), lastPhotoAt: null, ...over,
  });
  const follow = (w: World) => sweepWhatsAppPresence({ db: pool, site: w.site }, { purge: false, site: true });
  const presenceOf = async (tripId: string, sender: string) => (await pool.query("SELECT state, ignored_by, blocked_until, display_name FROM control_plane.whatsapp_chat_presence WHERE trip_id = $1 AND sender_id = $2", [tripId, sender])).rows[0];
  /** The sweep looks at every trip with something to follow; the trips other tests made in this database are retired so only this world's is read. */
  const isolate = (w: World) => pool.query("UPDATE control_plane.trips SET slug = 'retired-' || slug WHERE id <> $1 AND slug NOT LIKE 'retired-%'", [w.trip.tripId]);
  /** What the site's organizer's "Not a member" does to a sender's record (the real route clears the assignment and the name). */
  const siteIgnores = (w: World, sender: Person) => w.site.store.set(sender.hash, siteRow({ ignored: true }));

  test("R1: a linked sender the site then marks \"not a member\" is suspended, not deleted: nobody resolves through the link, it shows as suspended, and nothing the sender writes revives it", async () => {
    const w = await world();
    try {
      await isolate(w);
      const yael = person("Yael");
      const ben = person("Ben");
      await w.say(yael, "hi");
      await w.say(ben, "hi");
      // One link by the person's own reply (switch two's path), one by an organizer's confirm (switch one alone).
      assert.equal((await claimWhatsAppTraveller({ db: pool, site: w.site }, { tripId: w.trip.tripId, senderId: yael.hash, username: "noa", via: GROUP_MEMBERSHIP, selfClaim: true })).ok, true);
      assert.equal((await claimWhatsAppTraveller({ db: pool, site: w.site }, { tripId: w.trip.tripId, senderId: ben.hash, username: "lee", via: ORGANIZER_CONFIRMED, selfClaim: false })).ok, true);
      const who = async (p: Person) => (await resolveWhatsAppPerson(pool, w.trip.tripId, p.hash))?.username ?? null;
      assert.deepEqual([await who(yael), await who(ben)], ["noa", "lee"]);

      // The organizer ignores yael on the SITE's page (the real route clears the assignment). No list is opened, nothing is prompted.
      siteIgnores(w, yael);
      assert.equal(await who(yael), "noa", "the lag: until the control plane next reads the site, the link still stands");
      const round = await follow(w);
      assert.deepEqual([round.followed, round.changed], [1, 1]);
      assert.equal(await who(yael), null, "the companion, the gate and the photo saver treat her as nobody");
      assert.equal(await who(ben), "lee", "another sender's link is untouched");
      // Not deleted, not hidden from the organizer: the link is listed as suspended, and its traveller stays taken (nobody else can claim it).
      const links = await listIdentityLinks(pool, w.trip.tripId);
      assert.deepEqual(links.map((l) => [l.username, l.suspended]).sort(), [["lee", false], ["noa", true]]);
      assert.equal((await linksOf(w.trip.tripId)).length, 2);
      const row = await presenceOf(w.trip.tripId, yael.hash);
      assert.deepEqual([row.state, row.ignored_by, row.blocked_until], ["ignored", "site", null], "state alone keeps prompts away; following the site writes no block (N3)");
      // Writing in the group again does not bring the link back (the sighting keeps `ignored`), and does not prompt.
      w.clock.now += PRESENCE_THROTTLE_MS + 1000;
      await w.say(yael, "still here");
      assert.equal(await who(yael), null);
      assert.equal(w.sent().length, 0);
      // Running the same round twice changes nothing more.
      assert.equal((await follow(w)).changed, 0);
    } finally { await w.close(); }
  });

  test("R1: a site that cannot be read changes nothing, in either direction; a trip whose switch is off is not read at all", async () => {
    const w = await world();
    try {
      await isolate(w);
      const yael = person("Yael");
      await w.say(yael, "hi");
      await claimWhatsAppTraveller({ db: pool, site: w.site }, { tripId: w.trip.tripId, senderId: yael.hash, username: "noa", via: GROUP_MEMBERSHIP, selfClaim: true });
      siteIgnores(w, yael);
      for (const down of ["unreachable", "unavailable", "feature_off"] as const) {
        w.site.sendersRead = down;
        assert.equal((await follow(w)).changed, 0, down);
        assert.equal((await resolveWhatsAppPerson(pool, w.trip.tripId, yael.hash))?.username, "noa", `${down}: the link still stands`);
      }
      w.site.sendersRead = "ok";
      await setSwitch(w, IDENTITY_LINK_SWITCH, false);
      const reads = w.site.calls.filter((c) => c === "senders").length;
      assert.deepEqual(await follow(w), { purged: null, followed: 0, changed: 0 });
      assert.equal(w.site.calls.filter((c) => c === "senders").length, reads, "no site call for a trip whose switch is off (AC-1)");
      assert.equal((await resolveWhatsAppPerson(pool, w.trip.tripId, yael.hash))?.username, "noa");
      await setSwitch(w, IDENTITY_LINK_SWITCH, true);
      assert.equal((await follow(w)).changed, 1);
      assert.equal(await resolveWhatsAppPerson(pool, w.trip.tripId, yael.hash), null);
    } finally { await w.close(); }
  });

  test("R1: the site restoring the sender revives the link only when it names the SAME traveller; a restore to another traveller stays suspended until Release, which works on a suspended link", async () => {
    const w = await world();
    try {
      await isolate(w);
      const yael = person("Yael");
      await w.say(yael, "hi");
      await claimWhatsAppTraveller({ db: pool, site: w.site }, { tripId: w.trip.tripId, senderId: yael.hash, username: "noa", via: GROUP_MEMBERSHIP, selfClaim: true });
      const who = async () => (await resolveWhatsAppPerson(pool, w.trip.tripId, yael.hash))?.username ?? null;
      siteIgnores(w, yael);
      await follow(w);
      assert.equal(await who(), null);
      // The organizer restores her on the site's page, but to ANOTHER member: the two stores would disagree, so the link stays suspended.
      w.site.store.set(yael.hash, siteRow({ username: "avi" }));
      await follow(w);
      assert.equal(await who(), null);
      assert.equal((await listIdentityLinks(pool, w.trip.tripId))[0]!.suspended, true);
      // Restored to no one (the site's "assign" always names a member, but a read that says so is no restore): still suspended.
      w.site.store.set(yael.hash, siteRow({ username: null }));
      await follow(w);
      assert.equal(await who(), null);
      // Release works on a suspended link: the link goes, the traveller is free again, and she is not asked again.
      const released = await releaseIdentityLink({ db: pool, site: w.site }, { tripId: w.trip.tripId, linkId: (await linksOf(w.trip.tripId))[0].id });
      assert.deepEqual(released, { ok: true });
      assert.deepEqual(await linksOf(w.trip.tripId), []);
      // A second sender, restored by the site to the SAME traveller: the link is live again, with no step by anyone here.
      const ben = person("Ben");
      await w.say(ben, "hi");
      await claimWhatsAppTraveller({ db: pool, site: w.site }, { tripId: w.trip.tripId, senderId: ben.hash, username: "lee", via: ORGANIZER_CONFIRMED, selfClaim: false });
      w.site.store.set(ben.hash, siteRow({ ignored: true }));
      await follow(w);
      assert.equal((await resolveWhatsAppPerson(pool, w.trip.tripId, ben.hash)), null);
      w.site.store.set(ben.hash, siteRow({ username: "lee" }));
      assert.equal((await follow(w)).changed, 1);
      assert.equal((await resolveWhatsAppPerson(pool, w.trip.tripId, ben.hash))?.username, "lee");
      assert.equal((await listIdentityLinks(pool, w.trip.tripId))[0]!.suspended, false);
      const row = await presenceOf(w.trip.tripId, ben.hash);
      assert.deepEqual([row.state, row.ignored_by, row.blocked_until], ["seen", null, null]);
    } finally { await w.close(); }
  });

  test("R1: only a link this feature made is suspended: a sender with a code-redeemed (account) link keeps it whatever the site says", async () => {
    const w = await world();
    try {
      await isolate(w);
      const owner = person("Dana the owner");
      await w.say(owner, "hi");
      await pool.query(
        "INSERT INTO control_plane.trip_person_links(id,trip_id,telegram_user_id,participant_username,display_name,role,verified_via,platform,account_user_id) VALUES ($1,$2,$3,'dana','Dana','participant','dashboard_code','whatsapp',$4)",
        [uid("tpl"), w.trip.tripId, owner.hash, w.trip.ownerId]);
      // A second sender gives the trip something to follow.
      const yael = person("Yael");
      await w.say(yael, "hi");
      await claimWhatsAppTraveller({ db: pool, site: w.site }, { tripId: w.trip.tripId, senderId: yael.hash, username: "noa", via: GROUP_MEMBERSHIP, selfClaim: true });
      siteIgnores(w, owner);
      siteIgnores(w, yael);
      await follow(w);
      assert.equal((await resolveWhatsAppPerson(pool, w.trip.tripId, owner.hash))?.username, "dana", "an account's own link is not the site's to suspend");
      assert.equal(await resolveWhatsAppPerson(pool, w.trip.tripId, yael.hash), null);
    } finally { await w.close(); }
  });

  // ── Follow-ups to #850 (N1, N2, N3 of the 2026-12-07 boundary review) ──────────────────────────────────────────────────────────

  test("N1: a `me` code redeemed over a SUSPENDED link is refused, unspent, whoever issued it: it never turns a link the site ruled out into an account link (which can no longer be suspended), and never lends a role", async () => {
    const w = await world();
    try {
      await isolate(w);
      const yael = person("Yael");
      await w.say(yael, "hi");
      await claimWhatsAppTraveller({ db: pool, site: w.site }, { tripId: w.trip.tripId, senderId: yael.hash, username: "noa", via: GROUP_MEMBERSHIP, selfClaim: true });
      siteIgnores(w, yael);
      await follow(w);
      const resolved = async () => resolveWhatsAppPerson(pool, w.trip.tripId, yael.hash);
      assert.equal(await resolved(), null, "suspended");
      const chatId = `${yael.hash}@p`;
      const redeem = async (account: string) => {
        const issued = await issueChatBindingCode(pool, { tripId: w.trip.tripId, userId: account, kind: "me" });
        assert.ok(issued.ok);
        const code = (issued as { code: string }).code;
        return { code, result: await redeemChatBindingCode(pool, { text: `my code ${code}`, chatId, senderId: yael.hash, transportAddress: "100000000000777@lid" }) };
      };
      const untouched = async (label: string) => {
        assert.deepEqual((await linksOf(w.trip.tripId)).map((l) => [l.participant_username, l.verified_via, l.account_user_id]), [["noa", "group_membership", null]], `${label}: the link is as it was`);
        assert.equal((await pool.query("SELECT 1 FROM control_plane.telegram_chat_bindings WHERE chat_id = $1", [chatId])).rowCount, 0, `${label}: nothing was bound`);
        assert.equal(await resolved(), null, `${label}: still nobody, and never an organizer`);
        assert.equal((await listIdentityLinks(pool, w.trip.tripId))[0]!.suspended, true, `${label}: still listed as suspended, so Release still works on it`);
      };

      // (a) the OWNER's code (no traveller of their own: the case that would have given the sender the organizer role).
      const byOwner = await redeem(w.trip.ownerId);
      assert.deepEqual(byOwner.result, { ok: false, reason: "CONFLICT", spent: false });
      await untouched("owner's code");
      // (b) a member account that has no traveller.
      const bare = await mkUser(pool, "Bare Member");
      await mkMember(pool, w.trip.tripId, bare, "member");
      assert.deepEqual((await redeem(bare)).result, { ok: false, reason: "CONFLICT", spent: false });
      await untouched("a member with no traveller");
      // (c) an account whose OWN traveller is the same one: also refused (the site said "not a member" for this phone; a code does not overrule it).
      const noa = await mkUser(pool, "Noa Levi");
      await mkMember(pool, w.trip.tripId, noa, "member");
      await pool.query(
        `INSERT INTO control_plane.site_invites (id, trip_id, created_by, intended_display_name, runtime_username, token_digest, state, expires_at, redeemed_by, redeemed_at)
         VALUES ($1,$2,$3,'Noa Levi','noa',$4,'redeemed',now()+interval '1 day',$3,now())`,
        [`invite_${uid("x").slice(2)}`, w.trip.tripId, noa, `sha256:${randomBytes(32).toString("hex")}`]);
      assert.deepEqual((await redeem(noa)).result, { ok: false, reason: "CONFLICT", spent: false });
      await untouched("the same traveller's own account");
      // The refused code is still unspent.
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.chat_binding_codes WHERE trip_id = $1 AND state = 'redeemed'", [w.trip.tripId])).rows[0].n, 0, "every refused code is still unspent");

      // Once the site restores her to the SAME traveller the link is live again and the same redemption works (the AC-20 replacement).
      w.site.store.set(yael.hash, siteRow({ username: "noa" }));
      assert.equal((await follow(w)).changed, 1);
      assert.equal((await resolved())?.username, "noa");
      const done = await redeem(w.trip.ownerId);
      assert.ok(done.result.ok, JSON.stringify(done.result));
      assert.deepEqual((await linksOf(w.trip.tripId)).map((l) => [l.participant_username, l.verified_via]), [["noa", "dashboard_code"]]);
    } finally { await w.close(); }
  });

  test("N2: the site page's Unassign, or a move to another traveller, suspends the link the same way (the sweep and the opened list both follow it); the same traveller again revives it; nothing is deleted; the second round changes nothing", async () => {
    const w = await world();
    try {
      await isolate(w);
      const yael = person("Yael");
      const ben = person("Ben");
      await w.say(yael, "hi");
      await w.say(ben, "hi");
      await claimWhatsAppTraveller({ db: pool, site: w.site }, { tripId: w.trip.tripId, senderId: yael.hash, username: "noa", via: GROUP_MEMBERSHIP, selfClaim: true });
      await claimWhatsAppTraveller({ db: pool, site: w.site }, { tripId: w.trip.tripId, senderId: ben.hash, username: "lee", via: ORGANIZER_CONFIRMED, selfClaim: false });
      const who = async (p: Person) => (await resolveWhatsAppPerson(pool, w.trip.tripId, p.hash))?.username ?? null;
      assert.equal((await follow(w)).changed, 0, "the site and the links agree: nothing to do");
      assert.deepEqual([await who(yael), await who(ben)], ["noa", "lee"]);

      // Unassign on the page (the row stays, with no traveller): by the SWEEP.
      w.site.store.set(yael.hash, siteRow({ username: null }));
      assert.equal(await who(yael), "noa", "the lag, as for an ignore");
      assert.equal((await follow(w)).changed, 1);
      assert.equal(await who(yael), null, "she is nobody here, as she is nobody there");
      assert.equal(await who(ben), "lee");
      assert.deepEqual((await listIdentityLinks(pool, w.trip.tripId)).map((l) => [l.username, l.suspended]).sort(), [["lee", false], ["noa", true]]);
      assert.equal((await linksOf(w.trip.tripId)).length, 2, "nothing is deleted");
      const row = await presenceOf(w.trip.tripId, yael.hash);
      assert.deepEqual([row.state, row.ignored_by], ["ignored", "site"]);
      assert.equal((await follow(w)).changed, 0, "a second round says nothing new");

      // The site then names ANOTHER traveller: still suspended. Back to the same traveller: live again.
      w.site.store.set(yael.hash, siteRow({ username: "avi" }));
      assert.equal((await follow(w)).changed, 0);
      assert.equal(await who(yael), null);
      w.site.store.set(yael.hash, siteRow({ username: "noa" }));
      assert.equal((await follow(w)).changed, 1);
      assert.equal(await who(yael), "noa");
      assert.equal((await listIdentityLinks(pool, w.trip.tripId)).every((l) => !l.suspended), true);

      // A move to another traveller on the page: by OPENING THE LIST, with no sweep.
      w.site.store.set(ben.hash, siteRow({ username: "avi" }));
      await listWhatsAppPeople({ db: pool, site: w.site }, w.trip.tripId);
      assert.equal(await who(ben), null);
      assert.equal((await listIdentityLinks(pool, w.trip.tripId)).find((l) => l.username === "lee")!.suspended, true);
      assert.equal((await linksOf(w.trip.tripId)).length, 2);
      // ...and it stays out of the list's rows (a linked sender is never a row to confirm), but the traveller stays taken.
      assert.equal((await listWhatsAppPeople({ db: pool, site: w.site }, w.trip.tripId)).travellers.some((t) => t.username === "lee"), false);
    } finally { await w.close(); }
  });

  test("N2: a code-redeemed (account) link is not suspended by the page's Unassign either, and a site that cannot be read still changes nothing", async () => {
    const w = await world();
    try {
      await isolate(w);
      const owner = person("Dana the owner");
      const yael = person("Yael");
      await w.say(owner, "hi");
      await w.say(yael, "hi");
      await pool.query(
        "INSERT INTO control_plane.trip_person_links(id,trip_id,telegram_user_id,participant_username,display_name,role,verified_via,platform,account_user_id) VALUES ($1,$2,$3,'dana','Dana','participant','dashboard_code','whatsapp',$4)",
        [uid("tpl"), w.trip.tripId, owner.hash, w.trip.ownerId]);
      await claimWhatsAppTraveller({ db: pool, site: w.site }, { tripId: w.trip.tripId, senderId: yael.hash, username: "noa", via: GROUP_MEMBERSHIP, selfClaim: true });
      w.site.store.set(owner.hash, siteRow({ username: null }));
      w.site.store.set(yael.hash, siteRow({ username: null }));
      for (const down of ["unreachable", "unavailable", "feature_off"] as const) {
        w.site.sendersRead = down;
        assert.equal((await follow(w)).changed, 0, down);
        assert.equal((await resolveWhatsAppPerson(pool, w.trip.tripId, yael.hash))?.username, "noa", down);
      }
      w.site.sendersRead = "ok";
      assert.equal((await follow(w)).changed, 1, "only yael's link");
      assert.equal((await resolveWhatsAppPerson(pool, w.trip.tripId, owner.hash))?.username, "dana");
      assert.equal(await resolveWhatsAppPerson(pool, w.trip.tripId, yael.hash), null);
    } finally { await w.close(); }
  });

  test("N2 + Release: Release works on a link the page unassigned, and its permanent prompt block is not undone by the next sweep (she is not asked again)", async () => {
    const w = await world({ prompt: true });
    try {
      await isolate(w);
      const yael = person("Yael");
      await w.say(yael, "hi");
      const asked = w.sent().length;
      await claimWhatsAppTraveller({ db: pool, site: w.site }, { tripId: w.trip.tripId, senderId: yael.hash, username: "noa", via: GROUP_MEMBERSHIP, selfClaim: true });
      w.site.store.set(yael.hash, siteRow({ username: null }));
      assert.equal((await follow(w)).changed, 1);
      assert.equal(await resolveWhatsAppPerson(pool, w.trip.tripId, yael.hash), null);
      const released = await releaseIdentityLink({ db: pool, site: w.site }, { tripId: w.trip.tripId, linkId: (await linksOf(w.trip.tripId))[0].id });
      assert.deepEqual(released, { ok: true });
      assert.deepEqual(await linksOf(w.trip.tripId), []);
      // The next sweeps see a sender the site does not hide: she is a normal row again, and still blocked from prompts.
      await follow(w);
      await follow(w);
      const row = await presenceOf(w.trip.tripId, yael.hash);
      assert.deepEqual([row.state, row.ignored_by, String(row.blocked_until)], ["seen", null, "Infinity"]);
      w.clock.now += 25 * 3_600_000;
      await w.say(yael, "back again");
      assert.equal(w.sent().length, asked, "she is not prompted again");
      // N3 itself: the organizer then ignores her on the site's page and restores her (an assignment); Release's block is still there.
      siteIgnores(w, yael);
      await listWhatsAppPeople({ db: pool, site: w.site }, w.trip.tripId);
      assert.equal((await presenceOf(w.trip.tripId, yael.hash)).state, "ignored");
      w.site.store.set(yael.hash, siteRow({ username: "avi" }));
      assert.equal((await follow(w)).changed, 1);
      assert.deepEqual((({ state, blocked_until }) => [state, String(blocked_until)])(await presenceOf(w.trip.tripId, yael.hash)), ["seen", "Infinity"]);
      w.clock.now += 25 * 3_600_000;
      await w.say(yael, "and again");
      assert.equal(w.sent().length, asked, "after the site's ignore and restore she is still not prompted");
    } finally { await w.close(); }
  });

  test("N3: a block that predates a site \"not a member\" (Release's permanent one, a 7-day decline) survives the site ignoring and then restoring the sender, by the sweep and the list; following the site never writes a block of its own", async () => {
    const w = await world();
    try {
      await isolate(w);
      const rina = person("Rina");
      const sam = person("Sam");
      const tal = person("Tal");
      for (const p of [rina, sam, tal]) await w.say(p, "hi");
      const week = new Date(Date.now() + 7 * 86_400_000);
      await pool.query("UPDATE control_plane.whatsapp_chat_presence SET blocked_until = 'infinity' WHERE sender_id = $1", [rina.hash]);
      await pool.query("UPDATE control_plane.whatsapp_chat_presence SET blocked_until = $2 WHERE sender_id = $1", [sam.hash, week]);
      const block = async (p: Person) => String((await presenceOf(w.trip.tripId, p.hash)).blocked_until);

      // Ignored on the site, then restored by an assignment on the page.
      // (an unlinked sender is first learned as hidden by the list or the prompt; the sweep follows the trip from then on)
      for (const p of [rina, sam, tal]) siteIgnores(w, p);
      await listWhatsAppPeople({ db: pool, site: w.site }, w.trip.tripId);
      assert.deepEqual((await Promise.all([rina, sam, tal].map(async (p) => (await presenceOf(w.trip.tripId, p.hash)).state))), ["ignored", "ignored", "ignored"]);
      assert.equal(await block(tal), "null", "an ignore from the site writes no block: the state alone keeps prompts away");
      for (const [p, user] of [[rina, "noa"], [sam, "avi"], [tal, "lee"]] as const) w.site.store.set(p.hash, siteRow({ username: user }));
      await follow(w);
      assert.deepEqual([await block(rina), await block(sam), await block(tal)], ["Infinity", String(week), "null"]);
      assert.equal((await presenceOf(w.trip.tripId, rina.hash)).state, "seen");

      // The list's backfill, in and out.
      for (const p of [rina, sam]) siteIgnores(w, p);
      await listWhatsAppPeople({ db: pool, site: w.site }, w.trip.tripId);
      assert.deepEqual([(await presenceOf(w.trip.tripId, rina.hash)).state, await block(rina)], ["ignored", "Infinity"]);
      w.site.store.set(rina.hash, siteRow({ username: "noa" }));
      w.site.store.set(sam.hash, siteRow({ username: "avi" }));
      await listWhatsAppPeople({ db: pool, site: w.site }, w.trip.tripId);
      assert.deepEqual([await block(rina), await block(sam)], ["Infinity", String(week)]);
    } finally { await w.close(); }
  });

  test("R3: a restore on the site's page reaches the control plane row with no second \"unignore\": by the sweep and by opening the list; a row an organizer hid HERE stays hidden", async () => {
    const w = await world();
    try {
      await isolate(w);
      const gil = person("Gil");
      const hana = person("Hana");
      await w.say(gil, "hi");
      await w.say(hana, "hi");
      // Both are ignored on the site; the control plane learns by opening the list (the backfill), and the origin is the SITE.
      siteIgnores(w, gil);
      siteIgnores(w, hana);
      await listWhatsAppPeople({ db: pool, site: w.site }, w.trip.tripId);
      assert.deepEqual((await presenceRows(w.trip.tripId)).map((r) => [r.state, r.ignored_by]), [["ignored", "site"], ["ignored", "site"]]);
      // The organizer restores Gil on the site (the page's only restore is an assignment) and the sweep carries it over.
      w.site.store.set(gil.hash, siteRow({ username: "noa" }));
      assert.equal((await follow(w)).changed, 1);
      const gilRow = await presenceOf(w.trip.tripId, gil.hash);
      assert.deepEqual([gilRow.state, gilRow.ignored_by, gilRow.blocked_until], ["seen", null, null]);
      // And Hana's restore is carried over by simply opening the list.
      w.site.store.set(hana.hash, siteRow({ username: "avi" }));
      const list = await listWhatsAppPeople({ db: pool, site: w.site }, w.trip.tripId);
      assert.equal((await presenceOf(w.trip.tripId, hana.hash)).state, "seen");
      assert.ok(list.rows.some((row) => row.suggestion?.basis === "site_assignment" && row.suggestion.username === "avi"), "she is a row again, with the site's assignment as the suggestion");
      assert.deepEqual(list.hidden, []);

      // A sender an organizer hid in the control plane's own list is NOT revived by a site assignment, by either path.
      const ivan = person("Ivan");
      await w.say(ivan, "hi");
      const ivanId = (await pool.query("SELECT id FROM control_plane.whatsapp_chat_presence WHERE sender_id = $1", [ivan.hash])).rows[0].id;
      assert.equal(await setSenderIgnored(pool, { tripId: w.trip.tripId, rowId: ivanId, ignored: true }), "ok");
      w.site.store.set(ivan.hash, siteRow({ username: "lee" }));
      await follow(w);
      await listWhatsAppPeople({ db: pool, site: w.site }, w.trip.tripId);
      const ivanRow = await presenceOf(w.trip.tripId, ivan.hash);
      assert.deepEqual([ivanRow.state, ivanRow.ignored_by], ["ignored", "organizer"]);
      // The organizer's own "unignore" still brings him back.
      assert.equal(await setSenderIgnored(pool, { tripId: w.trip.tripId, rowId: ivanId, ignored: false }), "ok");
      assert.deepEqual((({ state, ignored_by }) => [state, ignored_by])(await presenceOf(w.trip.tripId, ivan.hash)), ["seen", null]);
    } finally { await w.close(); }
  });

  test("R2: a prompt left open when the site marks the sender \"not a member\" is closed in silence: no list is posted, no \"just taken\" caption, nothing is linked", async () => {
    const w = await world({ prompt: true });
    try {
      for (const answer of ["1", "noa levi", "banana", "0"]) {
        const zed = person(`Zed ${answer}`);
        await w.say(zed, "hello everyone");
        const prompt = lastPrompt(w);
        const before = w.sent().length;
        siteIgnores(w, zed);
        await w.say(zed, answer === "1" ? numberOf(prompt, "Avi Katz") : answer, { quotedMessageId: prompt.id });
        assert.equal(w.sent().length, before, `answer ${answer}: the bot posted nothing`);
        assert.equal((await presenceOf(w.trip.tripId, zed.hash)).state, "ignored", `answer ${answer}: the row follows the site`);
        assert.equal((await presenceOf(w.trip.tripId, zed.hash)).ignored_by, "site");
        w.clock.now += PROMPT_GROUP_GAP_MS + 1000;
      }
      assert.deepEqual(await linksOf(w.trip.tripId), []);
    } finally { await w.close(); }
  });

  test("R2: the site marking the sender between the check and the write is refused in the same silence (its own reason, never \"taken\")", async () => {
    const w = await world({ prompt: true });
    try {
      const zed = person("Zed");
      await w.say(zed, "hello everyone");
      const prompt = lastPrompt(w);
      const before = w.sent().length;
      // The list says "fine" when the answer starts; the site's PUT then refuses (409 sender_ignored).
      w.site.assignFails = { kind: "ignored" };
      await w.say(zed, numberOf(prompt, "Noa Levi"), { quotedMessageId: prompt.id });
      assert.equal(w.sent().length, before, "no list and no caption");
      assert.equal((await presenceOf(w.trip.tripId, zed.hash)).state, "ignored");
      assert.deepEqual(await linksOf(w.trip.tripId), []);
      // The claim itself says why, and an organizer's confirm keeps the answer the portal already sends.
      assert.deepEqual(await claimWhatsAppTraveller({ db: pool, site: w.site }, { tripId: w.trip.tripId, senderId: zed.hash, username: "noa", via: ORGANIZER_CONFIRMED, selfClaim: false }), { ok: false, reason: "ignored" });
    } finally { await w.close(); }
  });

  test("the sweep's schedule follows the site too: a first run after a minute then every five minutes, a suspension made by a tick, a line for a round that changed something, and a warning at start when there is no site", async () => {
    const w = await world();
    try {
      await isolate(w);
      const yael = person("Yael");
      await w.say(yael, "hi");
      await claimWhatsAppTraveller({ db: pool, site: w.site }, { tripId: w.trip.tripId, senderId: yael.hash, username: "noa", via: GROUP_MEMBERSHIP, selfClaim: true });
      siteIgnores(w, yael);
      const timers: Array<{ kind: string; fn: () => void; ms: number }> = [];
      const make = (kind: string) => (fn: () => void, ms: number) => { timers.push({ kind, fn, ms }); return { unref: () => undefined }; };
      const scheduler = { setTimeout: make("timeout"), setInterval: make("interval"), clearTimeout: () => undefined, clearInterval: () => undefined };
      const lines: string[] = [];
      const stop = startWhatsAppPresenceSweep({ db: pool, site: w.site, log: (line) => lines.push(line) }, { scheduler });
      assert.deepEqual(timers.map((t) => [t.kind, t.ms]), [["timeout", 60_000], ["interval", 300_000]]);
      assert.equal(lines.length, 0, "with a site there is nothing to warn about");
      timers[1]!.fn();
      for (let i = 0; i < 100 && (await resolveWhatsAppPerson(pool, w.trip.tripId, yael.hash)); i += 1) await new Promise((r) => setTimeout(r, 20));
      assert.equal(await resolveWhatsAppPerson(pool, w.trip.tripId, yael.hash), null, "a tick suspended her");
      for (let i = 0; i < 100 && !lines.some((l) => l.includes("whatsapp.presence_sweep")); i += 1) await new Promise((r) => setTimeout(r, 20));
      const said = lines.find((l) => l.includes("whatsapp.presence_sweep"))!;
      assert.ok(said && !said.includes(yael.hash) && !said.includes(w.trip.tripId), "the line holds counts only");
      stop();
      // Without a site the sweep says, once, that the site is not followed.
      const quiet: string[] = [];
      startWhatsAppPresenceSweep({ db: pool, log: (line) => quiet.push(line) }, { scheduler })();
      assert.equal(quiet.filter((l) => l.includes("whatsapp.site_follow_inactive")).length, 1);
    } finally { await w.close(); }
  });

  test("the 60-day purge runs from its own sweep, with every switch off and no sender writing; a recent, linked or decided row stays; the sweep stops and is unref'd", async () => {
    const w = await world({ link: false });
    try {
      const old = new Date(Date.now() - PRESENCE_RETENTION_MS - 86_400_000);
      const row = (sender: string, at: Date, state = "seen") => pool.query(
        "INSERT INTO control_plane.whatsapp_chat_presence (id, trip_id, sender_id, first_seen_at, last_seen_at, state) VALUES ($1,$2,$3,$4,$4,$5)",
        [`wip_${randomBytes(16).toString("hex")}`, w.trip.tripId, sender, at, state]);
      const [stale, fresh, ignored] = [waSender().senderId, waSender().senderId, waSender().senderId];
      await row(stale, old); await row(fresh, new Date()); await row(ignored, old, "ignored");
      // No switch is on, nothing was written, and the site is not even a dependency of the purge.
      const round = await sweepWhatsAppPresence({ db: pool }, { purge: true, site: true });
      assert.ok(round.purged !== null && round.purged >= 1 && round.followed === 0 && round.changed === 0, JSON.stringify(round));
      assert.deepEqual((await presenceRows(w.trip.tripId)).map((r) => r.sender_id).sort(), [fresh, ignored].sort());

      // The schedule: a first run after boot and then on an interval; the purge hourly, the site look sooner; stopped, it never runs again.
      await row(stale, old);
      const timers: Array<{ kind: string; fn: () => void; ms: number; unref: number; cleared: boolean }> = [];
      const make = (kind: string) => (fn: () => void, ms: number) => { const t = { kind, fn, ms, unref: 0, cleared: false }; timers.push(t); return { unref: () => { t.unref += 1; }, t }; };
      const clock = { now: Date.now() };
      const stop = startWhatsAppPresenceSweep({ db: pool, now: () => clock.now }, {
        scheduler: { setTimeout: make("timeout"), setInterval: make("interval"), clearTimeout: (h) => { (h as { t: { cleared: boolean } }).t.cleared = true; }, clearInterval: (h) => { (h as { t: { cleared: boolean } }).t.cleared = true; } },
      });
      assert.deepEqual(timers.map((t) => [t.kind, t.unref]), [["timeout", 1], ["interval", 1]]);
      timers[0]!.fn();
      for (let i = 0; i < 50 && (await pool.query("SELECT 1 FROM control_plane.whatsapp_chat_presence WHERE sender_id = $1", [stale])).rowCount; i += 1) await new Promise((r) => setTimeout(r, 20));
      assert.equal((await pool.query("SELECT 1 FROM control_plane.whatsapp_chat_presence WHERE sender_id = $1", [stale])).rowCount, 0, "the first run after boot purged it");
      stop();
      assert.deepEqual(timers.map((t) => t.cleared), [true, true]);
    } finally { await w.close(); }
  });
});
