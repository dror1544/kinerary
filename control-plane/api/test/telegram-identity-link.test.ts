/**
 * A Telegram group member says who they are on the trip, with one tap (docs/specs/sprint-9/x-telegram-identity-link.md).
 * Acceptance criteria AC-1 to AC-12, AC-14, AC-15, AC-18 to AC-20, the one writer (`claimTraveller`) and the migration.
 *
 * Everything runs against a real database (your own `cptest_<name>`), the real `TelegramIdentityLink`, and two stand-ins: a Telegram
 * client that records what the bot sent and answers `getChatMember`, and a trip SITE that enforces the real routes' rules (set only
 * where empty, an organizer refused, an id on another traveller refused, clear only if equal, credit only guest photos). The real site
 * routes are proved against a booted site in tests/telegram-identity-link-site.test.js and the gateway's in
 * control-plane/runtime-gateway/test/trip-identity.test.js. The routes are `PUT/DELETE participants/:u/telegram` and `POST photos/credit`.
 *
 * Producers: this suite drives the group trigger with a text and a photo message; the contract shape with two producers named in the
 * spec's brief (`phases[].planned` / `phases[].venues`) is not touched by this feature.
 */
import assert from "node:assert/strict";
import http from "node:http";
import { copyFile, mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type pg from "pg";
import { applyMigrations } from "../src/migrations.js";
import { removeMember } from "../src/member-removal.js";
import { digestTelegramId } from "../src/identity.js";
import { buildPeopleView, ChatMembershipChecker, type RosterPerson } from "../src/people.js";
import {
  claimTraveller, eligibleTravellers, fold, guessTraveller, listSelfLinks, matchTyped, reconcileSelfLinks, releaseSelfLink, TelegramIdentityLink,
  identityClaimNoticeText, INVITATION_TTL_MS, DECLINE_QUIET_MS, QUESTION_TTL_MS, type IdentitySite,
} from "../src/relay/telegram-identity.js";
import type { SiteIdentityWrite } from "../src/relay/trip-photo-gateway.js";
import type { TelegramClient } from "../src/relay/telegram-api.js";
import type { TelegramUpdate } from "../src/relay/normalize.js";
import { SavedPhotoIds, GUEST_PHOTOS_PER_SENDER } from "../src/relay/saved-photo-ids.js";
import { MEDIA_TTL_MS } from "../src/relay/media-store.js";
import { setFeatureSwitch } from "../src/feature-switches.js";
import { startTripBotPoller } from "../src/relay/poller.js";
import { FakeNotificationAdapter } from "../src/adapters/notification.js";
import { dispatchPendingTripNotifications } from "../src/outbox-dispatcher.js";
import type { WireMessageEvent } from "../src/relay/protocol.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { freshDatabase, MIGRATIONS_DIR, mkMember, mkTrip, mkUser, openBinding, uid, mkWhatsappTrip } from "./support/whatsapp-fixture.js";

const SKIP = !testDatabaseUrl();
const BOT_USERNAME = "Kinerary_test_bot";

// ── stand-ins ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** `viaLogin`: the id came from the interview or the agent key (the site's login id, `telegram_id`), not from a self-made claim. The real site answers
 *  an identical PUT "unchanged" for a claim and "already_linked" for a login id, so the stand-in does too. */
interface SiteTraveller { username: string; name: string; nameEn: string | null; role: "organizer" | "member"; telegramId: string | null; removed?: boolean; viaLogin?: boolean }

class StandInSite implements IdentitySite {
  travellers: SiteTraveller[] = [];
  guestPhotos = new Map<string, string>(); // photo id -> owner
  withNameEn = true;
  rosterDown = false;
  settingsDown = false;
  /** Reads of who holds ids answer normally this many times (counted from `holdersCalls = 0`), then fail like an unreadable site. */
  holdersCalls = 0;
  holdersFailAfter: number | null = null;
  /** Only the Nth read (counted from `holdersCalls = 0`) fails; the ones before and after answer. */
  holdersFailAt: number | null = null;
  /** Runs inside `setTelegramId`, before the site decides: a move of the id between the relay's read and its write. */
  beforeSet: (() => void) | null = null;
  setFails: SiteIdentityWrite | null = null;
  clearFails = false;
  /** A site that cannot say "unchanged" (an older gateway): the second identical write then looks like a plain success. */
  reportUnchanged = true;
  /** Holds each `setTelegramId` until this many callers have arrived: both have then passed the control plane's cheap check. */
  barrier = 0;
  private waiting: Array<() => void> = [];
  calls: string[] = [];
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
    return this.travellers.filter((t) => !t.removed).map((t) => ({
      username: t.username, name: t.name, ...(this.withNameEn ? { nameEn: t.nameEn } : {}), role: t.role, family: null, telegramLinked: t.telegramId !== null, lastLoginAt: null,
    }));
  }
  async telegramHolders(): Promise<Map<string, string> | null> {
    this.calls.push("holders");
    this.holdersCalls += 1;
    if (this.holdersFailAfter !== null && this.holdersCalls > this.holdersFailAfter) return null;
    if (this.holdersFailAt !== null && this.holdersCalls === this.holdersFailAt) return null;
    return this.settingsDown ? null : new Map(this.travellers.filter((t) => t.telegramId && !t.removed).map((t) => [t.telegramId!, t.username] as const));
  }
  async setTelegramId(_trip: string, username: string, telegramId: string): Promise<SiteIdentityWrite> {
    this.calls.push(`set:${username}`);
    this.beforeSet?.();
    await this.meet();
    if (this.setFails) return this.setFails;
    const t = this.travellers.find((x) => x.username === username && !x.removed);
    if (!t) return { kind: "unavailable" };
    if (t.role !== "member") return { kind: "refused" };
    if (t.telegramId === telegramId) return t.viaLogin ? { kind: "taken" } : this.reportUnchanged ? { kind: "ok", unchanged: true } : { kind: "ok" };
    if (t.telegramId !== null) return { kind: "taken" };
    if (this.travellers.some((x) => x.telegramId === telegramId)) return { kind: "taken" };
    t.telegramId = telegramId;
    return { kind: "ok" };
  }
  async clearTelegramId(_trip: string, username: string, telegramId: string): Promise<SiteIdentityWrite & { cleared?: boolean }> {
    this.calls.push(`clear:${username}`);
    if (this.clearFails) return { kind: "unreachable", reason: "NETWORK" };
    const t = this.travellers.find((x) => x.username === username);
    if (t && t.telegramId === telegramId) { t.telegramId = null; return { kind: "ok", cleared: true }; }
    return { kind: "ok", cleared: false };
  }
  async creditPhotos(_trip: string, username: string, ids: string[]): Promise<number> {
    this.calls.push(`credit:${username}`);
    let moved = 0;
    for (const id of ids) if (this.guestPhotos.get(id) === "_guest") { this.guestPhotos.set(id, username); moved += 1; }
    return moved;
  }
  idOf(username: string): string | null { return this.travellers.find((t) => t.username === username)?.telegramId ?? null; }
}

interface Sent { chatId: string; text: string; replyTo?: string; buttons: Array<{ text: string; data?: string; url?: string }> }

class StandInTelegram {
  sent: Sent[] = [];
  answers: Array<{ id: string; text?: string }> = [];
  /** Users who opened a private chat with the bot: only they can be messaged privately. */
  privateOk = new Set<string>();
  members = new Map<string, "in" | "out" | "unknown">();
  memberCalls = 0;
  async sendMessage(params: { chatId: string; text: string; replyTo?: string; replyMarkup?: { inline_keyboard: Array<Array<{ text: string; callback_data?: string; url?: string }>> } }) {
    if (!params.chatId.startsWith("-") && !this.privateOk.has(params.chatId)) return { ok: false, error: "Forbidden: bot can't initiate conversation with a user", permanent: true };
    this.sent.push({
      chatId: params.chatId, text: params.text, ...(params.replyTo ? { replyTo: params.replyTo } : {}),
      buttons: (params.replyMarkup?.inline_keyboard ?? []).flat().map((b) => ({ text: b.text, ...(b.callback_data ? { data: b.callback_data } : {}), ...(b.url ? { url: b.url } : {}) })),
    });
    return { ok: true, messageId: String(this.sent.length) };
  }
  async answerCallbackQuery(params: { callbackQueryId: string; text?: string }) { this.answers.push({ id: params.callbackQueryId, text: params.text }); }
  async getChatMemberState(chatId: string, userId: string): Promise<"in" | "out" | "unknown"> { this.memberCalls += 1; return this.members.get(`${chatId}:${userId}`) ?? "in"; }
  // What the poll loop itself needs of a Telegram client.
  queued: unknown[][] = [];
  async editMessageText() { return { ok: true }; }
  async sendChatAction() { /* no-op */ }
  async getChatInfo() { return null; }
  async getMe() { return { id: "7000000001", username: BOT_USERNAME }; }
  async getUpdates() { return this.queued.shift() ?? []; }
  async deleteWebhookIfPresent() { /* no-op */ }
  to(chatId: string) { return this.sent.filter((s) => s.chatId === chatId); }
  last(chatId: string) { return this.to(chatId).at(-1); }
}

// ── the world ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

let pool: pg.Pool;
let seq = 0;
const nextId = () => String(6_000_000_000 + (++seq) * 17);

interface World {
  tripId: string; group: string; site: StandInSite; tg: StandInTelegram; link: TelegramIdentityLink; logs: string[];
  clock: { now: number }; guestIds: Map<string, string[]>; dropped: string[]; ownerChats: string[];
}

async function world(options: { switchOn?: boolean; title?: string; ownerChats?: number } = {}): Promise<World> {
  const tripId = await mkTrip(pool, { title: options.title ?? "Alsace trip" });
  const group = `-100${String(5_000_000_000 + (++seq) * 13)}`;
  await openBinding(pool, { tripId, chatId: group, platform: "telegram" });
  if (options.switchOn !== false) {
    const result = await setFeatureSwitch(pool, { switch: "telegram_identity_link", enabled: true, scope: "trip", trip: tripId, live: true, by: "test" });
    assert.ok(result.ok);
  }
  const owner = await mkUser(pool, "Dana Owner");
  await mkMember(pool, tripId, owner, "owner");
  const ownerChats: string[] = [];
  for (let i = 0; i < (options.ownerChats ?? 0); i += 1) {
    const chat = nextId();
    ownerChats.push(chat);
    const user = i === 0 ? owner : await mkUser(pool, `Org ${i}`);
    if (i > 0) await mkMember(pool, tripId, user, "owner");
    await pool.query("INSERT INTO control_plane.telegram_organizer_links(id,user_id,telegram_subject_digest,verified_via) VALUES ($1,$2,$3,'enrollment_redemption')", [uid("tol"), user, digestTelegramId(chat)]);
    await openBinding(pool, { tripId, chatId: chat, platform: "telegram" });
  }
  const site = new StandInSite();
  site.travellers = [
    { username: "dana", name: "דנה", nameEn: "Dana Cohen", role: "organizer", telegramId: null },
    { username: "noa", name: "נועה לוי", nameEn: "Noa Levi", role: "member", telegramId: null },
    { username: "lee", name: "לי", nameEn: "Lee", role: "member", telegramId: null },
    { username: "avi", name: "אבי", nameEn: "Avi Katz", role: "member", telegramId: null },
  ];
  const tg = new StandInTelegram();
  const logs: string[] = [];
  const clock = { now: Date.now() };
  const guestIds = new Map<string, string[]>();
  const dropped: string[] = [];
  const link = new TelegramIdentityLink({
    db: pool, telegram: tg as unknown as TelegramClient, site, botUsername: () => BOT_USERNAME,
    recentGuestPhotos: (trip, user) => guestIds.get(`${trip}:${user}`) ?? [], dropTripConfig: (trip) => dropped.push(trip),
    now: () => clock.now, log: (line) => logs.push(line),
  });
  return { tripId, group, site, tg, link, logs, clock, guestIds, dropped, ownerChats };
}

let updateId = 0;
/** Hands one update to the identity link and waits for the work it started (the poller never waits: a slow site must not hold the loop). */
async function act(w: World, update: TelegramUpdate): Promise<boolean> {
  const consumed = await w.link.handle(update);
  await w.link.settled();
  return consumed;
}
function groupMessage(w: World, user: string, extra: Record<string, unknown> = {}, from: Record<string, unknown> = {}): TelegramUpdate {
  return {
    update_id: ++updateId,
    message: { message_id: ++updateId, chat: { id: w.group, type: "supergroup" }, from: { id: user, is_bot: false, first_name: "Someone", ...from }, text: "hello", ...extra },
  } as unknown as TelegramUpdate;
}
async function say(w: World, user: string, extra: Record<string, unknown> = {}, from: Record<string, unknown> = {}) {
  const handled = await act(w, groupMessage(w, user, extra, from));
  await w.link.settled();
  return handled;
}
function tapUpdate(user: string, data: string): TelegramUpdate {
  return { update_id: ++updateId, callback_query: { id: `cb${updateId}`, data, from: { id: user, is_bot: false, first_name: "X" } } } as unknown as TelegramUpdate;
}
const tokenOf = (data: string) => /^idl:([a-f0-9]{16}):/.exec(data)![1]!;
const links = async (tripId: string) => (await pool.query("SELECT * FROM control_plane.trip_person_links WHERE trip_id = $1 AND platform = 'telegram' ORDER BY created_at", [tripId])).rows;
const prompts = async (tripId: string) => (await pool.query("SELECT * FROM control_plane.telegram_identity_prompts WHERE trip_id = $1 ORDER BY created_at", [tripId])).rows;

/** The person writes in the group, has a private chat with the bot, and is asked: the question as the person sees it. */
async function asked(w: World, user: string, from: Record<string, unknown> = {}) {
  w.tg.privateOk.add(user);
  await say(w, user, {}, from);
  const question = w.tg.last(user);
  assert.ok(question, "the person was asked privately");
  return question;
}
const buttonFor = (q: Sent, name: string) => q.buttons.find((b) => b.text === name || b.text.endsWith(`: ${name}`))!;

describe("telegram identity link", { skip: SKIP }, () => {
  before(async () => { pool = await freshDatabase(); });
  after(async () => { await pool.end(); });

  // ── AC-1 ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  test("AC-1: with the switch off, unknown or unreadable nothing happens: no prompt, no group line, no Telegram call, no site call", async () => {
    const off = await world({ switchOn: false });
    off.tg.privateOk.add("42");
    await say(off, "42");
    await say(off, "42", { photo: [{ file_id: "p" }], text: undefined });
    assert.deepEqual([off.tg.sent.length, off.tg.memberCalls, off.site.calls.length], [0, 0, 0]);
    assert.equal((await prompts(off.tripId)).length, 0);
    // unreadable: the switch read throws -> off
    const broken = await world();
    const link = new TelegramIdentityLink({ db: pool, telegram: broken.tg as unknown as TelegramClient, site: broken.site, botUsername: () => BOT_USERNAME, switchOn: async () => { throw new Error("db down"); } });
    await link.handle(groupMessage(broken, "43"));
    await link.settled();
    assert.deepEqual([broken.tg.sent.length, broken.site.calls.length], [0, 0]);
    // unknown: a switch that was never set for this trip
    const never = await world({ switchOn: false });
    await say(never, "44");
    assert.equal(never.tg.sent.length, 0);
    assert.equal(never.site.calls.length, 0);
  });

  test("AC-1: a tap of ours with the switch off is answered with one fixed line and writes nothing", async () => {
    const w = await world();
    const user = nextId();
    const q = await asked(w, user);
    await pool.query("SELECT 1");
    await setFeatureSwitch(pool, { switch: "telegram_identity_link", enabled: false, scope: "trip", trip: w.tripId, live: true, by: "test" });
    await act(w, tapUpdate(user, buttonFor(q, "Lee").data!));
    assert.equal((await links(w.tripId)).length, 0);
    assert.equal(w.site.idOf("lee"), null);
  });

  // ── AC-2, AC-3 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  test("AC-2: a person with a private chat gets exactly one private question: a button per unclaimed MEMBER, none for the organizer, and 'none of these'; a second message sends nothing more", async () => {
    const w = await world();
    const user = nextId();
    w.tg.privateOk.add(user);
    const handled = await say(w, user, { photo: [{ file_id: "f" }], text: undefined, caption: undefined });
    assert.equal(handled, false, "a group message is never consumed: it is dispatched exactly as before");
    const question = w.tg.last(user)!;
    assert.match(question.text, /Who are you on Alsace trip\?/);
    assert.deepEqual(question.buttons.map((b) => b.text), ["Avi Katz", "Lee", "Noa Levi", "Someone else, or none of these"]);
    assert.ok(question.buttons.every((b) => /^idl:[a-f0-9]{16}:(\d|x)$/.test(b.data!)), "callback_data is an opaque token and an index");
    assert.ok(!question.buttons.some((b) => /dana|Dana|דנה/.test(b.text)), "the organizer is never offered");
    assert.equal(w.tg.to(w.group).length, 0, "nothing is posted in the group");
    await say(w, user);
    await say(w, user, { text: "again" });
    assert.equal(w.tg.sent.length, 1, "a second message inside 24 hours sends nothing more");
    w.clock.now += INVITATION_TTL_MS + 1000;
    await say(w, user);
    assert.equal(w.tg.sent.length, 2, "after 24 hours it may ask again");
  });

  test("AC-2: with no private chat Telegram refuses, so ONE reply in the group carries a URL button and names no traveller; a second person inside 15 minutes shares it", async () => {
    const w = await world();
    const a = nextId(); const b = nextId();
    await say(w, a, { message_id: 777 });
    const line = w.tg.last(w.group)!;
    assert.equal(line.replyTo, "777", "a reply to the person's own message");
    assert.equal(line.buttons.length, 1);
    assert.match(line.buttons[0]!.url!, new RegExp(`^https://t\\.me/${BOT_USERNAME}\\?start=ident_[a-f0-9]{16}$`));
    assert.equal(line.buttons[0]!.text, "Tell me who you are on this trip");
    for (const secret of ["Noa", "Lee", "Avi", "Dana", a, b]) assert.ok(!JSON.stringify(line).includes(secret), `the line names ${secret}`);
    await say(w, a);
    assert.equal(w.tg.to(w.group).length, 1, "not repeated for the same person");
    await say(w, b);
    assert.equal(w.tg.to(w.group).length, 1, "the group gets at most one invitation in 15 minutes");
    assert.equal((await prompts(w.tripId)).filter((p) => p.telegram_user_id === b).length, 0, "the second person's turn waits: no row was left");
    w.clock.now += 16 * 60_000;
    await say(w, b);
    assert.equal(w.tg.to(w.group).length, 2, "they get theirs when they next write after the gap");
  });

  test("AC-3: no prompt for a bot, the anonymous-admin placeholder, a channel post, a forward, an edit, a message with no content, or a person already linked in the control plane", async () => {
    const w = await world({ ownerChats: 1 });
    const user = nextId();
    w.tg.privateOk.add(user);
    await say(w, user, {}, { is_bot: true });
    await say(w, "1087968824");
    await say(w, user, { sender_chat: { id: -1002 } });
    await say(w, user, { forward_origin: { type: "user" } });
    await say(w, user, { forward_from: { id: 9 } });
    await say(w, user, { text: undefined });
    await act(w, { update_id: ++updateId, edited_message: { message_id: 1, chat: { id: w.group, type: "supergroup" }, from: { id: user, first_name: "X" }, text: "e" } } as unknown as TelegramUpdate);
    await w.link.settled();
    assert.equal(w.tg.sent.length, 0);
    // already linked in the control plane (any role), and an organizer by link
    const linked = nextId();
    w.tg.privateOk.add(linked);
    await pool.query("INSERT INTO control_plane.trip_person_links(id,trip_id,telegram_user_id,participant_username,display_name,role,verified_via) VALUES ($1,$2,$3,'noa','Noa','participant','interview_chat')", [uid("tpl"), w.tripId, linked]);
    await say(w, linked);
    assert.equal(w.tg.sent.length, 0);
    // (a person the SITE knows by id but the control plane has no link for IS asked: see the tests below)
  });

  // ── diagnosability: every early return of the group trigger leaves one counted line, with a fixed reason and no id ────────────────

  /** The parsed `relay.identity_link.skipped` lines. */
  const skipLines = (w: World) => w.logs.filter((l) => l.includes("relay.identity_link.skipped")).map((l) => JSON.parse(l) as Record<string, unknown>);
  /** Exactly the fixed fields: a line that carries nothing else cannot carry an id, a name, a chat id or a number. */
  function assertOnlyReason(w: World, reason: string, secrets: string[], count = 1): void {
    const lines = w.logs.filter((l) => l.includes("relay.identity_link.skipped") && l.includes(`"reason":"${reason}"`));
    assert.equal(lines.length, 1, `exactly one ${reason} line: ${JSON.stringify(w.logs)}`);
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    assert.deepEqual(Object.keys(parsed).sort(), ["count", "event", "level", "reason"], "only fixed fields");
    assert.equal(parsed.level, "info");
    assert.equal(parsed.count, count);
    for (const secret of [...secrets, w.tripId, w.group]) assert.ok(!lines[0]!.includes(secret), `the ${reason} line carries ${secret}`);
  }

  test("a sender who is not a human (a bot) leaves one not_a_human_sender line, no id", async () => {
    const w = await world();
    const user = nextId();
    await say(w, user, {}, { is_bot: true });
    assertOnlyReason(w, "not_a_human_sender", [user]);
    assert.equal(w.tg.sent.length, 0);
  });

  test("a message in a chat that is not a bound trip group leaves one not_a_bound_group line, no id", async () => {
    const w = await world();
    const user = nextId();
    const stranger = `-100${String(7_000_000_000 + (++seq) * 11)}`;
    await act(w, { update_id: ++updateId, message: { message_id: ++updateId, chat: { id: stranger, type: "supergroup" }, from: { id: user, is_bot: false, first_name: "X" }, text: "hi" } } as unknown as TelegramUpdate);
    assertOnlyReason(w, "not_a_bound_group", [user, stranger]);
    assert.equal(w.tg.sent.length, 0);
  });

  test("a bound group whose trip has the switch off leaves one switch_off line, no id", async () => {
    const w = await world({ switchOn: false });
    const user = nextId();
    await say(w, user);
    assertOnlyReason(w, "switch_off", [user]);
    assert.deepEqual([w.tg.sent.length, w.site.calls.length], [0, 0], "and nothing else happens");
  });

  test("a person already linked is counted as already_linked, and the cache that answers their next message is counted as quiet", async () => {
    const w = await world();
    const user = nextId();
    await pool.query("INSERT INTO control_plane.trip_person_links(id,trip_id,telegram_user_id,participant_username,display_name,role,verified_via,platform) VALUES ($1,$2,$3,'lee','Lee','participant','interview_chat','telegram')", [uid("tpl"), w.tripId, user]);
    await say(w, user);
    await say(w, user, { text: "again" });
    assertOnlyReason(w, "already_linked", [user]);
    assertOnlyReason(w, "quiet", [user]);
  });

  test("a person asked in the last 24 hours leaves one recently_asked_or_blocked line on their next message, no id", async () => {
    const w = await world();
    const user = nextId();
    w.tg.privateOk.add(user);
    await say(w, user);
    assert.equal(w.tg.sent.length, 1);
    assert.equal(skipLines(w).length, 0, "the question itself leaves no skip line");
    await say(w, user, { text: "again" });
    assertOnlyReason(w, "recently_asked_or_blocked", [user]);
    assert.equal(w.tg.sent.length, 1);
  });

  test("a site that does not answer the roster leaves one site_not_ready line with a count, no id, and nothing above info", async () => {
    const w = await world();
    const user = nextId();
    w.site.rosterDown = true;
    await say(w, user);
    assertOnlyReason(w, "site_not_ready", [user]);
    assert.ok(!w.logs.some((l) => /"level":"(warn|error)"/.test(l)));
  });

  test("a second person inside the group's 15 minutes leaves one group_line_gap line, and the row it made is still removed", async () => {
    const w = await world();
    const a = nextId(); const b = nextId();
    await say(w, a);
    await say(w, b);
    assert.equal(w.tg.to(w.group).length, 1);
    assertOnlyReason(w, "group_line_gap", [a, b]);
    assert.equal((await prompts(w.tripId)).filter((p) => p.telegram_user_id === b).length, 0);
  });

  test("a relay that does not know its own bot username leaves one no_bot_username line instead of asking in silence", async () => {
    const w = await world();
    const user = nextId();
    const link = new TelegramIdentityLink({ db: pool, telegram: w.tg as unknown as TelegramClient, site: w.site, botUsername: () => undefined, now: () => w.clock.now, log: (line) => w.logs.push(line) });
    await link.handle(groupMessage(w, user));
    await link.settled();
    assertOnlyReason(w, "no_bot_username", [user]);
    assert.equal(w.tg.sent.length, 0);
    assert.equal((await prompts(w.tripId)).length, 0);
  });

  test("a group line Telegram refuses to send leaves one group_line_failed line, no id", async () => {
    const w = await world();
    const user = nextId();
    w.tg.sendMessage = async () => ({ ok: false, error: "Forbidden: bot was kicked", permanent: true }) as never;
    await say(w, user);
    assertOnlyReason(w, "group_line_failed", [user]);
    assert.equal((await prompts(w.tripId)).length, 0);
  });

  // ── the line that says an update ARRIVED at the identity link at all, before anything decides what to do with it ────────────────

  const seenLines = (w: World, reason: string) => w.logs.filter((l) => l.includes("relay.identity_link.update_seen") && l.includes(`"reason":"${reason}"`));
  function assertSeenOnce(w: World, reason: string, secrets: string[]): void {
    assert.equal(w.logs.filter((l) => l.includes("relay.identity_link.update_seen")).length, 1, `exactly one update_seen line: ${JSON.stringify(w.logs)}`);
    const lines = seenLines(w, reason);
    assert.equal(lines.length, 1, `the line says ${reason}`);
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    assert.deepEqual(Object.keys(parsed).sort(), ["count", "event", "level", "reason"], "only fixed fields");
    assert.equal(parsed.level, "info");
    assert.equal(parsed.count, 1);
    for (const secret of [...secrets, w.tripId, w.group]) assert.ok(!lines[0]!.includes(secret), `the line carries ${secret}`);
  }

  test("update_seen: a group message, a supergroup message and a group message with no sender each say group_message once, no id", async () => {
    const w = await world({ switchOn: false });
    const user = nextId();
    await w.link.handle(groupMessage(w, user));
    await w.link.settled();
    assertSeenOnce(w, "group_message", [user]);
    const withoutFrom = await world({ switchOn: false });
    await withoutFrom.link.handle({ update_id: ++updateId, message: { message_id: ++updateId, chat: { id: withoutFrom.group, type: "group" }, text: "hi" } } as unknown as TelegramUpdate);
    await withoutFrom.link.settled();
    assertSeenOnce(withoutFrom, "group_message", []);
  });

  test("update_seen: a message in a private chat says private_message once, no id", async () => {
    const w = await world();
    const user = nextId();
    await act(w, { update_id: ++updateId, message: { message_id: ++updateId, chat: { id: user, type: "private" }, from: { id: user, is_bot: false, first_name: "X" }, text: "hello there" } } as unknown as TelegramUpdate);
    assertSeenOnce(w, "private_message", [user]);
  });

  test("update_seen: a button tap says callback once (ours or not), no id", async () => {
    const w = await world();
    const user = nextId();
    await act(w, tapUpdate(user, "somebody-else:1"));
    assertSeenOnce(w, "callback", [user]);
  });

  test("update_seen: anything else (an edited message) says other once, no id", async () => {
    const w = await world();
    const user = nextId();
    await act(w, { update_id: ++updateId, edited_message: { message_id: 1, chat: { id: w.group, type: "supergroup" }, from: { id: user, first_name: "X" }, text: "e" } } as unknown as TelegramUpdate);
    assertSeenOnce(w, "other", [user]);
  });

  test("update_seen is rate limited like every counted line: first, then powers of two", async () => {
    const w = await world({ switchOn: false });
    const user = nextId();
    for (let i = 0; i < 9; i += 1) await say(w, user);
    assert.deepEqual(w.logs.filter((l) => l.includes("relay.identity_link.update_seen")).map((l) => (JSON.parse(l) as { count: number }).count), [1, 2, 4, 8]);
  });

  // ── a tap that gets no useful answer leaves ONE counted line saying which exit it took (never an id) ───────────────────────────

  const tapLines = (w: World, event: string) => w.logs.filter((l) => l.includes(`"event":"relay.identity_link.${event}"`)).map((l) => ({ raw: l, parsed: JSON.parse(l) as Record<string, unknown> }));
  const tokensOf = (q: Sent) => q.buttons.filter((b) => b.data).map((b) => tokenOf(b.data!));
  /** Exactly one `tap_refused` line, with exactly the fixed keys, carrying no id, token or chat; `why` is null when the line has none. */
  function assertRefusedOnce(w: World, reason: string, why: string | null, secrets: string[]): void {
    const lines = tapLines(w, "tap_refused");
    assert.equal(lines.length, 1, `exactly one tap_refused line: ${JSON.stringify(w.logs)}`);
    const { raw, parsed } = lines[0]!;
    assert.deepEqual(Object.keys(parsed).sort(), why === null ? ["count", "event", "level", "reason"] : ["count", "event", "level", "reason", "why"], "only fixed fields");
    assert.deepEqual([parsed.level, parsed.count, parsed.reason], ["info", 1, reason]);
    if (why !== null) assert.equal(parsed.why, why);
    for (const secret of [...secrets, w.tripId, w.group, ...w.ownerChats]) assert.ok(!raw.includes(secret), `the line carries ${secret}`);
    const seen = tapLines(w, "tap_seen");
    assert.equal(seen.length, 1, "one tap_seen line");
    assert.deepEqual(Object.keys(seen[0]!.parsed).sort(), ["count", "event", "level", "reason"]);
    assert.equal(seen[0]!.parsed.reason, "idl_tap");
  }

  test("tap_seen: a tap on the identity prompt says idl_tap once, before anything decides, no id", async () => {
    const w = await world();
    const user = nextId();
    await act(w, tapUpdate(user, "idl:0123456789abcdef:0"));
    const seen = tapLines(w, "tap_seen");
    assert.equal(seen.length, 1);
    assert.deepEqual(Object.keys(seen[0]!.parsed).sort(), ["count", "event", "level", "reason"]);
    assert.deepEqual([seen[0]!.parsed.level, seen[0]!.parsed.count, seen[0]!.parsed.reason], ["info", 1, "idl_tap"]);
    assert.ok(!seen[0]!.raw.includes(user));
    // a tap that is not ours never reaches onTap: no tap_seen
    const other = await world();
    await act(other, tapUpdate(nextId(), "somebody-else:1"));
    assert.equal(tapLines(other, "tap_seen").length, 0);
  });

  test("tap_refused bad_callback: data that starts idl: but does not parse, and a sender id that is not a number", async () => {
    const a = await world();
    const user = nextId();
    await act(a, tapUpdate(user, "idl:not-a-token:0"));
    assert.equal(a.tg.answers.at(-1)!.text, "That choice isn't available.");
    assertRefusedOnce(a, "bad_callback", null, [user]);
    const b = await world();
    await act(b, tapUpdate("not-a-number", "idl:0123456789abcdef:0"));
    assertRefusedOnce(b, "bad_callback", null, ["not-a-number"]);
  });

  test("tap_refused no_prompt: a well-formed tap whose question is not on file", async () => {
    const w = await world();
    const user = nextId();
    await act(w, tapUpdate(user, "idl:0123456789abcdef:0"));
    assertRefusedOnce(w, "no_prompt", null, [user, "0123456789abcdef"]);
  });

  test("tap_refused not_the_asker: somebody else's tap on the question", async () => {
    const w = await world();
    const user = nextId();
    const q = await asked(w, user);
    const intruder = nextId();
    await act(w, tapUpdate(intruder, buttonFor(q, "Lee").data!));
    assert.equal(w.tg.answers.at(-1)!.text, "This question is for someone else.");
    assertRefusedOnce(w, "not_the_asker", null, [user, intruder, ...tokensOf(q)]);
  });

  test("tap_refused not_open_or_expired: a tap after the question lapsed, and on a question that is not open", async () => {
    const w = await world();
    const user = nextId();
    const q = await asked(w, user);
    w.clock.now += QUESTION_TTL_MS + 1000;
    await act(w, tapUpdate(user, buttonFor(q, "Lee").data!));
    assertRefusedOnce(w, "not_open_or_expired", null, [user, ...tokensOf(q)]);
    const used = await world();
    const user2 = nextId();
    const q2 = await asked(used, user2);
    await pool.query("UPDATE control_plane.telegram_identity_prompts SET state = 'declined' WHERE trip_id = $1", [used.tripId]);
    await act(used, tapUpdate(user2, buttonFor(q2, "Lee").data!));
    assertRefusedOnce(used, "not_open_or_expired", null, [user2]);
  });

  test("tap_refused switch_off: the switch was turned off after the question was asked", async () => {
    const w = await world();
    const user = nextId();
    const q = await asked(w, user);
    await setFeatureSwitch(pool, { switch: "telegram_identity_link", enabled: false, scope: "trip", trip: w.tripId, live: true, by: "test" });
    await act(w, tapUpdate(user, buttonFor(q, "Lee").data!));
    assert.equal(w.tg.answers.at(-1)!.text, "This isn't available right now.");
    assertRefusedOnce(w, "switch_off", null, [user, ...tokensOf(q)]);
  });

  test("tap_refused bad_index: a button index outside what was offered", async () => {
    const w = await world();
    const user = nextId();
    const q = await asked(w, user);
    const token = tokensOf(q)[0]!;
    await act(w, tapUpdate(user, `idl:${token}:23`));
    assert.equal(w.tg.answers.at(-1)!.text, "That choice isn't available.");
    assertRefusedOnce(w, "bad_index", null, [user, token]);
  });

  test("tap_refused left_group and group_unknown: the live membership check says out, and says it cannot tell", async () => {
    for (const [state, reason] of [["out", "left_group"], ["unknown", "group_unknown"]] as const) {
      const w = await world();
      const user = nextId();
      const q = await asked(w, user);
      w.tg.members.set(`${w.group}:${user}`, state);
      await act(w, tapUpdate(user, buttonFor(q, "Lee").data!));
      assertRefusedOnce(w, reason, null, [user, ...tokensOf(q)]);
    }
  });

  test("tap_refused roster_unreadable: the roster cannot be read at the tap", async () => {
    const w = await world();
    const user = nextId();
    const q = await asked(w, user);
    w.site.rosterDown = true;
    await act(w, tapUpdate(user, buttonFor(q, "Lee").data!));
    assert.equal(w.tg.answers.at(-1)!.text, "Can't check right now, try again in a minute.");
    assertRefusedOnce(w, "roster_unreadable", null, [user, ...tokensOf(q)]);
  });

  test("tap_refused not_eligible: the chosen traveller left the roster after the question was shown", async () => {
    const w = await world();
    const user = nextId();
    const q = await asked(w, user);
    const lee = buttonFor(q, "Lee").data!;
    w.site.travellers.find((t) => t.username === "lee")!.removed = true;
    await act(w, tapUpdate(user, lee));
    assertRefusedOnce(w, "not_eligible", null, [user, tokenOf(lee)]);
  });

  describe("tap_refused for each way the claim itself can fail", () => {
    const failing = async (answer: SiteIdentityWrite) => {
      const w = await world();
      const user = nextId();
      const q = await asked(w, user);
      w.site.setFails = answer;
      await act(w, tapUpdate(user, buttonFor(q, "Lee").data!));
      return { w, secrets: [user, ...tokensOf(q)] };
    };
    test("claim_taken: the site says the name or the id is taken", async () => {
      const { w, secrets } = await failing({ kind: "taken" });
      assertRefusedOnce(w, "claim_taken", null, secrets);
    });
    test("claim_refused carries the site's answer as a fixed word, never the body", async () => {
      for (const why of ["invalid_telegram_id", "organizer_not_claimable", "other"] as const) {
        const { w, secrets } = await failing({ kind: "refused", why });
        assertRefusedOnce(w, "claim_refused", why, secrets);
      }
      // a site that cannot say (no `why`) leaves the line without one: nothing is invented
      const { w, secrets } = await failing({ kind: "refused" });
      assertRefusedOnce(w, "claim_refused", null, secrets);
    });
    test("claim_site_unavailable carries the site's answer as a fixed word", async () => {
      for (const why of ["user_not_found", "other"] as const) {
        const { w, secrets } = await failing({ kind: "unavailable", why });
        assertRefusedOnce(w, "claim_site_unavailable", why, secrets);
      }
    });
    test("claim_site_not_ready: the site has not got the switch", async () => {
      const { w, secrets } = await failing({ kind: "feature_off" });
      assertRefusedOnce(w, "claim_site_not_ready", null, secrets);
    });
    test("claim_other: the site could not be reached", async () => {
      const { w, secrets } = await failing({ kind: "unreachable", reason: "HTTP_502" });
      assertRefusedOnce(w, "claim_other", null, secrets);
    });
  });

  test("tap_refused is rate limited like every counted line: first, then powers of two", async () => {
    const w = await world();
    const user = nextId();
    for (let i = 0; i < 5; i += 1) await act(w, tapUpdate(user, "idl:0123456789abcdef:0"));
    assert.deepEqual(tapLines(w, "tap_refused").map((l) => l.parsed.count), [1, 2, 4]);
  });

  test("a busy group does not flood the log: the first occurrence, then the running count at powers of two, and the count stays right", async () => {
    const w = await world();
    const user = nextId();
    for (let i = 0; i < 17; i += 1) await say(w, user, {}, { is_bot: true });
    const lines = skipLines(w).filter((l) => l.reason === "not_a_human_sender");
    assert.deepEqual(lines.map((l) => l.count), [1, 2, 4, 8, 16]);
    assert.ok(!w.logs.join("\n").includes(user));
  });

  // ── the site holds the id, the control plane has no link (the "Couldn't check" people) ──────────────────────────────────────────

  const skippedLines = (w: World, reason: string) => w.logs.filter((l) => l.includes("relay.identity_link.skipped") && l.includes(reason));

  test("a site id and NO control-plane link: the person is asked, their own traveller is offered first as the suggestion, and nothing is written by asking", async () => {
    const w = await world();
    const user = nextId();
    const lee = w.site.travellers.find((t) => t.username === "lee")!;
    lee.telegramId = user; lee.viaLogin = true; // set by the interview or the agent key long ago
    const q = await asked(w, user, { first_name: "Somebody" });
    assert.equal(q.text, "Hi Somebody. Are you Lee?", "the traveller the site already names for this id is the suggestion");
    assert.deepEqual(q.buttons.map((b) => b.text), ["That's me: Lee", "Avi Katz", "Noa Levi", "Someone else, or none of these"]);
    assert.ok(!q.buttons.some((b) => /Dana|דנה/.test(b.text)), "the organizer is still never offered");
    assert.equal((await links(w.tripId)).length, 0, "asking copies nothing into the control plane");
    assert.ok(!w.site.calls.some((c) => c.startsWith("set:") || c.startsWith("clear:")), "and writes nothing on the site");
    assert.equal(w.logs.filter((l) => l.includes("relay.identity_link.skipped")).length, 0);
    // one prompt per person per 24 hours still holds
    await say(w, user);
    assert.equal(w.tg.sent.length, 1);
  });

  test("a site id AND a control-plane link: not asked, and the early return leaves ONE counted line with no id in it", async () => {
    const w = await world();
    const user = nextId();
    w.tg.privateOk.add(user);
    const lee = w.site.travellers.find((t) => t.username === "lee")!;
    lee.telegramId = user; lee.viaLogin = true;
    await pool.query("INSERT INTO control_plane.trip_person_links(id,trip_id,telegram_user_id,participant_username,display_name,role,verified_via,platform) VALUES ($1,$2,$3,'lee','Lee','participant','interview_chat','telegram')", [uid("tpl"), w.tripId, user]);
    await say(w, user);
    await say(w, user, { text: "and again" });
    assert.equal(w.tg.sent.length, 0);
    const lines = skippedLines(w, "already_linked");
    assert.equal(lines.length, 1, "one line for the early return, not one per message");
    assert.equal(JSON.parse(lines[0]!).count, 1);
    assert.ok(!lines[0]!.includes(user) && !lines[0]!.includes(w.tripId), "no Telegram id, no trip id");
    assert.deepEqual(w.site.calls.filter((c) => c === "holders"), [], "the site was not even asked");
  });

  test("a site id held by an ORGANIZER is not a person to offer: not asked, and the return is counted", async () => {
    const w = await world();
    const user = nextId();
    w.tg.privateOk.add(user);
    w.site.travellers.find((t) => t.username === "dana")!.telegramId = user;
    await say(w, user);
    assert.equal(w.tg.sent.length, 0);
    assert.equal(skippedLines(w, "site_id_not_claimable").length, 1);
  });

  test("a site that cannot say who holds ids behaves as before: the person is asked with the unclaimed list", async () => {
    const w = await world();
    const user = nextId();
    w.site.settingsDown = true;
    const q = await asked(w, user);
    assert.deepEqual(q.buttons.map((b) => b.text), ["Avi Katz", "Lee", "Noa Levi", "Someone else, or none of these"]);
  });

  test("the same traveller's tap links them in the control plane and treats the site half as unchanged: the site id is never cleared, never rewritten", async () => {
    const w = await world({ ownerChats: 1 });
    const user = nextId();
    const lee = w.site.travellers.find((t) => t.username === "lee")!;
    lee.telegramId = user; lee.viaLogin = true;
    const q = await asked(w, user);
    await act(w, tapUpdate(user, buttonFor(q, "Lee").data!));
    const rows = await links(w.tripId);
    assert.deepEqual(rows.map((r) => [r.telegram_user_id, r.participant_username, r.role, r.verified_via]), [[user, "lee", "participant", "group_chat_claim"]]);
    assert.equal(w.site.idOf("lee"), user, "the site's id is untouched");
    assert.equal(lee.viaLogin, true, "and still the login id, not turned into a claim");
    assert.ok(!w.site.calls.some((c) => c.startsWith("clear:")), "never undone");
    assert.match(w.tg.last(user)!.text, /^Done, you're Lee\./);
    assert.deepEqual((await prompts(w.tripId)).map((p) => p.state), ["used"]);
    w.tg.sent.length = 0;
    await say(w, user);
    assert.equal(w.tg.sent.length, 0, "linked now: not asked again");
  });

  test("a same-traveller claim that then FAILS in the control plane leaves the site id exactly as it was (it was not ours to undo)", async () => {
    const w = await world();
    const user = nextId();
    const lee = w.site.travellers.find((t) => t.username === "lee")!;
    lee.telegramId = user; lee.viaLogin = true;
    const failing = {
      query: pool.query.bind(pool),
      connect: async () => {
        const client = await pool.connect();
        const original = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
        return {
          query: (...args: unknown[]) => (typeof args[0] === "string" && args[0].includes("INSERT INTO control_plane.trip_person_links") ? Promise.reject(new Error("boom")) : original(...args)),
          release: () => client.release(),
        };
      },
    } as unknown as pg.Pool;
    assert.deepEqual(await claimTraveller(failing, { site: w.site, log: (l) => w.logs.push(l) }, { tripId: w.tripId, username: "lee", displayName: "Lee", telegramUserId: user }), { ok: false, reason: "failed" });
    assert.equal(w.site.idOf("lee"), user);
    assert.ok(!w.site.calls.some((c) => c.startsWith("clear:")));
    // a site that cannot say who holds ids: the site's own rule decides ("taken"), and nothing is ever overwritten
    w.site.settingsDown = true;
    assert.deepEqual(await claimTraveller(pool, { site: w.site }, { tripId: w.tripId, username: "avi", displayName: "Avi", telegramUserId: user }), { ok: false, reason: "taken" });
    assert.equal(w.site.idOf("avi"), null);
  });

  test("the crash-residual person (a CLAIM id on the site, no link) is asked again and her own tap completes it; no path clears an id this call did not write", async () => {
    const failingInsert = {
      query: pool.query.bind(pool),
      connect: async () => {
        const client = await pool.connect();
        const original = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
        return {
          query: (...args: unknown[]) => (typeof args[0] === "string" && args[0].includes("INSERT INTO control_plane.trip_person_links") ? Promise.reject(new Error("boom")) : original(...args)),
          release: () => client.release(),
        };
      },
    } as unknown as pg.Pool;
    const input = (w: World, user: string) => ({ tripId: w.tripId, username: "lee", displayName: "Lee", telegramUserId: user });
    const claimHeld = async () => {
      const w = await world();
      const user = nextId();
      w.site.travellers.find((t) => t.username === "lee")!.telegramId = user; // viaLogin unset: a claim a crash left behind
      return { w, user };
    };
    // (a) asked again, her tap links her, the site is untouched
    const a = await claimHeld();
    const q = await asked(a.w, a.user);
    assert.equal(q.buttons[0]!.text, "That's me: Lee");
    await act(a.w, tapUpdate(a.user, buttonFor(q, "Lee").data!));
    assert.deepEqual((await links(a.w.tripId)).map((r) => [r.telegram_user_id, r.participant_username]), [[a.user, "lee"]]);
    assert.equal(a.w.site.idOf("lee"), a.user);
    assert.ok(!a.w.site.calls.some((c) => c.startsWith("clear:")));
    // (b) the site write is unreachable (it may not have landed): the id that was already there is not cleared
    const b = await claimHeld();
    b.w.site.setFails = { kind: "unreachable", reason: "NETWORK" };
    assert.deepEqual(await claimTraveller(pool, { site: b.w.site }, input(b.w, b.user)), { ok: false, reason: "site_unreachable" });
    assert.equal(b.w.site.idOf("lee"), b.user);
    assert.ok(!b.w.site.calls.some((c) => c.startsWith("clear:")), "no clear after an unreachable write for an id the site already held");
    // (c) a gateway that cannot say "unchanged", then the control-plane insert fails: still not undone
    const c = await claimHeld();
    c.w.site.reportUnchanged = false;
    assert.deepEqual(await claimTraveller(failingInsert, { site: c.w.site, log: (l) => c.w.logs.push(l) }, input(c.w, c.user)), { ok: false, reason: "failed" });
    assert.equal(c.w.site.idOf("lee"), c.user);
    assert.ok(!c.w.site.calls.some((c2) => c2.startsWith("clear:")));
    // (d) the contrast: an id the site did NOT hold is ours, and IS undone when the insert fails
    const d = await world();
    const user = nextId();
    assert.deepEqual(await claimTraveller(failingInsert, { site: d.site, log: () => {} }, input(d, user)), { ok: false, reason: "failed" });
    assert.equal(d.site.idOf("lee"), null);
    assert.ok(d.site.calls.includes("clear:lee"));
  });

  test("F1: a crash-left claim is never cleared when the claim's own read of who holds ids fails after the tap step's read named her", async () => {
    // direct: the verdict of the first read travels in, the second read fails, the site write is dropped
    const a = await world();
    const userA = nextId();
    a.site.travellers.find((t) => t.username === "lee")!.telegramId = userA; // a claim a crash left behind (viaLogin unset)
    a.site.settingsDown = true;
    a.site.setFails = { kind: "unreachable", reason: "NETWORK" };
    assert.deepEqual(await claimTraveller(pool, { site: a.site }, { tripId: a.tripId, username: "lee", displayName: "Lee", telegramUserId: userA, siteHolder: "lee" }), { ok: false, reason: "site_unreachable" });
    assert.equal(a.site.idOf("lee"), userA, "the id that was there before this call is still there");
    assert.ok(!a.site.calls.some((c) => c.startsWith("clear:")));
    // and with no verdict carried in, an unreadable second read still fails closed: nothing is cleared
    assert.deepEqual(await claimTraveller(pool, { site: a.site }, { tripId: a.tripId, username: "lee", displayName: "Lee", telegramUserId: userA }), { ok: false, reason: "site_unreachable" });
    assert.equal(a.site.idOf("lee"), userA);
    assert.ok(!a.site.calls.some((c) => c.startsWith("clear:")));
    // through the tap: the tap step's read answers, the writer's own read does not, the site write is dropped
    const w = await world();
    const user = nextId();
    w.site.travellers.find((t) => t.username === "lee")!.telegramId = user;
    const q = await asked(w, user);
    w.site.holdersCalls = 0;
    w.site.holdersFailAfter = 1;
    w.site.setFails = { kind: "unreachable", reason: "NETWORK" };
    await act(w, tapUpdate(user, buttonFor(q, "Lee").data!));
    assert.equal(w.site.idOf("lee"), user, "the claim survives");
    assert.ok(!w.site.calls.some((c) => c.startsWith("clear:")), "no DELETE was sent");
    assert.equal((await links(w.tripId)).length, 0);
  });

  test("a `taken` for the asker's OWN traveller (the site's login id, the writer's second read failed) still offers her own name, first, in the refreshed list", async () => {
    const w = await world();
    const user = nextId();
    const lee = w.site.travellers.find((t) => t.username === "lee")!;
    lee.telegramId = user; lee.viaLogin = true;
    const q = await asked(w, user);
    assert.equal(q.buttons[0]!.text, "That's me: Lee");
    w.site.holdersCalls = 0;
    w.site.holdersFailAt = 3; // the tap step's read (1) and the writer's first read (2) answer; the writer's re-read (3) does not; the refresh's read (4) does
    await act(w, tapUpdate(user, buttonFor(q, "Lee").data!));
    assert.equal((await links(w.tripId)).length, 0, "nothing was linked");
    assert.equal(w.logs.filter((l) => l.includes("claim_taken")).length, 1, "the writer said taken");
    assert.equal(w.tg.last(user)!.buttons[0]!.text, "That's me: Lee", "her own name is still offered");
  });

  test("F2: a `taken` answer is the person's own only when a re-read still names the SAME traveller; an id moved to someone else between the read and the write writes no link", async () => {
    const w = await world();
    const user = nextId();
    const lee = w.site.travellers.find((t) => t.username === "lee")!;
    const avi = w.site.travellers.find((t) => t.username === "avi")!;
    lee.telegramId = user; lee.viaLogin = true;
    // an organizer or the agent key moves the id to avi after the relay read it and before the relay's PUT
    w.site.beforeSet = () => { lee.telegramId = null; lee.viaLogin = false; avi.telegramId = user; avi.viaLogin = true; };
    assert.deepEqual(await claimTraveller(pool, { site: w.site, log: (l) => w.logs.push(l) }, { tripId: w.tripId, username: "lee", displayName: "Lee", telegramUserId: user }), { ok: false, reason: "site_holds_other" });
    assert.equal((await links(w.tripId)).length, 0, "no link that the site contradicts");
    assert.equal(w.site.idOf("avi"), user, "the traveller the site now holds keeps it");
    assert.ok(!w.site.calls.some((c) => c.startsWith("clear:")));
    // a re-read that cannot be made is not proof either
    const w2 = await world();
    const user2 = nextId();
    const lee2 = w2.site.travellers.find((t) => t.username === "lee")!;
    lee2.telegramId = user2; lee2.viaLogin = true;
    w2.site.holdersFailAfter = 1;
    assert.deepEqual(await claimTraveller(pool, { site: w2.site }, { tripId: w2.tripId, username: "lee", displayName: "Lee", telegramUserId: user2 }), { ok: false, reason: "taken" });
    assert.equal((await links(w2.tripId)).length, 0);
    assert.equal(w2.site.idOf("lee"), user2);
    // and the ordinary case still links: the re-read names the same traveller
    const w3 = await world();
    const user3 = nextId();
    const lee3 = w3.site.travellers.find((t) => t.username === "lee")!;
    lee3.telegramId = user3; lee3.viaLogin = true;
    assert.equal((await claimTraveller(pool, { site: w3.site }, { tripId: w3.tripId, username: "lee", displayName: "Lee", telegramUserId: user3 })).ok, true);
    assert.equal((await links(w3.tripId)).length, 1);
  });

  test("F3: a person who TYPES a different traveller's name than the one the site holds for her id is told so, privately, and the question stays open", async () => {
    const w = await world();
    const user = nextId();
    const lee = w.site.travellers.find((t) => t.username === "lee")!;
    lee.telegramId = user; lee.viaLogin = true;
    await asked(w, user);
    const sentBefore = w.tg.to(user).length;
    const consumed = await act(w, { update_id: ++updateId, message: { message_id: 1, chat: { id: user, type: "private" }, from: { id: user, first_name: "X" }, text: "Avi Katz" } } as unknown as TelegramUpdate);
    assert.equal(consumed, true);
    const reply = w.tg.to(user).slice(sentBefore);
    assert.deepEqual(reply.map((m) => m.text), ["That choice isn't available."]);
    assert.equal((await links(w.tripId)).length, 0);
    assert.equal(w.site.idOf("avi"), null);
    assert.deepEqual((await prompts(w.tripId)).map((p) => p.state), ["open"]);
    assert.equal(w.logs.filter((l) => l.includes("relay.identity_link.claim_refused")).length, 1);
    // typing her own name still works
    await act(w, { update_id: ++updateId, message: { message_id: 2, chat: { id: user, type: "private" }, from: { id: user, first_name: "X" }, text: "Lee" } } as unknown as TelegramUpdate);
    assert.equal((await links(w.tripId)).length, 1);
  });

  test("a tap on a DIFFERENT traveller than the one the site holds for this id is refused with its own fixed line: nothing written, nothing overwritten, one counted line", async () => {
    const w = await world();
    const user = nextId();
    const lee = w.site.travellers.find((t) => t.username === "lee")!;
    lee.telegramId = user; lee.viaLogin = true;
    const q = await asked(w, user);
    w.site.calls.length = 0;
    await act(w, tapUpdate(user, buttonFor(q, "Avi Katz").data!));
    assert.equal(w.tg.answers.at(-1)!.text, "That choice isn't available.");
    assert.equal((await links(w.tripId)).length, 0);
    assert.equal(w.site.idOf("lee"), user, "the traveller the site holds keeps the id");
    assert.equal(w.site.idOf("avi"), null);
    assert.ok(!w.site.calls.some((c) => c.startsWith("set:") || c.startsWith("clear:")), "the site was not written at all");
    assert.deepEqual((await prompts(w.tripId)).map((p) => p.state), ["open"], "the question stays open: the right name can still be tapped");
    const lines = w.logs.filter((l) => l.includes("relay.identity_link.claim_refused"));
    assert.equal(lines.length, 1);
    assert.ok(!lines[0]!.includes(user) && !/lee|avi/i.test(lines[0]!), "no id and no name in the line");
    // the writer itself says the same, whoever calls it
    assert.deepEqual(await claimTraveller(pool, { site: w.site }, { tripId: w.tripId, username: "noa", displayName: "Noa", telegramUserId: user }), { ok: false, reason: "site_holds_other" });
    // and the right tap then works
    await act(w, tapUpdate(user, buttonFor(q, "Lee").data!));
    assert.equal((await links(w.tripId)).length, 1);
  });

  // ── AC-4 ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  test("AC-4: exactly one matching traveller is suggested first with 'Are you …?'; two matches or none give no suggestion; nothing is written by a suggestion", async () => {
    const w = await world();
    const user = nextId();
    const q = await asked(w, user, { first_name: "Noa", last_name: "Levi" });
    assert.equal(q.text, "Hi Noa. Are you Noa Levi?");
    assert.equal(q.buttons[0]!.text, "That's me: Noa Levi");
    assert.equal(q.buttons.length, 4, "the suggestion, the other two, and none of these");
    assert.equal((await links(w.tripId)).length, 0);
    assert.equal(w.site.idOf("noa"), null);
    // two travellers share the first name: no suggestion, order by name
    const two = await world();
    two.site.travellers.push({ username: "noa2", name: "נועה כהן", nameEn: "Noa Cohen", role: "member", telegramId: null });
    const q2 = await asked(two, nextId(), { first_name: "Noa" });
    assert.match(q2.text, /^Hi Noa\. Who are you on/);
    assert.deepEqual(q2.buttons.map((b) => b.text).slice(0, 3), ["Avi Katz", "Lee", "Noa Cohen"]);
    // no match at all, and a handle that equals no name
    const none = await world();
    const q3 = await asked(none, nextId(), { first_name: "Zed", username: "zed_traveller" });
    assert.match(q3.text, /Who are you on/);
    assert.deepEqual(q3.buttons.map((b) => b.text), ["Avi Katz", "Lee", "Noa Levi", "Someone else, or none of these"]);
  });

  test("AC-4 (the rule): full name, then first name, then the handle, staged; only a single match counts", () => {
    const people = [
      { username: "noa", name: "נועה לוי", nameEn: "Noa Levi" },
      { username: "lee", name: "לי", nameEn: "Lee" },
      { username: "avi", name: "אבי", nameEn: "Avi Katz" },
      { username: "avi2", name: "אבי כהן", nameEn: "Avi Cohen" },
    ];
    assert.equal(guessTraveller({ first_name: "NOA", last_name: " levi " }, people), "noa", "folded and trimmed");
    assert.equal(guessTraveller({ first_name: "נועה", last_name: "לוי" }, people), "noa", "the Hebrew name");
    assert.equal(guessTraveller({ first_name: "Lee" }, people), "lee");
    assert.equal(guessTraveller({ first_name: "Avi" }, people), null, "two travellers start with Avi");
    assert.equal(guessTraveller({ first_name: "Avi", last_name: "Katz" }, people), "avi", "the full name decides before the first name");
    assert.equal(guessTraveller({ first_name: "Someone", username: "Noa_Levi" }, people), "noa", "the handle, separators removed, only when nothing else matched");
    assert.equal(guessTraveller({ first_name: "Someone", username: "x_y" }, people), null);
    assert.equal(guessTraveller({}, people), null);
    assert.equal(fold("  Ｎｏａ   LEVI "), "noa levi", "NFKC");
    assert.equal(matchTyped("noa levi", people), "noa");
    assert.equal(matchTyped("Avi", people), null, "a typed first name that fits two is no match");
  });

  // ── AC-5, AC-6 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  test("AC-5: a photo alone links nothing: no person link and no site id, an hour later and always", async () => {
    const w = await world();
    const user = nextId();
    await asked(w, user, { first_name: "Noa", last_name: "Levi" });
    w.clock.now += 3_600_000;
    await say(w, user, { photo: [{ file_id: "p2" }], text: undefined });
    assert.equal((await links(w.tripId)).length, 0);
    assert.ok(w.site.travellers.every((t) => t.telegramId === null));
  });

  test("AC-6: the subject's tap links them in both stores, tells each organizer chat once, names them in the reply and posts nothing in the group", async () => {
    const w = await world({ ownerChats: 2 });
    const user = nextId();
    w.guestIds.set(`${w.tripId}:${user}`, ["g1", "g2"]);
    w.site.guestPhotos.set("g1", "_guest"); w.site.guestPhotos.set("g2", "_guest"); w.site.guestPhotos.set("other", "_guest");
    const q = await asked(w, user, { first_name: "Leo", username: "leo_tg" });
    const groupBefore = w.tg.to(w.group).length;
    await act(w, tapUpdate(user, buttonFor(q, "Lee").data!));
    assert.equal(w.site.idOf("lee"), user, "the site's id is set");
    const rows = await links(w.tripId);
    assert.equal(rows.length, 1);
    assert.deepEqual(
      [rows[0].telegram_user_id, rows[0].participant_username, rows[0].platform, rows[0].role, rows[0].verified_via, rows[0].display_name],
      [user, "lee", "telegram", "participant", "group_chat_claim", "Lee"],
    );
    const prompt = (await prompts(w.tripId))[0];
    assert.deepEqual([prompt.state, prompt.claimed_username], ["used", "lee"]);
    assert.match(w.tg.last(user)!.text, /^Done, you're Lee\. Your photos and messages on this trip will carry your name\.$/);
    assert.equal(w.tg.answers.at(-1)!.text, w.tg.last(user)!.text);
    assert.equal(w.tg.to(w.group).length, groupBefore, "nothing is posted in the group");
    const notices = (await pool.query("SELECT recipient, payload, notification_type FROM control_plane.notification_outbox WHERE trip_id = $1 AND notification_type = 'telegram_identity_claim_notice'", [w.tripId])).rows;
    assert.deepEqual(notices.map((n) => n.recipient).sort(), [...w.ownerChats].sort(), "one notice per organizer chat");
    assert.equal(identityClaimNoticeText(notices[0].payload), "Leo (@leo_tg) linked themselves as Lee from the trip's group. Not them? Release it on the trip page.");
    assert.ok(!JSON.stringify(notices).includes(user), "no Telegram id in a notice");
    assert.equal(w.site.guestPhotos.get("g1"), "lee");
    assert.equal(w.site.guestPhotos.get("other"), "_guest", "only what the relay remembers for THIS sender");
    assert.deepEqual(w.dropped, [w.tripId], "the relay's cached site settings were dropped");
    // a person with a link is never asked again
    w.tg.sent.length = 0;
    await say(w, user);
    assert.equal(w.tg.sent.length, 0);
  });

  test("AC-6: the organizer's notice is delivered by the outbox dispatcher to the organizer's own chat, worded in the trip's language, with no id", async () => {
    const w = await world({ ownerChats: 1 });
    await pool.query("UPDATE control_plane.trips SET companion_intro = jsonb_build_object('language', 'he', 'trip_title', 'x') WHERE id = $1", [w.tripId]);
    const user = nextId();
    const q = await asked(w, user, { first_name: "Leo", username: "leo_tg" });
    await act(w, tapUpdate(user, buttonFor(q, "לי").data!));
    const adapter = new FakeNotificationAdapter();
    await dispatchPendingTripNotifications(pool, adapter);
    const mine = adapter.messageCalls.filter((c) => c.chatId === w.ownerChats[0]);
    assert.equal(mine.length, 1);
    assert.match(mine[0]!.text, /^בקבוצת הטיול נוצר קישור בין Leo \(@leo_tg\) לבין לי\./);
    assert.ok(!mine[0]!.text.includes(user));
    const state = (await pool.query("SELECT state FROM control_plane.notification_outbox WHERE trip_id = $1 AND notification_type = 'telegram_identity_claim_notice'", [w.tripId])).rows;
    assert.deepEqual(state, [{ state: "sent" }]);
  });

  test("AC-6: the group-line path: the start link asks privately with a fresh 15 minutes, then the tap claims", async () => {
    const w = await world();
    const user = nextId();
    await say(w, user, { message_id: 55 }, { first_name: "Avi", last_name: "Katz" });
    const invitation = w.tg.last(w.group)!;
    const token = /start=ident_([a-f0-9]{16})/.exec(invitation.buttons[0]!.url!)![1]!;
    w.clock.now += 2 * 3600_000; // two hours later: far past a 15 minute question, inside the 24 hour invitation
    w.tg.privateOk.add(user);
    const handled = await act(w, { update_id: ++updateId, message: { message_id: 1, chat: { id: user, type: "private" }, from: { id: user, first_name: "Avi" }, text: `/start ident_${token}` } } as unknown as TelegramUpdate);
    assert.equal(handled, true, "a start link of ours is consumed");
    const q = w.tg.last(user)!;
    assert.match(q.text, /Are you Avi Katz\?/);
    await act(w, tapUpdate(user, q.buttons[0]!.data!));
    assert.equal(w.site.idOf("avi"), user);
    assert.equal((await links(w.tripId)).length, 1);
  });

  test("a start link opened by someone else, an unknown token, or after 24 hours is refused with a fixed line and writes nothing", async () => {
    const w = await world();
    const user = nextId(); const other = nextId();
    await say(w, user, { message_id: 9 });
    const token = /start=ident_([a-f0-9]{16})/.exec(w.tg.last(w.group)!.buttons[0]!.url!)![1]!;
    w.tg.privateOk.add(other); w.tg.privateOk.add(user);
    const start = (from: string, t: string) => act(w, { update_id: ++updateId, message: { message_id: 1, chat: { id: from, type: "private" }, from: { id: from, first_name: "X" }, text: `/start ident_${t}` } } as unknown as TelegramUpdate);
    await start(other, token);
    assert.equal(w.tg.last(other)!.text, "This question is for someone else.");
    await start(other, "0".repeat(16));
    assert.match(w.tg.last(other)!.text, /has expired/);
    w.clock.now += INVITATION_TTL_MS + 1;
    await start(user, token);
    assert.match(w.tg.last(user)!.text, /has expired/);
    assert.equal((await links(w.tripId)).length, 0);
    // opened by a person who has left the group: the same line as "none of these"
    const w2 = await world();
    const gone = nextId();
    await say(w2, gone, { message_id: 9 });
    const token2 = /start=ident_([a-f0-9]{16})/.exec(w2.tg.last(w2.group)!.buttons[0]!.url!)![1]!;
    w2.tg.members.set(`${w2.group}:${gone}`, "out");
    w2.tg.privateOk.add(gone);
    await act(w2, { update_id: ++updateId, message: { message_id: 1, chat: { id: gone, type: "private" }, from: { id: gone, first_name: "X" }, text: `/start ident_${token2}` } } as unknown as TelegramUpdate);
    assert.equal(w2.tg.last(gone)!.text, "I can only link people on this trip's list. Ask the organizer to add you, then write here again.");
  });

  // ── AC-7, AC-8 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  test("AC-7: a tap by anyone but the subject, an expired or used prompt, a forged token and an index outside the offered list write nothing and get one fixed line", async () => {
    const w = await world();
    const user = nextId(); const intruder = nextId();
    const q = await asked(w, user);
    const lee = buttonFor(q, "Lee").data!;
    await act(w, tapUpdate(intruder, lee));
    assert.equal(w.tg.answers.at(-1)!.text, "This question is for someone else.");
    await act(w, tapUpdate(user, `idl:${"f".repeat(16)}:0`));
    assert.match(w.tg.answers.at(-1)!.text!, /expired/, "a forged token");
    await act(w, tapUpdate(user, `idl:${tokenOf(lee)}:9`));
    assert.equal(w.tg.answers.at(-1)!.text, "That choice isn't available.", "an index outside what was offered");
    await act(w, tapUpdate(user, `idl:${tokenOf(lee)}:99`));
    assert.equal(w.tg.answers.at(-1)!.text, "That choice isn't available.");
    assert.equal((await links(w.tripId)).length, 0);
    assert.equal(w.site.idOf("lee"), null);
    // expired
    w.clock.now += QUESTION_TTL_MS + 1000;
    await act(w, tapUpdate(user, lee));
    assert.match(w.tg.answers.at(-1)!.text!, /expired/);
    assert.equal((await links(w.tripId)).length, 0);
    assert.equal((await prompts(w.tripId))[0].state, "expired");
    // used: a second world, claim twice
    const w2 = await world();
    const u2 = nextId();
    const q2 = await asked(w2, u2);
    await act(w2, tapUpdate(u2, buttonFor(q2, "Lee").data!));
    await act(w2, tapUpdate(u2, buttonFor(q2, "Avi Katz").data!));
    assert.match(w2.tg.answers.at(-1)!.text!, /expired/, "a used prompt is not answerable again");
    assert.equal((await links(w2.tripId)).length, 1);
    assert.equal(w2.site.idOf("avi"), null);
  });

  test("AC-8: a person who has left the group writes nothing and gets the 'none of these' line; Telegram trouble gets a retryable line that names no trip, and the question stays open", async () => {
    const w = await world();
    const user = nextId();
    const q = await asked(w, user);
    w.tg.members.set(`${w.group}:${user}`, "unknown");
    await act(w, tapUpdate(user, buttonFor(q, "Lee").data!));
    assert.equal(w.tg.answers.at(-1)!.text, "Can't check right now, try again in a minute.");
    assert.ok(!/Alsace/.test(w.tg.answers.at(-1)!.text!), "names no trip");
    assert.equal((await prompts(w.tripId))[0].state, "open");
    assert.equal(w.site.calls.filter((c) => c.startsWith("set:")).length, 0, "the site was never written");
    w.tg.members.set(`${w.group}:${user}`, "out");
    await act(w, tapUpdate(user, buttonFor(q, "Lee").data!));
    assert.equal(w.tg.answers.at(-1)!.text, "I can only link people on this trip's list. Ask the organizer to add you, then write here again.");
    assert.equal((await links(w.tripId)).length, 0);
    assert.equal(w.site.idOf("lee"), null);
  });

  // ── AC-9 ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  test("AC-9: two people tapping the same traveller at once: exactly one claim, the other is shown the refreshed list, and the stores agree", async () => {
    const w = await world();
    const a = nextId(); const b = nextId();
    const qa = await asked(w, a);
    const qb = await asked(w, b);
    await Promise.all([act(w, tapUpdate(a, buttonFor(qa, "Lee").data!)), act(w, tapUpdate(b, buttonFor(qb, "Lee").data!))]);
    const rows = await links(w.tripId);
    assert.equal(rows.length, 1);
    const winner = rows[0].telegram_user_id as string;
    assert.equal(w.site.idOf("lee"), winner, "the site and the control plane agree on who won");
    const loser = winner === a ? b : a;
    assert.match(w.tg.answers.find((x) => x.id === w.tg.answers.at(-1)!.id)!.text!, /./);
    const refreshed = w.tg.last(loser)!;
    assert.ok(!refreshed.buttons.some((x) => x.text === "Lee"), "the taken name is off the refreshed list");
    assert.ok(refreshed.buttons.some((x) => x.text === "Avi Katz"));
  });

  test("AC-9: a failure of the SECOND store undoes the first; a failure of the first writes nothing; an unreachable site is undone too", async () => {
    const w = await world();
    const user = nextId();
    // (a) the control plane insert fails after the site write
    const failing = {
      query: pool.query.bind(pool),
      // A wrapper, never a patch of the pooled client itself: that client goes back to the pool and would fail every later test's insert.
      connect: async () => {
        const client = await pool.connect();
        const original = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
        return {
          query: (...args: unknown[]) => (typeof args[0] === "string" && args[0].includes("INSERT INTO control_plane.trip_person_links") ? Promise.reject(new Error("boom")) : original(...args)),
          release: () => client.release(),
        };
      },
    } as unknown as pg.Pool;
    const result = await claimTraveller(failing, { site: w.site, log: (l) => w.logs.push(l) }, { tripId: w.tripId, username: "lee", displayName: "Lee", telegramUserId: user });
    assert.deepEqual(result, { ok: false, reason: "failed" });
    assert.equal(w.site.idOf("lee"), null, "the site write was undone");
    assert.equal((await links(w.tripId)).length, 0);
    // (b) the first store fails: nothing is written anywhere
    w.site.setFails = { kind: "unreachable", reason: "NETWORK" };
    assert.deepEqual(await claimTraveller(pool, { site: w.site }, { tripId: w.tripId, username: "lee", displayName: "Lee", telegramUserId: user }), { ok: false, reason: "site_unreachable" });
    w.site.setFails = null;
    assert.equal((await links(w.tripId)).length, 0);
    // (c) the undo itself fails: said loudly in the log, once, and no id in it
    w.site.clearFails = true;
    await claimTraveller(failing, { site: w.site, log: (l) => w.logs.push(l) }, { tripId: w.tripId, username: "avi", displayName: "Avi", telegramUserId: user });
    assert.ok(w.logs.some((l) => l.includes("relay.identity_link.undo_failed")));
    assert.ok(!w.logs.join("\n").includes(user));
  });

  test("a site that is not ready (no switch yet) or refuses the traveller is NEVER reported as 'taken': its own fixed line, the question stays open, nothing is written", async () => {
    const w = await world();
    const user = nextId();
    const q = await asked(w, user);
    const tap = () => act(w, tapUpdate(user, buttonFor(q, "Lee").data!));
    const sentBefore = w.tg.sent.length;
    w.site.setFails = { kind: "feature_off" };
    await tap();
    assert.equal(w.tg.answers.at(-1)!.text, "This isn't available right now.");
    w.site.setFails = { kind: "unavailable" };
    await tap();
    assert.equal(w.tg.answers.at(-1)!.text, "This isn't available right now.");
    w.site.setFails = { kind: "refused" };
    await tap();
    assert.equal(w.tg.answers.at(-1)!.text, "That choice isn't available.");
    w.site.setFails = { kind: "unreachable", reason: "NETWORK" };
    await tap();
    assert.equal(w.tg.answers.at(-1)!.text, "Can't check right now, try again in a minute.");
    for (const said of w.tg.answers) assert.ok(!/just taken/.test(said.text ?? ""), "never 'taken'");
    assert.equal(w.tg.sent.length, sentBefore, "the list is not shown again");
    assert.equal((await prompts(w.tripId))[0].state, "open", "the question is still open");
    assert.equal((await links(w.tripId)).length, 0);
    // and once the site is ready the same question still works
    w.site.setFails = null;
    await tap();
    assert.equal(w.site.idOf("lee"), user);
  });

  test("F3: the SAME account tapping the same name twice at once ends with ONE link, the site's id intact, one notice per organizer, and nobody told 'taken'", async () => {
    for (const reportUnchanged of [true, false]) {
      const w = await world({ ownerChats: 1 });
      w.site.reportUnchanged = reportUnchanged; // false: an older gateway that cannot say "unchanged"; the control plane's own lock must still hold
      const user = nextId();
      const q = await asked(w, user);
      w.site.barrier = 2; // both taps are past the cheap check before either writes
      const lee = buttonFor(q, "Lee").data!;
      await Promise.all([act(w, tapUpdate(user, lee)), act(w, tapUpdate(user, lee))]);
      const label = `unchanged ${reportUnchanged ? "reported" : "NOT reported"}`;
      assert.equal(w.site.idOf("lee"), user, `the winner's id on the site is intact (${label})`);
      const rows = await links(w.tripId);
      assert.equal(rows.length, 1, label);
      assert.equal(rows[0].telegram_user_id, user);
      assert.equal(w.site.calls.filter((c) => c === "clear:lee").length, 0, `nothing was undone (${label})`);
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.notification_outbox WHERE trip_id = $1 AND notification_type = 'telegram_identity_claim_notice'", [w.tripId])).rows[0].n, 1, `one notice, not two (${label})`);
      assert.ok(!w.tg.answers.some((a) => /just taken/.test(a.text ?? "")), `never "taken" to the same person (${label})`);
      assert.equal((await prompts(w.tripId))[0].state, "used");
    }
  });

  test("F3: the one writer is idempotent for the same account and traveller: a repeat is success, writes and undoes nothing, and says it was already there", async () => {
    const w = await world();
    const user = nextId();
    const input = { tripId: w.tripId, username: "lee", displayName: "Lee", telegramUserId: user };
    const first = await claimTraveller(pool, { site: w.site }, input);
    assert.ok(first.ok && !first.already);
    const callsBefore = w.site.calls.length;
    const again = await claimTraveller(pool, { site: w.site }, input);
    assert.ok(again.ok && again.already === true);
    assert.equal(again.ok && again.linkId, first.ok && first.linkId);
    assert.equal(w.site.calls.length, callsBefore, "the site was not touched again");
    assert.equal(w.site.idOf("lee"), user);
    assert.equal((await links(w.tripId)).length, 1);
    // a DIFFERENT account for the same traveller, and the same account for a DIFFERENT traveller, are still "taken"
    assert.deepEqual(await claimTraveller(pool, { site: w.site }, { ...input, telegramUserId: nextId() }), { ok: false, reason: "taken" });
    assert.deepEqual(await claimTraveller(pool, { site: w.site }, { ...input, username: "avi", displayName: "Avi" }), { ok: false, reason: "taken" });
    assert.equal(w.site.idOf("lee"), user, "and neither of those undid the winner");
  });

  test("F3: two DIFFERENT accounts racing for one traveller still end with exactly one winner, both stores agreeing, and the loser's refusal clears nothing of the winner's", async () => {
    const w = await world();
    const a = nextId(); const b = nextId();
    const qa = await asked(w, a);
    const qb = await asked(w, b);
    w.site.barrier = 2;
    await Promise.all([act(w, tapUpdate(a, buttonFor(qa, "Lee").data!)), act(w, tapUpdate(b, buttonFor(qb, "Lee").data!))]);
    const rows = await links(w.tripId);
    assert.equal(rows.length, 1);
    assert.equal(w.site.idOf("lee"), rows[0].telegram_user_id, "the site and the control plane agree on who won");
  });

  test("F4: only a participant-role group_chat_claim row is ever listed, released, reconciled or removed: an organizer-role row that kept that verified_via is invisible to all four", async () => {
    const w = await world();
    const user = nextId();
    const organizerId = nextId();
    // The row the PREVIOUS release's provisioner upsert can make: a claim row flipped to role 'organizer', verified_via kept.
    const flipped = uid("tpl");
    await pool.query("INSERT INTO control_plane.trip_person_links(id,trip_id,telegram_user_id,participant_username,display_name,role,verified_via) VALUES ($1,$2,$3,'dana','Dana','organizer','group_chat_claim')", [flipped, w.tripId, organizerId]);
    const q = await asked(w, user);
    await act(w, tapUpdate(user, buttonFor(q, "Lee").data!));
    const listed = await listSelfLinks(pool, w.tripId);
    assert.deepEqual(listed.map((l) => l.username), ["lee"], "the organizer-role row is not listed");
    assert.deepEqual(await releaseSelfLink(pool, { site: w.site }, { tripId: w.tripId, linkId: flipped }), { ok: false, reason: "NOT_FOUND" });
    // a roster that no longer names 'dana' does not delete it either
    assert.equal(await reconcileSelfLinks(pool, w.tripId, [{ username: "noa", name: "נ", nameEn: "Noa", role: "member", family: null, telegramLinked: false, lastLoginAt: null }]), 1, "only the participant claim of 'lee' is reconciled away");
    assert.equal((await pool.query("SELECT 1 FROM control_plane.trip_person_links WHERE id = $1", [flipped])).rowCount, 1, "the organizer row is still there");
    // and removing an account's membership never deletes it
    const owner = await mkUser(pool, "Owner"); await mkMember(pool, w.tripId, owner, "owner");
    const account = await mkUser(pool, "Dana account"); await mkMember(pool, w.tripId, account, "member");
    await pool.query(
      `INSERT INTO control_plane.site_invites (id, trip_id, created_by, intended_display_name, runtime_username, token_digest, state, expires_at, redeemed_by, redeemed_at)
       VALUES ($1,$2,$3,'Dana','dana',$4,'redeemed',now()+interval '1 day',$5,now())`,
      [`invite_${uid("x").slice(2)}`, w.tripId, owner, `sha256:${"c".repeat(64)}`, account]);
    assert.deepEqual(await removeMember(pool, { tripId: w.tripId, actorUserId: owner, targetUserId: account }), { ok: true });
    assert.equal((await pool.query("SELECT 1 FROM control_plane.trip_person_links WHERE id = $1", [flipped])).rowCount, 1);
  });

  test("the one writer refuses a traveller or a Telegram account that is already linked, before the site is touched", async () => {
    const w = await world();
    const user = nextId();
    assert.equal((await claimTraveller(pool, { site: w.site }, { tripId: w.tripId, username: "lee", displayName: "Lee", telegramUserId: user })).ok, true);
    const callsBefore = w.site.calls.length;
    assert.deepEqual(await claimTraveller(pool, { site: w.site }, { tripId: w.tripId, username: "lee", displayName: "Lee", telegramUserId: nextId() }), { ok: false, reason: "taken" });
    assert.deepEqual(await claimTraveller(pool, { site: w.site }, { tripId: w.tripId, username: "avi", displayName: "Avi", telegramUserId: user }), { ok: false, reason: "taken" });
    assert.equal(w.site.calls.length, callsBefore, "the site was not asked");
    assert.equal((await links(w.tripId)).length, 1);
  });

  // ── AC-10 ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  test("AC-10: an organizer, a removed traveller and a traveller with an id are never offered; a forged tap naming one writes nothing", async () => {
    const w = await world();
    w.site.travellers.push({ username: "gone", name: "גון", nameEn: "Gone", role: "member", telegramId: null, removed: true });
    w.site.travellers.push({ username: "taken", name: "טקן", nameEn: "Taken", role: "member", telegramId: "999" });
    const user = nextId();
    const q = await asked(w, user);
    const shown = q.buttons.map((b) => b.text);
    for (const hidden of ["Dana Cohen", "Gone", "Taken"]) assert.ok(!shown.some((s) => s.includes(hidden)), hidden);
    // the stored list is corrupted to name the organizer: the tap re-checks on the roster and writes nothing
    await pool.query("UPDATE control_plane.telegram_identity_prompts SET offered = '[\"dana\"]'::jsonb WHERE trip_id = $1", [w.tripId]);
    await act(w, tapUpdate(user, `idl:${tokenOf(q.buttons[0]!.data!)}:0`));
    assert.equal(w.site.idOf("dana"), null);
    assert.equal((await links(w.tripId)).length, 0);
    assert.equal(w.site.calls.filter((c) => c === "set:dana").length, 0, "the site was never asked to write an organizer");
    // the site itself refuses an organizer even if asked
    assert.deepEqual(await w.site.setTelegramId(w.tripId, "dana", user), { kind: "refused" });
  });

  test("AC-10: more than 24 travellers: 24 buttons, the rest by typing", async () => {
    const w = await world();
    for (let i = 0; i < 30; i += 1) w.site.travellers.push({ username: `t${String(i).padStart(2, "0")}`, name: `ת${i}`, nameEn: `Traveller ${String(i).padStart(2, "0")}`, role: "member", telegramId: null });
    const q = await asked(w, nextId());
    assert.equal(q.buttons.length, 25, "24 names and 'none of these'");
    const user = q.chatId;
    const typed = await act(w, { update_id: ++updateId, message: { message_id: 1, chat: { id: user, type: "private" }, from: { id: user, first_name: "X" }, text: "Traveller 29" } } as unknown as TelegramUpdate);
    assert.equal(typed, true);
    assert.equal(w.site.idOf("t29"), user, "a name past the 24th is claimed by typing it");
  });

  // ── AC-11, AC-12 ───────────────────────────────────────────────────────────────────────────────────────────────────────────────

  test("AC-11: a typed traveller name has exactly the tap's outcome; a name matching none re-sends the list; the third miss ends the exchange", async () => {
    const w = await world();
    const user = nextId();
    await asked(w, user);
    const type = (text: string) => act(w, { update_id: ++updateId, message: { message_id: 1, chat: { id: user, type: "private" }, from: { id: user, first_name: "X" }, text } } as unknown as TelegramUpdate);
    assert.equal(await type("who knows"), true);
    assert.match(w.tg.to(user).at(-2)!.text, /couldn't match/);
    assert.ok(w.tg.last(user)!.buttons.length > 2, "the list is sent again");
    assert.equal(await type("nobody"), true);
    assert.equal(await type("still nobody"), true);
    assert.equal((await prompts(w.tripId))[0].state, "declined");
    assert.equal((await links(w.tripId)).length, 0);
    assert.equal(await type("Lee"), false, "the exchange is over: a later message is nobody's of ours");
    // the match
    const w2 = await world({ ownerChats: 1 });
    const u2 = nextId();
    await asked(w2, u2);
    assert.equal(await act(w2, { update_id: ++updateId, message: { message_id: 1, chat: { id: u2, type: "private" }, from: { id: u2, first_name: "X" }, text: " noa  LEVI " } } as unknown as TelegramUpdate), true);
    assert.equal(w2.site.idOf("noa"), u2);
    assert.equal((await links(w2.tripId))[0].verified_via, "group_chat_claim");
    assert.equal((await pool.query("SELECT 1 FROM control_plane.notification_outbox WHERE trip_id = $1 AND notification_type = 'telegram_identity_claim_notice'", [w2.tripId])).rowCount, 1);
  });

  test("with the switch OFF a typed name is nobody's of ours: nothing is read beyond one lookup, no route lookup, no site call, no Telegram call", async () => {
    const w = await world();
    const user = nextId();
    await asked(w, user);
    await setFeatureSwitch(pool, { switch: "telegram_identity_link", enabled: false, scope: "trip", trip: w.tripId, live: true, by: "test" });
    const callsBefore = [w.site.calls.length, w.tg.sent.length, w.tg.memberCalls];
    const consumed = await act(w, { update_id: ++updateId, message: { message_id: 1, chat: { id: user, type: "private" }, from: { id: user, first_name: "X" }, text: "Lee" } } as unknown as TelegramUpdate);
    assert.equal(consumed, false);
    assert.deepEqual([w.site.calls.length, w.tg.sent.length, w.tg.memberCalls], callsBefore);
    assert.equal((await links(w.tripId)).length, 0);
  });

  test("the lazy clean-up forgets expired and declined prompts older than 30 days once their quiet period is over, and never a used or blocked one", async () => {
    const w = await world();
    const insert = (state: string, ageDays: number, blockedForDays: number | null) => pool.query(
      `INSERT INTO control_plane.telegram_identity_prompts(id,trip_id,telegram_user_id,token_digest,state,created_at,expires_at,blocked_until)
       VALUES ($1,$2,$3,$4,$5, now() - ($6 || ' days')::interval, now(), CASE WHEN $7::int IS NULL THEN NULL ELSE now() + ($7 || ' days')::interval END)`,
      [uid("tip"), w.tripId, nextId(), String(seq++).padStart(64, "a"), state, String(ageDays), blockedForDays]);
    await insert("expired", 40, null);       // purged
    await insert("declined", 40, -10);      // purged: its quiet period ended
    await insert("expired", 5, null);       // kept: recent
    await insert("declined", 40, 3);        // kept: still quiet
    await insert("used", 400, null);        // kept: the organizer's list reads it
    await insert("blocked", 400, 100000);   // kept: a Release
    assert.equal(await reconcileSelfLinks(pool, w.tripId, null), 0);
    const left = (await prompts(w.tripId)).map((p) => p.state).sort();
    assert.deepEqual(left, ["blocked", "declined", "expired", "used"]);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.telegram_identity_prompts WHERE trip_id = $1 AND state = 'declined'", [w.tripId])).rows[0].n, 1);
  });

  test("a removed trip: a question already out claims nobody, by its button, a typed name or its start link", async () => {
    // What the teardown leaves: every chat binding closed, the trip marked, its slug retired. Each way in is driven on a live trip
    // first, so a refusal below is the removal's doing and not a way in that never worked.
    const remove = async (w: World) => {
      await pool.query("UPDATE control_plane.telegram_chat_bindings SET closed_at = now(), closed_reason = 'trip_destroyed' WHERE trip_id = $1", [w.tripId]);
      await pool.query("UPDATE control_plane.trips SET deletion_requested_at = now(), slug = 'retired-' || slug || '-20261230' WHERE id = $1", [w.tripId]);
    };
    const privately = (user: string, text: string) => ({ update_id: ++updateId, message: { message_id: ++updateId, chat: { id: user, type: "private" }, from: { id: user, first_name: "X" }, text } }) as unknown as TelegramUpdate;
    const ways: Array<[string, (w: World, user: string) => Promise<() => Promise<unknown>>]> = [
      ["button", async (w, user) => { const q = await asked(w, user); return () => act(w, tapUpdate(user, buttonFor(q, "Lee").data!)); }],
      ["typed name", async (w, user) => { await asked(w, user); return () => act(w, privately(user, "Lee")); }],
      ["start link", async (w, user) => {
        await say(w, user);
        const token = /start=ident_([a-f0-9]{16})/.exec(w.tg.last(w.group)!.buttons[0]!.url!)![1]!;
        return async () => {
          w.tg.privateOk.add(user);
          await act(w, privately(user, `/start ident_${token}`));
          const shown = w.tg.last(user);
          if (shown && shown.buttons.length > 0) await act(w, tapUpdate(user, buttonFor(shown, "Lee").data!));
        };
      }],
    ];
    for (const [label, open] of ways) {
      for (const removed of [false, true]) {
        const w = await world();
        const user = nextId();
        const answer = await open(w, user);
        if (removed) await remove(w);
        await answer();
        assert.deepEqual([(await links(w.tripId)).length, w.site.idOf("lee")], removed ? [0, null] : [1, user], `${label}, removed=${removed}`);
      }
    }
  });

  test("a typed word is never taken from a chat that is routed to a trip, with no open question, or with a command", async () => {
    const w = await world();
    const user = nextId();
    const type = (text: string, chat = user) => act(w, { update_id: ++updateId, message: { message_id: 1, chat: { id: chat, type: "private" }, from: { id: user, first_name: "X" }, text } } as unknown as TelegramUpdate);
    assert.equal(await type("Lee"), false, "no open question");
    await asked(w, user);
    assert.equal(await type("/help"), false, "a command goes its own way");
    assert.equal(await type("Lee", "123456"), false, "only from the person's own chat");
    await openBinding(pool, { tripId: w.tripId, chatId: user, platform: "telegram" });
    assert.equal(await type("Lee"), false, "a DM already bound to a trip's companion is never intercepted");
    assert.equal((await links(w.tripId)).length, 0);
  });

  test("AC-12: 'none of these' creates nothing, tells nobody, sends the fixed line, and keeps the person quiet for 7 days on this trip", async () => {
    const w = await world({ ownerChats: 1 });
    const user = nextId();
    const q = await asked(w, user);
    await act(w, tapUpdate(user, q.buttons.at(-1)!.data!));
    assert.equal(w.tg.last(user)!.text, "I can only link people on this trip's list. Ask the organizer to add you, then write here again.");
    assert.equal((await links(w.tripId)).length, 0);
    assert.equal((await pool.query("SELECT 1 FROM control_plane.notification_outbox WHERE trip_id = $1 AND notification_type = 'telegram_identity_claim_notice'", [w.tripId])).rowCount, 0);
    assert.ok(w.site.travellers.every((t) => t.telegramId === null));
    const before = w.tg.sent.length;
    w.clock.now += DECLINE_QUIET_MS - 60_000;
    await say(w, user);
    assert.equal(w.tg.sent.length, before, "still quiet just under 7 days");
    w.clock.now += 120_000;
    await say(w, user);
    assert.equal(w.tg.sent.length, before + 1, "asked again after 7 days");
  });

  // ── AC-14 ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  test("AC-14: a site without the roster, or whose roster rows have no `nameEn` (an older site or gateway), makes the feature do nothing, quietly", async () => {
    for (const mode of ["down", "old"] as const) {
      const w = await world();
      w.tg.privateOk.add("5");
      if (mode === "down") w.site.rosterDown = true; else w.site.withNameEn = false;
      await say(w, nextId());
      assert.equal(w.tg.sent.length, 0, mode);
      assert.equal((await prompts(w.tripId)).length, 0, mode);
      assert.ok(!w.logs.some((l) => /"level":"(warn|error)"/.test(l)), `nothing above info is logged (${mode})`);
    }
  });

  test("a tap on a site that lost its roster is the retry line and writes nothing", async () => {
    const w = await world();
    const user = nextId();
    const q = await asked(w, user);
    w.site.rosterDown = true;
    await act(w, tapUpdate(user, buttonFor(q, "Lee").data!));
    assert.equal(w.tg.answers.at(-1)!.text, "Can't check right now, try again in a minute.");
    assert.equal(w.site.calls.filter((c) => c.startsWith("set:")).length, 0);
  });

  // ── AC-15 ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  test("AC-15: the relay remembers a sender's guest photos for the media's hour only, per trip and per sender, bounded", () => {
    let now = 1_000_000;
    const ids = new SavedPhotoIds(() => now);
    ids.noteGuest("trip_a", "111", "p1");
    ids.noteGuest("trip_a", "222", "p2");
    ids.noteGuest("trip_b", "111", "p3");
    assert.deepEqual(ids.guestPhotosOf("trip_a", "111"), ["p1"], "B's guest photo stays out of A's list");
    assert.deepEqual(ids.guestPhotosOf("trip_a", "222"), ["p2"]);
    assert.deepEqual(ids.guestPhotosOf("trip_b", "111"), ["p3"], "another trip's photo is never offered");
    for (let i = 0; i < GUEST_PHOTOS_PER_SENDER + 5; i += 1) ids.noteGuest("trip_a", "333", `q${i}`);
    assert.equal(ids.guestPhotosOf("trip_a", "333").length, GUEST_PHOTOS_PER_SENDER);
    now += MEDIA_TTL_MS + 1;
    assert.deepEqual(ids.guestPhotosOf("trip_a", "111"), [], "older photos stay as they were");
  });

  // ── AC-18, AC-19 ───────────────────────────────────────────────────────────────────────────────────────────────────────────────

  test("AC-18: the People tile reads a self-made link: 'In the group' live, 'Not in the group' for a person who left; no id in the body", async () => {
    const w = await world();
    const user = nextId();
    const q = await asked(w, user);
    await act(w, tapUpdate(user, buttonFor(q, "Lee").data!));
    const server = http.createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ participants: w.site.travellers.filter((t) => !t.removed).map((t) => ({
        username: t.username, name: t.name, nameEn: t.nameEn, role: t.role, family: null, telegramLinked: t.telegramId !== null, lastLoginAt: null })) }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const deps = { db: pool, runtimeOrigin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, runtimeExchangeKey: "k" };
      let state: "in" | "out" = "in";
      const checker = new ChatMembershipChecker({ getChatMember: async () => ({ status: state === "in" ? "member" : "left" }) }, { ttlMs: 0 });
      const lee = async () => (await buildPeopleView(deps, checker, w.tripId)).people.find((p) => p.username === "lee")!;
      assert.equal((await lee()).telegram, "in_group");
      state = "out";
      assert.equal((await lee()).telegram, "not_in_group");
      const body = JSON.stringify(await buildPeopleView(deps, checker, w.tripId));
      assert.ok(!body.includes(user) && !body.includes("nameEn") && !body.includes("Lee Cohen"), "no id and no nameEn in the People response");
      assert.ok(!/"nameEn"/.test(body));
    } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
  });

  test("AC-19: a self-made link does not outlive its traveller: gone from the site's roster, or the account's membership ended", async () => {
    const w = await world();
    const user = nextId(); const user2 = nextId();
    const q = await asked(w, user);
    await act(w, tapUpdate(user, buttonFor(q, "Lee").data!));
    const q2 = await asked(w, user2);
    await act(w, tapUpdate(user2, buttonFor(q2, "Noa Levi").data!));
    assert.equal((await links(w.tripId)).length, 2);
    // an empty or unreadable roster deletes nothing
    assert.equal(await reconcileSelfLinks(pool, w.tripId, null), 0);
    assert.equal(await reconcileSelfLinks(pool, w.tripId, []), 0);
    // the site removed Lee: the next roster read drops the link
    w.site.travellers.find((t) => t.username === "lee")!.removed = true;
    assert.equal(await reconcileSelfLinks(pool, w.tripId, await w.site.roster()), 1);
    assert.deepEqual((await links(w.tripId)).map((r) => r.participant_username), ["noa"]);
    // Noa's account membership ends (the dashboard's Remove): her link goes in the same transaction
    const owner = await mkUser(pool, "Owner"); await mkMember(pool, w.tripId, owner, "owner");
    const account = await mkUser(pool, "Noa account"); await mkMember(pool, w.tripId, account, "member");
    await pool.query(
      `INSERT INTO control_plane.site_invites (id, trip_id, created_by, intended_display_name, runtime_username, token_digest, state, expires_at, redeemed_by, redeemed_at)
       VALUES ($1,$2,$3,'Noa Levi','noa',$4,'redeemed',now()+interval '1 day',$5,now())`,
      [`invite_${uid("x").slice(2)}`, w.tripId, owner, `sha256:${"b".repeat(64)}`, account]);
    assert.deepEqual(await removeMember(pool, { tripId: w.tripId, actorUserId: owner, targetUserId: account }), { ok: true });
    assert.equal((await links(w.tripId)).length, 0);
    // an interview-made organizer link is never touched by either
    await pool.query("INSERT INTO control_plane.trip_person_links(id,trip_id,telegram_user_id,participant_username,display_name,role,verified_via) VALUES ($1,$2,$3,'dana','Dana','organizer','interview_chat')", [uid("tpl"), w.tripId, nextId()]);
    assert.equal(await reconcileSelfLinks(pool, w.tripId, await w.site.roster()), 0);
    assert.equal((await links(w.tripId)).length, 1);
  });

  // ── Release (the library half; the routes are in telegram-identity-links-routes.test.ts) ──────────────────────────────────────

  test("AC-17: Release clears the site's id only if it still equals, deletes the link, frees the traveller, blocks that account, and says nothing to them", async () => {
    const w = await world();
    const user = nextId();
    const q = await asked(w, user);
    await act(w, tapUpdate(user, buttonFor(q, "Lee").data!));
    const [self] = await listSelfLinks(pool, w.tripId);
    assert.deepEqual(Object.keys(self!).sort(), ["id", "linkedAt", "name", "telegramFirstName", "telegramUsername", "username"]);
    const sentBefore = w.tg.sent.length;
    assert.deepEqual(await releaseSelfLink(pool, { site: w.site }, { tripId: w.tripId, linkId: self!.id }), { ok: true });
    assert.equal(w.site.idOf("lee"), null);
    assert.equal((await links(w.tripId)).length, 0);
    assert.equal(w.tg.sent.length, sentBefore, "nothing is sent to the released person");
    assert.ok(w.site.travellers.find((t) => t.username === "lee")!.telegramId === null);
    assert.ok((await eligibleTravellers(pool, w.tripId, (await w.site.roster())!)).some((t) => t.username === "lee"), "claimable again");
    // blocked from prompts on this trip, however long after
    w.clock.now += 400 * 24 * 3600_000;
    await say(w, user);
    assert.equal(w.tg.sent.length, sentBefore, "the released account is not asked again");
    // releasing again, or a link of another trip, is a 404 that changes nothing
    assert.deepEqual(await releaseSelfLink(pool, { site: w.site }, { tripId: w.tripId, linkId: self!.id }), { ok: false, reason: "NOT_FOUND" });
    const other = await world();
    const u2 = nextId();
    const q2 = await asked(other, u2);
    await act(other, tapUpdate(u2, buttonFor(q2, "Lee").data!));
    const [foreign] = await listSelfLinks(pool, other.tripId);
    assert.deepEqual(await releaseSelfLink(pool, { site: w.site }, { tripId: w.tripId, linkId: foreign!.id }), { ok: false, reason: "NOT_FOUND" });
    assert.equal((await links(other.tripId)).length, 1);
    // a site that REFUSES the clear, or answers anything else: not released, nothing changes (R1)
    const w4 = await world();
    const u4 = nextId();
    const q4 = await asked(w4, u4);
    await w4.link.handle(tapUpdate(u4, buttonFor(q4, "Lee").data!));
    await w4.link.settled();
    const [kept] = await listSelfLinks(pool, w4.tripId);
    for (const answer of [{ kind: "refused" }, { kind: "taken" }, { kind: "feature_off" }, { kind: "unreachable", reason: "HTTP_502" }] as const) {
      const refusing = { ...w4.site, clearTelegramId: async () => answer } as unknown as IdentitySite;
      assert.deepEqual(await releaseSelfLink(pool, { site: refusing }, { tripId: w4.tripId, linkId: kept!.id }), { ok: false, reason: "SITE_UNREACHABLE" }, JSON.stringify(answer));
    }
    assert.equal((await links(w4.tripId)).length, 1, "a refused Release deleted nothing");
    assert.equal((await pool.query("SELECT 1 FROM control_plane.telegram_identity_prompts WHERE trip_id = $1 AND state = 'blocked'", [w4.tripId])).rowCount, 0, "and blocked nobody");
    assert.equal(w4.site.idOf("lee"), u4);
    // a site that is down: nothing changes, and a retry works
    w.site.clearFails = true;
    const w3 = await world();
    const u3 = nextId();
    const q3 = await asked(w3, u3);
    await act(w3, tapUpdate(u3, buttonFor(q3, "Avi Katz").data!));
    const [mine] = await listSelfLinks(pool, w3.tripId);
    w3.site.clearFails = true;
    assert.deepEqual(await releaseSelfLink(pool, { site: w3.site }, { tripId: w3.tripId, linkId: mine!.id }), { ok: false, reason: "SITE_UNREACHABLE" });
    assert.equal((await links(w3.tripId)).length, 1);
    w3.site.clearFails = false;
    assert.deepEqual(await releaseSelfLink(pool, { site: w3.site }, { tripId: w3.tripId, linkId: mine!.id }), { ok: true });
  });

  test("a Release does not clear an id the site now holds for someone else: the id is compared on the site, not assumed", async () => {
    const w = await world();
    const user = nextId();
    const q = await asked(w, user);
    await act(w, tapUpdate(user, buttonFor(q, "Lee").data!));
    w.site.travellers.find((t) => t.username === "lee")!.telegramId = "12345"; // an organizer re-bound it by hand meanwhile
    const [self] = await listSelfLinks(pool, w.tripId);
    assert.deepEqual(await releaseSelfLink(pool, { site: w.site }, { tripId: w.tripId, linkId: self!.id }), { ok: true });
    assert.equal(w.site.idOf("lee"), "12345", "the organizer's own binding stays");
  });

  // ── AC-20 ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  test("AC-20: no log line, group line or prompt carries a Telegram id, a chat id or a token", async () => {
    const w = await world({ ownerChats: 1 });
    const a = nextId(); const b = nextId();
    await say(w, a, { message_id: 3 });
    const q = await asked(w, b);
    await act(w, tapUpdate(b, buttonFor(q, "Lee").data!));
    await act(w, tapUpdate(b, buttonFor(q, "Avi Katz").data!));
    const groupLines = JSON.stringify(w.tg.to(w.group).map((line) => ({ text: line.text, buttons: line.buttons })));
    const invitation = /start=ident_([a-f0-9]{16})/.exec(groupLines)![1]!;
    const logs = w.logs.join("\n");
    // The group line carries the invitation token BY DESIGN (it is the start link) and must carry no id; the logs carry neither.
    for (const secret of [a, b, w.group, ...w.ownerChats]) {
      assert.ok(!groupLines.includes(secret), "the group line carries an id");
      assert.ok(!logs.includes(secret), "a log line carries an id");
    }
    for (const secret of [invitation, tokenOf(q.buttons[0]!.data!)]) assert.ok(!logs.includes(secret), "a log line carries a token");
    // the stored token is a digest
    const stored = JSON.stringify(await prompts(w.tripId));
    assert.ok(!stored.includes(tokenOf(q.buttons[0]!.data!)), "the table holds the digest, never the token");
  });

  test("the notice words carry a first name, a handle and the traveller, in the trip's language, and never an id", () => {
    assert.equal(identityClaimNoticeText({ first_name: "Leo", username: "leo_tg", traveller: "Lee", language: "en" }), "Leo (@leo_tg) linked themselves as Lee from the trip's group. Not them? Release it on the trip page.");
    assert.equal(identityClaimNoticeText({ first_name: "Leo", traveller: "Lee" }), "Leo linked themselves as Lee from the trip's group. Not them? Release it on the trip page.");
    assert.match(identityClaimNoticeText({ username: "leo_tg", traveller: "לי", language: "he" })!, /@leo_tg/);
    assert.equal(identityClaimNoticeText({ first_name: "Leo" }), null, "no traveller, no notice");
    assert.ok(!identityClaimNoticeText({ first_name: "Leo", username: "bad handle!", traveller: "Lee" })!.includes("bad handle"));
  });

  // ── the poll loop ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

  test("through the poll loop: the identity link is asked first, its own taps are consumed, and a group message is STILL dispatched to the companion", async () => {
    const w = await world();
    await pool.query("UPDATE control_plane.trips SET assistant_names = $2 WHERE id = $1", [w.tripId, ["Rio"]]);
    const user = nextId();
    const pushed: WireMessageEvent[] = [];
    const connector = { pushInbound: (event: WireMessageEvent) => { pushed.push(event); return true; } };
    const run = async (updates: unknown[]) => {
      w.tg.queued = [updates];
      const end = startTripBotPoller({ db: pool, telegram: w.tg as unknown as TelegramClient, connector: connector as never, identityLink: w.link }, { longPollSeconds: 0, maxBackoffMs: 10 });
      await new Promise((resolve) => setTimeout(resolve, 400));
      end();
      await w.link.settled();
    };
    w.tg.privateOk.add(user);
    await run([{ update_id: 11, message: { message_id: 3, from: { id: user, first_name: "Noa", last_name: "Levi" }, chat: { id: w.group, type: "supergroup" }, text: "Rio, what time is check-in?" } }]);
    assert.equal(pushed.length, 1, "the companion still gets the turn: the trigger never delays or replaces it");
    const q = w.tg.last(user)!;
    assert.match(q.text, /Are you Noa Levi\?/);
    // the tap is the identity link's own: nothing else answers it, and the claim is made
    pushed.length = 0;
    await run([{ update_id: 12, callback_query: { id: "cbx", data: q.buttons[0]!.data, from: { id: user, first_name: "Noa" }, message: { message_id: 4, chat: { id: user, type: "private" } } } }]);
    assert.equal(pushed.length, 0);
    assert.equal(w.site.idOf("noa"), user);
    assert.equal((await links(w.tripId)).length, 1);
    // Without an identity link in the deps, the same message is dispatched exactly as before and nothing is asked.
    const plain = await world();
    await pool.query("UPDATE control_plane.trips SET assistant_names = $2 WHERE id = $1", [plain.tripId, ["Rio"]]);
    plain.tg.queued = [[{ update_id: 13, message: { message_id: 5, from: { id: user, first_name: "Noa" }, chat: { id: plain.group, type: "supergroup" }, text: "Rio, hi" } }]];
    const end = startTripBotPoller({ db: pool, telegram: plain.tg as unknown as TelegramClient, connector: connector as never }, { longPollSeconds: 0, maxBackoffMs: 10 });
    await new Promise((resolve) => setTimeout(resolve, 400));
    end();
    assert.equal(plain.tg.sent.filter((s) => s.buttons.some((b) => b.url?.includes("ident_"))).length, 0);
  });

  // ── the migration ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

  test("migration: 'group_chat_claim' is allowed for a Telegram link and never for WhatsApp; one Telegram link per traveller; one open prompt per person", async () => {
    const w = await world();
    const insert = (over: { user: string; username: string | null; via: string; platform?: string }) => pool.query(
      `INSERT INTO control_plane.trip_person_links(id,trip_id,telegram_user_id,participant_username,display_name,role,verified_via,platform)
       VALUES ($1,$2,$3,$4,'X','participant',$5,$6)`, [uid("tpl"), w.tripId, over.user, over.username, over.via, over.platform ?? "telegram"]);
    await insert({ user: "111", username: "lee", via: "group_chat_claim" });
    await assert.rejects(insert({ user: "222", username: "lee", via: "group_chat_claim" }), /trip_person_links_tg_traveller_idx/);
    await assert.rejects(insert({ user: "333", username: "avi", via: "made_up" }), /verified_via_check/);
    await assert.rejects(insert({ user: `wa_${"a".repeat(32)}`, username: "avi", via: "group_chat_claim", platform: "whatsapp" }), /verified_via_check/);
    await insert({ user: "444", username: "avi", via: "interview_chat" });
    const prompt = (state: string) => pool.query(
      `INSERT INTO control_plane.telegram_identity_prompts(id,trip_id,telegram_user_id,token_digest,state,expires_at) VALUES ($1,$2,'555',$3,$4,now())`,
      [uid("tip"), w.tripId, "a".repeat(63) + String(seq++ % 10), state]);
    await prompt("open");
    await assert.rejects(prompt("open"), /telegram_identity_prompts_open_idx/);
    const partial = await pool.query("SELECT indexdef FROM pg_indexes WHERE schemaname = 'control_plane' AND indexname = 'telegram_identity_prompts_open_user_idx'");
    assert.match(partial.rows[0].indexdef, /\(telegram_user_id\) WHERE \(state = 'open'::text\)/, "a private text's lookup is a partial index over open prompts only");
    await prompt("expired");
    await assert.rejects(prompt("nonsense"), /state_check/);
    await assert.rejects(pool.query("INSERT INTO control_plane.telegram_identity_prompts(id,trip_id,telegram_user_id,token_digest,expires_at) VALUES ($1,$2,'abc',$3,now())", [uid("tip"), w.tripId, "b".repeat(64)]), /user_shape/);
    await assert.rejects(pool.query("INSERT INTO control_plane.telegram_identity_prompts(id,trip_id,telegram_user_id,token_digest,telegram_first_name,expires_at) VALUES ($1,$2,'9',$3,'a@b',now())", [uid("tip"), w.tripId, "c".repeat(64)]), /first_name_check/);
  });

  test("migration: existing duplicate Telegram links make it WARN and skip the index instead of choosing a row; claimTraveller still enforces the rule", async () => {
    // A database one migration short, with the duplicate planted, then the migration applied on top.
    const client = await pool.connect();
    const dir = await mkdtemp(join(tmpdir(), "mig-dup-"));
    try {
      for (const name of await readdir(MIGRATIONS_DIR)) if (name.endsWith(".sql") && name !== "20261206120000_telegram_identity_link.sql") await copyFile(join(MIGRATIONS_DIR, name), join(dir, name));
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
      await applyMigrations(client, dir);
      const trip = await mkTrip(pool);
      for (const user of ["701", "702"]) {
        await pool.query("INSERT INTO control_plane.trip_person_links(id,trip_id,telegram_user_id,participant_username,display_name,role,verified_via) VALUES ($1,$2,$3,'lee','Lee','organizer','interview_chat')", [uid("tpl"), trip, user]);
      }
      const notices: string[] = [];
      client.on("notice", (n) => notices.push(String(n.message)));
      await copyFile(join(MIGRATIONS_DIR, "20261206120000_telegram_identity_link.sql"), join(dir, "20261206120000_telegram_identity_link.sql"));
      assert.deepEqual(await applyMigrations(client, dir), ["20261206120000_telegram_identity_link.sql"]);
      assert.ok(notices.some((m) => /NOT created/.test(m)), "a warning says the index was skipped");
      const index = await pool.query("SELECT 1 FROM pg_indexes WHERE schemaname = 'control_plane' AND indexname = 'trip_person_links_tg_traveller_idx'");
      assert.equal(index.rowCount, 0);
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.trip_person_links WHERE trip_id = $1", [trip])).rows[0].n, 2, "no row was chosen or dropped");
      // the writer does not rely on the index
      const site = new StandInSite();
      site.travellers = [{ username: "lee", name: "לי", nameEn: "Lee", role: "member", telegramId: null }];
      assert.deepEqual(await claimTraveller(pool, { site }, { tripId: trip, username: "lee", displayName: "Lee", telegramUserId: "703" }), { ok: false, reason: "taken" });
    } finally {
      client.release();
      pool = await (async () => { await pool.end(); return freshDatabase(); })();
    }
  });
});
