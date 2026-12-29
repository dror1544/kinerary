/**
 * Owner dashboard S6, announcements to active users (docs/specs/sprint-10/x-owner-dashboard.md, AC-11..AC-15 and AC-8's matrix for the new
 * routes). DB-backed: runs against `CONTROL_PLANE_TEST_DATABASE_URL` and drops the schema it is handed.
 *
 * Two producers reach a send: the PREVIEW (counts) and the WORKER (rows). Both are exercised below, and the count is compared with the rows.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { ownerPortalSettings, validateArchitectureProfile } from "../src/config.js";
import { applyMigrations } from "../src/migrations.js";
import { createOwnerAccount, createOwnerKey, createOwnerSession } from "../src/owner-auth.js";
import type { OwnerDependencies } from "../src/owner-routes.js";
import type { AnnouncementDeps } from "../src/announcement-routes.js";
import { clearZoneCache, runAnnouncementTick } from "../src/announcement-worker.js";
import { inDaytime, parseDraft, phaseOf, EMPTY_FIELDS, unsubscribeToken, verifyUnsubscribeToken, setConsent } from "../src/announcements.js";
import { digestTelegramId } from "../src/identity.js";
import type { MailMessage } from "../src/mailer.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const skip = !testDatabaseUrl();
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const HOST = "owner.example.test";
const ORIGIN = `https://${HOST}`;
const PORTAL = "https://organizer.example.test";
const SECRET = "unsubscribe-signing-key-for-tests";
const TEST_CHAT = "99000001";
const TEST_EMAIL = "owner@example.test";
const suffix = randomBytes(4).toString("hex");
const hex = (n: number) => randomBytes(n).toString("hex");
const baseProfile = {
  version: 1, environment: "test", public_api: { bind_host: "127.0.0.1", port: 4310 },
  worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: 4311 },
  database: { connection_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
  adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" },
  test_resources: { enabled: false },
};
const profile = validateArchitectureProfile(baseProfile);

// 2026-12-10 12:00 UTC: daytime in UTC, night (21:00) in Tokyo.
const NOON = Date.UTC(2026, 11, 10, 12, 0, 0);
let clock = NOON;
let pool: pg.Pool;
const apps: Array<ReturnType<typeof buildApp>> = [];

/** What the "bot" and the "mailer" were asked to send. A fake of each: nothing leaves the test. */
const telegramSent: Array<{ chatId: string; text: string }> = [];
const mailSent: MailMessage[] = [];
const addresses = new Map<string, string>();
let zones: Record<string, string | null> = {};

function announcementDeps(over: Partial<AnnouncementDeps> = {}): AnnouncementDeps {
  return {
    mailer: { send: async (m) => { mailSent.push(m); } },
    addressFor: async (userId) => addresses.get(userId) ?? null,
    unsubscribe: { secret: SECRET, origin: PORTAL },
    telegram: { sendMessage: async (p) => { telegramSent.push({ chatId: p.chatId, text: p.text }); } },
    testDestination: { email: TEST_EMAIL, telegramChatId: TEST_CHAT },
    zoneFor: async (tripId) => (tripId in zones ? zones[tripId]! : "UTC"),
    ...over,
  };
}
function ownerDeps(announcements: AnnouncementDeps | undefined = announcementDeps()): OwnerDependencies {
  return { db: pool, origin: ORIGIN, host: HOST, secureCookies: true, sessionTtlSeconds: 3600, log: () => {}, now: () => clock, ...(announcements ? { announcements } : {}) };
}
function appWith(announcements?: AnnouncementDeps | undefined) {
  const app = buildApp(profile, { owner: ownerDeps(announcements) });
  apps.push(app);
  return app;
}
const onHost = (extra: Record<string, string> = {}) => ({ host: HOST, "x-kinerary-owner-vhost": "1", ...extra });
const json = { "content-type": "application/json" };

interface Owner { id: string; act: string; read: string; cookie: string; csrf: string }
async function makeOwner(name: string): Promise<Owner> {
  const created = await createOwnerAccount(pool, `${name}${suffix}`, "correct horse battery staple");
  assert.equal(created.ok, true);
  const id = (created as { ownerId: string }).ownerId;
  const act = await createOwnerKey(pool, id, "act", "act");
  const read = await createOwnerKey(pool, id, "read", "read");
  const session = await createOwnerSession(pool, id, 3600);
  return { id, act: act.secret, read: read.secret, cookie: `kit_owner_session=${encodeURIComponent(session.token)}; kit_owner_csrf=${encodeURIComponent(session.csrf)}`, csrf: session.csrf };
}
const bearer = (secret: string, extra: Record<string, string> = {}) => onHost({ authorization: `Bearer ${secret}`, ...json, ...extra });

// ── fixtures ──────────────────────────────────────────────────────────────────

const uid = () => `user_${suffix}${hex(5)}`;
let chatSeq = 70_000_000;
async function user(name: string): Promise<string> {
  const id = uid();
  await pool.query("INSERT INTO control_plane.users(id,status,display_name) VALUES ($1,'active',$2)", [id, name]);
  return id;
}
async function trip(slug: string, lifecycle: string, start: string | null, end: string | null): Promise<string> {
  const id = `trip_${suffix}${hex(5)}`;
  await pool.query("INSERT INTO control_plane.trips(id,slug,lifecycle_state,start_date,end_date) VALUES ($1,$2,$3,$4,$5)", [id, `${slug}-${suffix}${hex(2)}`, lifecycle, start, end]);
  return id;
}
async function member(tripId: string, userId: string, role: "owner" | "organizer" | "member"): Promise<void> {
  const dashboard = role !== "member";
  await pool.query(
    "INSERT INTO control_plane.trip_memberships(id,trip_id,user_id,role,status,dashboard_access,runtime_access) VALUES ($1,$2,$3,$4,'active',$5,true)",
    [`mbr_${hex(10)}`, tripId, userId, role, dashboard],
  );
}
/** The person has a private chat with the bot: a Telegram link (digest) and an open binding on the chat (the raw id). Returns the chat id. */
async function dmChat(userId: string, tripId: string, kind: "organizer" | "member" = "organizer"): Promise<string> {
  const chatId = String(++chatSeq);
  const digest = digestTelegramId(chatId);
  if (kind === "organizer") {
    await pool.query("INSERT INTO control_plane.telegram_organizer_links(id,user_id,telegram_subject_digest,verified_via) VALUES ($1,$2,$3,'enrollment_redemption')", [`tol_${hex(10)}`, userId, digest]);
  } else {
    await pool.query("INSERT INTO control_plane.telegram_member_links(id,user_id,trip_id,telegram_subject_digest,verified_via) VALUES ($1,$2,$3,$4,'mini_app_invite_redemption')", [`tml_${hex(10)}`, userId, tripId, digest]);
  }
  await pool.query("INSERT INTO control_plane.telegram_chat_bindings(id,chat_id,trip_id,hermes_profile) VALUES ($1,$2,$3,'p')", [`bind_${hex(10)}`, chatId, tripId]);
  return chatId;
}
async function group(tripId: string): Promise<string> {
  const chatId = `-100${++chatSeq}`;
  await pool.query("INSERT INTO control_plane.telegram_chat_bindings(id,chat_id,trip_id,hermes_profile) VALUES ($1,$2,$3,'p')", [`bind_${hex(10)}`, chatId, tripId]);
  return chatId;
}
async function whatsappGroup(tripId: string): Promise<void> {
  await pool.query("INSERT INTO control_plane.telegram_chat_bindings(id,chat_id,trip_id,hermes_profile,platform,transport_address) VALUES ($1,$2,$3,'p','whatsapp','x@g.us')", [`bind_${hex(10)}`, `wa_${hex(16)}@g`, tripId]);
}

async function resetData(): Promise<void> {
  await pool.query("DELETE FROM control_plane.announcement_deliveries");
  await pool.query("DELETE FROM control_plane.announcements");
  await pool.query("DELETE FROM control_plane.product_news_consent");
  await pool.query("DELETE FROM control_plane.organizer_addresses");
  await pool.query("DELETE FROM control_plane.telegram_chat_bindings");
  await pool.query("DELETE FROM control_plane.telegram_member_links");
  await pool.query("DELETE FROM control_plane.telegram_organizer_links");
  await pool.query("DELETE FROM control_plane.trip_memberships");
  await pool.query("DELETE FROM control_plane.trips WHERE slug LIKE '%-' || $1 || '%'", [suffix]);
  await pool.query("DELETE FROM control_plane.owner_accounts");
  telegramSent.length = 0; mailSent.length = 0; addresses.clear(); zones = {}; clearZoneCache(); clock = NOON;
}

async function create(app: ReturnType<typeof appWith>, owner: Owner, body: Record<string, unknown>) {
  const response = await app.inject({ method: "POST", url: "/v1/owner/announcements", headers: bearer(owner.act), payload: body });
  assert.equal(response.statusCode, 201, response.body);
  return (response.json() as { announcement: { id: string } }).announcement.id;
}
const preview = async (app: ReturnType<typeof appWith>, owner: Owner, id: string) =>
  (await app.inject({ method: "GET", url: `/v1/owner/announcements/${id}/preview`, headers: bearer(owner.read) })).json() as Record<string, any>;
const send = (app: ReturnType<typeof appWith>, owner: Owner, id: string) => app.inject({ method: "POST", url: `/v1/owner/announcements/${id}/send`, headers: bearer(owner.act), payload: {} });
const worker = (over: Partial<Parameters<typeof runAnnouncementTick>[0]> = {}) => {
  const d = announcementDeps();
  return runAnnouncementTick({ db: pool, mailer: d.mailer!, addressFor: d.addressFor!, unsubscribe: d.unsubscribe!, telegram: d.telegram!, zoneFor: d.zoneFor!, now: () => new Date(clock), log: () => {}, ...over });
};
const body = { subjectEn: "Captions", textEn: "Photo captions can now be edited.", textHe: "אפשר לערוך כיתובים לתמונות.", audience: { kind: "organizers", state: null, tripId: null }, channels: ["telegram_dm"], groupPost: false };

// ── pure rules ────────────────────────────────────────────────────────────────

describe("announcement rules without a database", () => {
  const at = (iso: string) => new Date(iso);
  test("a trip is running only when built and within a day of its dates, or when its dates are unknown", () => {
    const built = { lifecycle: "active", startDate: "2026-12-08", endDate: "2026-12-14" };
    assert.equal(phaseOf(built, at("2026-12-10T12:00:00Z")), "active");
    assert.equal(phaseOf(built, at("2026-12-07T12:00:00Z")), "active", "a day of margin before");
    assert.equal(phaseOf(built, at("2026-12-15T12:00:00Z")), "active", "a day of margin after");
    assert.equal(phaseOf(built, at("2026-12-06T12:00:00Z")), "upcoming");
    assert.equal(phaseOf(built, at("2026-12-16T12:00:00Z")), "past");
    assert.equal(phaseOf({ lifecycle: "active", startDate: null, endDate: null }, at("2026-12-10T12:00:00Z")), "active", "unknown dates fail safe: running");
    assert.equal(phaseOf({ lifecycle: "completed", startDate: "2026-06-08", endDate: "2026-06-14" }, at("2026-12-10T12:00:00Z")), "past");
    assert.equal(phaseOf({ lifecycle: "completed", startDate: null, endDate: null }, at("2026-12-10T12:00:00Z")), "past");
    assert.equal(phaseOf({ lifecycle: "intake_in_progress", startDate: null, endDate: null }, at("2026-12-10T12:00:00Z")), "upcoming");
  });
  test("daytime is the trip's local 09:00-20:00, and an unknown or invalid zone is never daytime", () => {
    assert.equal(inDaytime(at("2026-12-10T12:00:00Z"), "UTC"), true);
    assert.equal(inDaytime(at("2026-12-10T12:00:00Z"), "Asia/Tokyo"), false, "21:00 in Tokyo");
    assert.equal(inDaytime(at("2026-12-10T00:30:00Z"), "Asia/Tokyo"), true, "09:30 in Tokyo");
    assert.equal(inDaytime(at("2026-12-10T08:59:00Z"), "UTC"), false);
    assert.equal(inDaytime(at("2026-12-10T20:00:00Z"), "UTC"), false);
    assert.equal(inDaytime(at("2026-12-10T12:00:00Z"), null), false);
    assert.equal(inDaytime(at("2026-12-10T12:00:00Z"), "Not/AZone"), false);
  });
  test("the unsubscribe link is bound to one user and one key; a changed character or another key is refused", () => {
    const token = unsubscribeToken(SECRET, "user_abcdefgh12");
    assert.deepEqual(verifyUnsubscribeToken(SECRET, token), { userId: "user_abcdefgh12" });
    assert.equal(verifyUnsubscribeToken("another key", token), null);
    assert.equal(verifyUnsubscribeToken(SECRET, token.replace("abcdefgh12", "abcdefgh13")), null);
    assert.equal(verifyUnsubscribeToken(SECRET, `${token}x`), null);
    assert.equal(verifyUnsubscribeToken(SECRET, undefined), null);
    assert.equal(verifyUnsubscribeToken(SECRET, "v1.user_abcdefgh12."), null);
  });
  test("the profile's announcements block names the owner's own test destinations; a group chat id, an unknown key or a malformed address sets the whole owner block aside", () => {
    const proxied = { ...baseProfile, public_api: { ...baseProfile.public_api, trust_proxy: ["127.0.0.1"] } };
    const ok = validateArchitectureProfile({ ...proxied, owner: { origin: ORIGIN, announcements: { unsubscribe_secret_ref: "env://NEWS_KEY", address_key_secret_ref: "env://ADDRESS_KEY", test_email: "me@example.test", test_telegram_chat_id: "12345" } } });
    assert.deepEqual(ownerPortalSettings(ok, () => {})?.announcements, { unsubscribeSecretRef: "env://NEWS_KEY", addressKeySecretRef: "env://ADDRESS_KEY", testEmail: "me@example.test", testTelegramChatId: "12345" });
    for (const bad of [{ test_telegram_chat_id: "-100123" }, { test_telegram_chat_id: "wa_x@g" }, { test_email: "not an address" }, { destination: "x" }, { unsubscribe_secret_ref: "plain-secret" }, { address_key_secret_ref: "the-key-itself" }]) {
      const lines: string[] = [];
      const profileWithBad = validateArchitectureProfile({ ...proxied, owner: { origin: ORIGIN, announcements: bad } });
      assert.equal(ownerPortalSettings(profileWithBad, (l) => lines.push(l)), undefined, JSON.stringify(bad));
      assert.match(lines.join(""), /owner\.disabled/);
    }
  });
  test("a draft is validated with closed errors, and there is no WhatsApp channel word", () => {
    assert.deepEqual(parseDraft({ channels: ["whatsapp"] }, EMPTY_FIELDS), { ok: false, error: "INVALID_CHANNELS" });
    assert.deepEqual(parseDraft({ channels: ["email", "email"] }, EMPTY_FIELDS), { ok: false, error: "INVALID_CHANNELS" });
    assert.deepEqual(parseDraft({ audience: { kind: "trip", state: null, tripId: null } }, EMPTY_FIELDS), { ok: false, error: "INVALID_AUDIENCE" });
    assert.deepEqual(parseDraft({ audience: { kind: "everyone", state: null, tripId: null } }, EMPTY_FIELDS), { ok: false, error: "INVALID_AUDIENCE" });
    assert.deepEqual(parseDraft({ textEn: "x\u0000y" }, EMPTY_FIELDS), { ok: false, error: "INVALID_TEXT" });
    assert.deepEqual(parseDraft({ subjectEn: "a\nb" }, EMPTY_FIELDS), { ok: false, error: "INVALID_SUBJECT" });
    assert.deepEqual(parseDraft({ owner_id: "x" }, EMPTY_FIELDS), { ok: false, error: "UNKNOWN_FIELD" });
    assert.equal(parseDraft({ textEn: "line one\nline two" }, EMPTY_FIELDS).ok, true);
  });
});

// ── the routes and the worker ─────────────────────────────────────────────────

describe("owner dashboard S6: announcements", { skip: skip ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  before(async () => {
    pool = testPool();
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
      await applyMigrations(client, migrationsDir);
    } finally { client.release(); }
  });
  after(async () => {
    for (const app of apps) await app.close().catch(() => {});
    await pool.end();
  });
  beforeEach(resetData);

  /** The shared world: a running trip (owner + a member), a past trip (owner + two members), an upcoming trip (owner). */
  async function world() {
    const runningTrip = await trip("running", "active", "2026-12-08", "2026-12-14");
    const pastTrip = await trip("past", "completed", "2026-06-01", "2026-06-10");
    const soonTrip = await trip("soon", "ready_private", "2027-02-01", "2027-02-10");
    const runOwner = await user("Run Owner"); const runMember = await user("Run Member");
    const pastOwner = await user("Past Owner"); const pastYes = await user("Past Yes"); const pastNo = await user("Past No");
    const soonOwner = await user("Soon Owner");
    await member(runningTrip, runOwner, "owner"); await member(runningTrip, runMember, "member");
    await member(pastTrip, pastOwner, "owner"); await member(pastTrip, pastYes, "member"); await member(pastTrip, pastNo, "member");
    await member(soonTrip, soonOwner, "owner");
    for (const [u, t] of [[runOwner, runningTrip], [pastOwner, pastTrip], [soonOwner, soonTrip]] as const) await dmChat(u, t);
    await dmChat(runMember, runningTrip, "member"); await dmChat(pastYes, pastTrip, "member"); await dmChat(pastNo, pastTrip, "member");
    await setConsent(pool, runMember, "telegram_dm", "in", "news_command");
    await setConsent(pool, pastYes, "telegram_dm", "in", "news_command");
    return { runningTrip, pastTrip, soonTrip, runOwner, runMember, pastOwner, pastYes, pastNo, soonOwner };
  }

  describe("AC-11: the audience, and the count is the send", () => {
    test("organizers are in by default, a member only after yes, and a member of a running trip never; the preview count equals the rows queued and the messages sent", async () => {
      const w = await world();
      const owner = await makeOwner("alice"); const app = appWith();
      // Everyone the audience can name: organizers of every trip (3), and members of every state.
      const orgId = await create(app, owner, body);
      let p = await preview(app, owner, orgId);
      assert.equal(p.telegramDm.recipients, 3, "three organizers, all with a chat, all in by default");
      assert.equal(p.audience.excludedTripRunning, 0);

      const memberId = await create(app, owner, { ...body, audience: { kind: "members", state: null, tripId: null } });
      p = await preview(app, owner, memberId);
      assert.equal(p.telegramDm.recipients, 1, "only the past trip's member who said yes");
      assert.equal(p.audience.excludedTripRunning, 1, "the member of the running trip is left out by the running-trip rule, even though they said yes");
      assert.equal(p.telegramDm.excluded.optedOut, 1, "the other past member never said yes");

      const sent = await send(app, owner, memberId);
      assert.equal(sent.statusCode, 202, sent.body);
      assert.deepEqual((sent.json() as any).queued, { email: 0, telegramDm: 1, telegramGroup: 0 });
      const rows = await pool.query("SELECT user_id, channel, result FROM control_plane.announcement_deliveries WHERE announcement_id = $1", [memberId]);
      assert.equal(rows.rowCount, p.telegramDm.recipients, "the rows queued are the count shown");
      assert.deepEqual(rows.rows.map((r) => r.user_id), [w.pastYes]);
      const summary = await worker();
      assert.equal(summary.sent, 1);
      assert.equal(telegramSent.length, p.telegramDm.recipients, "and the messages sent are the same number");
      assert.equal((await pool.query("SELECT state FROM control_plane.announcements WHERE id = $1", [memberId])).rows[0].state, "sent");
    });

    test("an organizer who opted out is excluded; an organizer of a running trip still gets it; the phase filter picks upcoming or past organizers", async () => {
      const w = await world();
      const owner = await makeOwner("alice"); const app = appWith();
      await setConsent(pool, w.pastOwner, "telegram_dm", "out", "stop_reply");
      let p = await preview(app, owner, await create(app, owner, body));
      assert.equal(p.telegramDm.recipients, 2, "the opted-out organizer is gone, the organizer of the running trip is still there");
      assert.equal(p.telegramDm.excluded.optedOut, 1);
      p = await preview(app, owner, await create(app, owner, { ...body, audience: { kind: "organizers", state: "upcoming", tripId: null } }));
      assert.equal(p.telegramDm.recipients, 1);
      p = await preview(app, owner, await create(app, owner, { ...body, audience: { kind: "organizers", state: "past", tripId: null } }));
      assert.equal(p.telegramDm.recipients, 0, "the only past organizer opted out");
    });

    test("one trip: its organizer and its opted-in members; a person with no chat is counted as no_chat, never sent to", async () => {
      const w = await world();
      const owner = await makeOwner("alice"); const app = appWith();
      const stray = await user("Stray"); await member(w.pastTrip, stray, "member"); await setConsent(pool, stray, "telegram_dm", "in", "news_command");
      const p = await preview(app, owner, await create(app, owner, { ...body, audience: { kind: "trip", state: null, tripId: w.pastTrip } }));
      assert.equal(p.telegramDm.recipients, 2, "owner and the member who said yes");
      assert.equal(p.telegramDm.excluded.noChat, 1);
      assert.equal(p.telegramDm.excluded.optedOut, 1);
    });

    test("one person with several accounts on one Telegram is messaged once; two accounts on one address are mailed once", async () => {
      const w = await world();
      const owner = await makeOwner("alice"); const app = appWith();
      // A second account of the past trip's owner, linked to the SAME Telegram id (migration 0052: ten user ids for one person was observed).
      const twin = await user("Twin"); await member(w.pastTrip, twin, "owner");
      const link = (await pool.query("SELECT telegram_subject_digest FROM control_plane.telegram_organizer_links WHERE user_id = $1", [w.pastOwner])).rows[0].telegram_subject_digest;
      await pool.query("INSERT INTO control_plane.telegram_organizer_links(id,user_id,telegram_subject_digest,verified_via) VALUES ($1,$2,$3,'enrollment_redemption')", [`tol_${hex(10)}`, twin, link]);
      const id = await create(app, owner, { ...body, channels: ["telegram_dm", "email"] });
      addresses.set(w.pastOwner, "Same@Example.test"); addresses.set(twin, "same@example.test ");
      const p = await preview(app, owner, id);
      assert.equal(p.telegramDm.recipients, 3, "three organizers' chats, not four accounts");
      assert.equal(p.email.recipients, 1, "one address");
      await send(app, owner, id); await worker();
      assert.equal(telegramSent.length, 3);
      assert.equal(new Set(telegramSent.map((m) => m.chatId)).size, 3, "no chat was written to twice");
      assert.equal(mailSent.length, 1);
    });

    test("a trip still being planned has no site and no readable time: its organizer is counted as no_site, and a built trip is preferred when there is one", async () => {
      const w = await world();
      const owner = await makeOwner("alice"); const app = appWith();
      const planning = await trip("planning", "intake_in_progress", null, null);
      const onlyDraft = await user("Draft Only"); await member(planning, onlyDraft, "owner"); await dmChat(onlyDraft, planning);
      const both = await user("Both"); await member(planning, both, "owner"); await member(w.soonTrip, both, "organizer"); await dmChat(both, planning);
      await pool.query("UPDATE control_plane.trips SET updated_at = now() + interval '1 hour' WHERE id = $1", [planning]);
      const id = await create(app, owner, body);
      const p = await preview(app, owner, id);
      assert.equal(p.audience.excludedNoSite, 1, "the organizer whose only trip is a draft");
      assert.equal(p.telegramDm.recipients, 4, "the three of the world and the one with a built trip too");
      zones[planning] = null; // the draft has no site: asking for its zone would never answer
      await send(app, owner, id); await worker();
      assert.equal(telegramSent.length, 4, "everyone counted was sent to: nobody waited on a trip that cannot answer");
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.announcement_deliveries WHERE trip_id = $1", [planning])).rows[0].n, 0);
    });

    test("a member who said /news on from their own chat is reached there even though no chat of theirs is bound to a trip; saying stop clears it", async () => {
      const w = await world();
      const owner = await makeOwner("alice"); const app = appWith();
      const solo = await user("Solo"); await member(w.pastTrip, solo, "member");
      await pool.query("INSERT INTO control_plane.telegram_member_links(id,user_id,trip_id,telegram_subject_digest,verified_via) VALUES ($1,$2,$3,$4,'mini_app_invite_redemption')", [`tml_${hex(10)}`, solo, w.pastTrip, digestTelegramId("70123456")]);
      const id = await create(app, owner, { ...body, audience: { kind: "trip", state: null, tripId: w.pastTrip } });
      assert.equal((await preview(app, owner, id)).telegramDm.recipients, 2, "owner + the member who said yes in the world; the new member has said nothing");
      await setConsent(pool, solo, "telegram_dm", "in", "news_command", "70123456");
      const p = await preview(app, owner, id);
      assert.equal(p.telegramDm.recipients, 3);
      await send(app, owner, id); await worker();
      assert.ok(telegramSent.some((m) => m.chatId === "70123456"));
      await setConsent(pool, solo, "telegram_dm", "out", "stop_reply");
      assert.equal((await pool.query("SELECT telegram_chat_id FROM control_plane.product_news_consent WHERE user_id = $1", [solo])).rows[0].telegram_chat_id, null, "the chat is not kept past a no");
    });

    test("email: with no address for anyone the preview says so (0 recipients, all no_address); with addresses it counts the consenting; no mailer or signing key is a refused send", async () => {
      const w = await world();
      const owner = await makeOwner("alice"); const app = appWith();
      const id = await create(app, owner, { ...body, channels: ["email"] });
      let p = await preview(app, owner, id);
      assert.equal(p.email.recipients, 0);
      assert.equal(p.email.excluded.noAddress, 3);
      addresses.set(w.pastOwner, "a@example.test"); addresses.set(w.soonOwner, "b@example.test");
      p = await preview(app, owner, id);
      assert.equal(p.email.recipients, 2);
      assert.equal((await send(app, owner, id)).statusCode, 202);
      await worker();
      assert.equal(mailSent.length, 2);
      assert.ok(mailSent.every((m) => m.text.includes("/v1/news/unsubscribe?t=") && m.headers?.["List-Unsubscribe-Post"] === "List-Unsubscribe=One-Click"), "every mail carries its unsubscribe link and the one-click header");

      const bare = appWith({ ...announcementDeps(), mailer: undefined });
      const id2 = await create(bare, owner, { ...body, channels: ["email"] });
      assert.equal((await preview(bare, owner, id2)).email.available, false);
      const refused = await send(bare, owner, id2);
      assert.equal(refused.statusCode, 409);
      assert.deepEqual(refused.json(), { error: "CHANNEL_UNAVAILABLE", channel: "email" });
      const noSecret = appWith({ ...announcementDeps(), unsubscribe: undefined });
      assert.equal((await send(noSecret, owner, await create(noSecret, owner, { ...body, channels: ["email"] }))).statusCode, 409, "no unsubscribe key, no bulk mail");
    });
  });

  describe("delivery: the trip's daytime, the rate, and what changed since the click", () => {
    test("nothing is sent outside the trip's local 09:00-20:00; the same row goes out when its daytime comes; the zone is the trip's, not the server's", async () => {
      const w = await world();
      zones[w.soonTrip] = "Asia/Tokyo"; zones[w.pastTrip] = "UTC"; zones[w.runningTrip] = "UTC";
      const owner = await makeOwner("alice"); const app = appWith();
      const id = await create(app, owner, body);
      await send(app, owner, id);
      await worker(); // 12:00 UTC: Tokyo is 21:00
      assert.equal(telegramSent.length, 2, "the two UTC trips' organizers; Tokyo's waits");
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.announcement_deliveries WHERE result = 'queued'")).rows[0].n, 1);
      clock = Date.UTC(2026, 11, 11, 1, 0, 0); // 10:00 in Tokyo, 01:00 UTC
      await worker();
      assert.equal(telegramSent.length, 3);
      assert.equal((await pool.query("SELECT state FROM control_plane.announcements WHERE id = $1", [id])).rows[0].state, "sent");
    });

    test("a trip whose zone cannot be read waits and is expired after seven days, never sent blind", async () => {
      const w = await world();
      zones[w.pastTrip] = null; zones[w.runningTrip] = null; zones[w.soonTrip] = null;
      const owner = await makeOwner("alice"); const app = appWith();
      const id = await create(app, owner, body); await send(app, owner, id);
      await worker();
      assert.equal(telegramSent.length, 0);
      // created_at is the database's real now(), while the worker's clock is faked: advance from the real time, not from NOON,
      // or this passes only while the real date is within seven days of NOON's.
      clock = Date.now() + 8 * 86_400_000;
      await worker();
      assert.equal(telegramSent.length, 0);
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.announcement_deliveries WHERE result = 'expired'")).rows[0].n, 3);
    });

    test("the rate is a fixed number per tick and the rest waits for the next one", async () => {
      const w = await world();
      const extra = [];
      for (let i = 0; i < 12; i++) { const u = await user(`Org ${i}`); await member(w.pastTrip, u, "organizer"); await dmChat(u, w.pastTrip); extra.push(u); }
      const owner = await makeOwner("alice"); const app = appWith();
      const id = await create(app, owner, body); await send(app, owner, id);
      const first = await worker();
      assert.equal(first.sent, 10, "telegram direct messages: ten per tick");
      assert.equal(first.held, 5);
      assert.equal((await worker()).sent, 5);
      assert.equal(telegramSent.length, 15);
    });

    test("someone who opted out, or became a member of a running trip, between the click and the send is closed, at any hour, and not written to", async () => {
      const w = await world();
      const owner = await makeOwner("alice"); const app = appWith();
      const id = await create(app, owner, { ...body, audience: { kind: "members", state: null, tripId: null } });
      assert.equal((await send(app, owner, id)).statusCode, 202);
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.announcement_deliveries WHERE announcement_id = $1", [id])).rows[0].n, 1);
      await setConsent(pool, w.pastYes, "telegram_dm", "out", "stop_reply");
      zones[w.pastTrip] = "Asia/Tokyo"; // night: still closed
      await worker();
      assert.equal(telegramSent.length, 0);
      assert.equal((await pool.query("SELECT result FROM control_plane.announcement_deliveries WHERE announcement_id = $1", [id])).rows[0].result, "opted_out");

      const id2 = await create(app, owner, { ...body, audience: { kind: "members", state: null, tripId: null } });
      await setConsent(pool, w.pastYes, "telegram_dm", "in", "news_command");
      zones[w.pastTrip] = "UTC";
      await send(app, owner, id2);
      await member(w.runningTrip, w.pastYes, "member"); // their other trip is running now
      await worker();
      assert.equal(telegramSent.length, 0);
      assert.equal((await pool.query("SELECT result FROM control_plane.announcement_deliveries WHERE announcement_id = $1", [id2])).rows[0].result, "trip_running");
    });

    test("a message goes in the trip's language, with the other language as a fallback, and ends with the STOP line", async () => {
      const w = await world();
      await pool.query(`UPDATE control_plane.trips SET companion_intro = '{"language":"he"}'::jsonb WHERE id = $1`, [w.pastTrip]);
      const owner = await makeOwner("alice"); const app = appWith();
      const id = await create(app, owner, { ...body, audience: { kind: "trip", state: null, tripId: w.pastTrip } });
      await send(app, owner, id); await worker();
      const dm = telegramSent[0]!;
      assert.match(dm.text, /אפשר לערוך כיתובים/);
      assert.match(dm.text, /STOP/);
      const id2 = await create(app, owner, { ...body, textHe: "", audience: { kind: "trip", state: null, tripId: w.pastTrip } });
      telegramSent.length = 0; await send(app, owner, id2); await worker();
      assert.match(telegramSent[0]!.text, /Photo captions can now be edited/, "no Hebrew text: the English one is sent");
    });
  });

  describe("AC-13: group posts", () => {
    test("a group is posted to only when ticked, only on Telegram, only for a trip that is not running; never to WhatsApp", async () => {
      const w = await world();
      const pastGroup = await group(w.pastTrip); const runGroup = await group(w.runningTrip); const soonGroup = await group(w.soonTrip);
      await whatsappGroup(w.pastTrip);
      const owner = await makeOwner("alice"); const app = appWith();
      // Not ticked: no group, whatever else.
      const plain = await create(app, owner, body); await send(app, owner, plain); await worker();
      assert.equal(telegramSent.filter((m) => [pastGroup, runGroup, soonGroup].includes(m.chatId)).length, 0);
      telegramSent.length = 0;
      const ticked = await create(app, owner, { ...body, channels: [], groupPost: true });
      const p = await preview(app, owner, ticked);
      assert.deepEqual(p.group, { groups: 2, excluded: { tripRunning: 1, optedOut: 0, noGroup: 0 } });
      await send(app, owner, ticked); await worker();
      assert.deepEqual(telegramSent.map((m) => m.chatId).sort(), [pastGroup, soonGroup].sort());
      assert.ok(!telegramSent.some((m) => m.chatId === runGroup), "the running trip's group gets nothing");
      assert.ok(telegramSent.every((m) => !/^wa_/.test(m.chatId)), "no WhatsApp chat is ever addressed");
      assert.ok(telegramSent.every((m) => !m.text.includes("Reply STOP")), "a group post carries no STOP line: STOP is a direct-message word");
    });

    test("a trip whose owner turned Telegram product news off gets no group post", async () => {
      const w = await world();
      await group(w.pastTrip);
      await setConsent(pool, w.pastOwner, "telegram_dm", "out", "stop_reply");
      const owner = await makeOwner("alice"); const app = appWith();
      const p = await preview(app, owner, await create(app, owner, { ...body, channels: [], groupPost: true, audience: { kind: "trip", state: null, tripId: w.pastTrip } }));
      assert.deepEqual(p.group, { groups: 0, excluded: { tripRunning: 0, optedOut: 1, noGroup: 0 } });
    });
  });

  describe("AC-14: nothing identifying is stored or logged", () => {
    test("delivery rows, announcement rows and audit rows hold no chat id, no address and no message text; the worker's log lines hold none either", async () => {
      const w = await world();
      const chat = (await pool.query("SELECT chat_id FROM control_plane.telegram_chat_bindings WHERE trip_id = $1 AND chat_id ~ '^[0-9]+$' LIMIT 1", [w.pastTrip])).rows[0].chat_id as string;
      addresses.set(w.pastOwner, "secret.person@example.test");
      const owner = await makeOwner("alice"); const app = appWith();
      const id = await create(app, owner, { ...body, textEn: "A unique sentence about captions 8741.", channels: ["email", "telegram_dm"] });
      await app.inject({ method: "POST", url: `/v1/owner/announcements/${id}/test`, headers: bearer(owner.act), payload: {} });
      await send(app, owner, id);
      const lines: string[] = [];
      await worker({ log: (l) => lines.push(l), telegram: { sendMessage: async () => { throw Object.assign(new Error(`boom ${chat} secret.person@example.test`), { name: "TelegramError" }); } } });
      const dump = JSON.stringify([
        (await pool.query("SELECT * FROM control_plane.announcement_deliveries")).rows,
        (await pool.query("SELECT * FROM control_plane.audit_events WHERE actor_ref = $1", [`owner:${owner.id}`])).rows,
        lines,
      ]);
      assert.ok(!dump.includes(chat), "no chat id");
      assert.ok(!dump.includes("secret.person@example.test"), "no address");
      // The words, not the number: four digits can appear by chance in a random id or a timestamp.
      assert.ok(!dump.includes("unique sentence about captions"), "no message text");
      assert.ok(lines.some((l) => l.includes("announcement.delivery_failed")), "the failure is logged, as a class only");
      const audit = await pool.query("SELECT action, evidence FROM control_plane.audit_events WHERE actor_ref = $1 ORDER BY occurred_at", [`owner:${owner.id}`]);
      assert.deepEqual(audit.rows.map((r) => r.action), ["owner.announcement.created", "owner.announcement.test_sent", "owner.announcement.sent"]);
    });
  });

  describe("AC-15: a test send reaches only the owner", () => {
    test("it goes to the profile's own destinations; a destination in the request is ignored; with none configured it is refused, loudly", async () => {
      await world();
      const owner = await makeOwner("alice"); const app = appWith();
      const id = await create(app, owner, { ...body, channels: ["email", "telegram_dm"] });
      const r = await app.inject({ method: "POST", url: `/v1/owner/announcements/${id}/test`, headers: bearer(owner.act),
        payload: { channels: ["email", "telegram_dm"], chatId: "123", chat_id: "123", to: "victim@example.test", email: "victim@example.test", telegramChatId: "123", language: "he" } });
      assert.equal(r.statusCode, 200, r.body);
      assert.deepEqual(r.json(), { results: { email: "sent", telegram_dm: "sent" } });
      assert.deepEqual(telegramSent.map((m) => m.chatId), [TEST_CHAT]);
      assert.deepEqual(mailSent.map((m) => m.to), [TEST_EMAIL]);
      assert.match(telegramSent[0]!.text, /^\[Test\]/);
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.announcement_deliveries")).rows[0].n, 0, "a test is not a delivery");
      assert.equal((await pool.query("SELECT state FROM control_plane.announcements WHERE id = $1", [id])).rows[0].state, "draft", "and does not send the draft");

      const none = appWith({ ...announcementDeps(), testDestination: undefined });
      const refused = await none.inject({ method: "POST", url: `/v1/owner/announcements/${id}/test`, headers: bearer(owner.act), payload: {} });
      assert.equal(refused.statusCode, 409);
      assert.equal((refused.json() as any).error, "TEST_DESTINATION_NOT_CONFIGURED");
      assert.equal(telegramSent.length, 1, "nothing more went out");
    });
  });

  describe("AC-12: the opt-out needs no login", () => {
    test("the link's page does not opt anyone out by being opened; its button does, with no credential; a bad link is a plain 404; the person is then excluded", async () => {
      const w = await world();
      addresses.set(w.pastOwner, "a@example.test");
      const owner = await makeOwner("alice"); const app = appWith();
      const token = unsubscribeToken(SECRET, w.pastOwner);
      const url = `/v1/news/unsubscribe?t=${encodeURIComponent(token)}`;
      const opened = await app.inject({ method: "GET", url, headers: { host: "organizer.example.test" } });
      assert.equal(opened.statusCode, 200);
      assert.match(opened.body, /<form method="post"/);
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.product_news_consent")).rows[0].n, 2 /* the two members who said yes */, "opening the page changed nothing");
      for (const bad of ["x", `${token}0`, unsubscribeToken("other", w.pastOwner), ""]) {
        const r = await app.inject({ method: "POST", url: `/v1/news/unsubscribe?t=${encodeURIComponent(bad)}`, headers: { host: "organizer.example.test" } });
        assert.equal(r.statusCode, 404);
        assert.deepEqual(r.json(), { error: "NOT_FOUND" });
      }
      const click = await app.inject({ method: "POST", url, headers: { host: "organizer.example.test", "content-type": "application/x-www-form-urlencoded" }, payload: "List-Unsubscribe=One-Click" });
      assert.equal(click.statusCode, 200, click.body);
      assert.equal((await pool.query("SELECT status, source FROM control_plane.product_news_consent WHERE user_id = $1 AND channel = 'email'", [w.pastOwner])).rows[0].status, "out");
      const id = await create(app, owner, { ...body, channels: ["email"] });
      addresses.set(w.soonOwner, "b@example.test");
      const p = await preview(app, owner, id);
      assert.equal(p.email.recipients, 1, "the unsubscribed organizer is not counted");
      assert.equal(p.email.excluded.optedOut, 1);
      assert.equal((await pool.query("SELECT status FROM control_plane.product_news_consent WHERE user_id = $1 AND channel = 'telegram_dm'", [w.pastOwner])).rowCount, 0, "email unsubscribe leaves the other channel alone");
    });
  });

  describe("boundary review of #804: who is reached, and through which trip", () => {
    const orgBody = { ...body, audience: { kind: "organizers", state: null, tripId: null } };
    const tripBody = (tripId: string) => ({ ...body, audience: { kind: "trip", state: null, tripId } });
    const membersBody = { ...body, audience: { kind: "members", state: null, tripId: null } };

    test("F1: every sign-up owns a draft trip, and that does not make a plain member of a running trip an organizer", async () => {
      const w = await world();
      const owner = await makeOwner("alice"); const app = appWith();
      const draft = await trip("signup", "draft", null, null);
      const plain = await user("Plain"); await member(draft, plain, "owner"); // the draft every signed-up account owns
      await member(w.runningTrip, plain, "member"); await dmChat(plain, w.runningTrip, "member");
      let p = await preview(app, owner, await create(app, owner, orgBody));
      assert.equal(p.telegramDm.recipients, 3, "the three real organizers; the draft's owner is not one");
      p = await preview(app, owner, await create(app, owner, tripBody(w.runningTrip)));
      assert.equal(p.telegramDm.recipients, 1, "the running trip's organizer only: a member of a running trip is never reached through it");
      assert.equal(p.audience.excludedTripRunning, 2, "the plain member without opt-in, and the member who did opt in");
      await setConsent(pool, plain, "telegram_dm", "in", "news_command");
      p = await preview(app, owner, await create(app, owner, tripBody(w.runningTrip)));
      assert.equal(p.telegramDm.recipients, 1, "even an opt-in does not reach a member of a running trip");
      const id = await create(app, owner, orgBody); await send(app, owner, id); await worker();
      assert.ok(!(await pool.query("SELECT 1 FROM control_plane.announcement_deliveries WHERE announcement_id = $1 AND user_id = $2", [id, plain])).rowCount, "no row was queued for the plain member");
    });

    test("F1: an organizer reached as a MEMBER of someone else's trip needs their own opt-in; the organizer default applies only on the organizer path", async () => {
      const w = await world();
      const owner = await makeOwner("alice"); const app = appWith();
      await member(w.soonTrip, w.pastOwner, "member"); // the past trip's organizer is a plain member of the upcoming trip
      let p = await preview(app, owner, await create(app, owner, tripBody(w.soonTrip)));
      assert.equal(p.telegramDm.recipients, 1, "the upcoming trip's own organizer; the guest organizer has not said yes");
      assert.equal(p.telegramDm.excluded.optedOut, 1);
      p = await preview(app, owner, await create(app, owner, tripBody(w.pastTrip)));
      assert.equal(p.telegramDm.recipients, 2, "through their OWN trip the default applies: the owner, and the member who said yes");
      p = await preview(app, owner, await create(app, owner, { ...membersBody, audience: { kind: "members", state: "upcoming", tripId: null } }));
      assert.equal(p.telegramDm.recipients, 0, "as a member of the upcoming trip: no opt-in, no news");
      await setConsent(pool, w.pastOwner, "telegram_dm", "in", "news_command");
      p = await preview(app, owner, await create(app, owner, { ...membersBody, audience: { kind: "members", state: "upcoming", tripId: null } }));
      assert.equal(p.telegramDm.recipients, 1, "after their own yes they are reached as a member");
    });

    test("F2: an opt-out under one account covers every account of the same Telegram, in the preview and at send time (for either account)", async () => {
      const w = await world();
      const owner = await makeOwner("alice"); const app = appWith();
      const twin = await user("Twin"); await member(w.pastTrip, twin, "owner");
      const digest = (await pool.query("SELECT telegram_subject_digest FROM control_plane.telegram_organizer_links WHERE user_id = $1", [w.pastOwner])).rows[0].telegram_subject_digest;
      await pool.query("INSERT INTO control_plane.telegram_organizer_links(id,user_id,telegram_subject_digest,verified_via) VALUES ($1,$2,$3,'enrollment_redemption')", [`tol_${hex(10)}`, twin, digest]);
      assert.equal((await preview(app, owner, await create(app, owner, orgBody))).telegramDm.recipients, 3, "one message to the shared Telegram");
      // The owner switches the TWIN off (it is a different user id from the one the chat is found through).
      const off = await app.inject({ method: "PUT", url: `/v1/owner/announcements/consent/${twin}`, headers: bearer(owner.act), payload: { channel: "telegram_dm", status: "out" } });
      assert.equal(off.statusCode, 200);
      const p = await preview(app, owner, await create(app, owner, orgBody));
      assert.equal(p.telegramDm.recipients, 2, "neither account's Telegram is written to");
      assert.equal(p.telegramDm.excluded.optedOut, 2);
      // And the other way round, after the send was queued.
      await pool.query("DELETE FROM control_plane.product_news_consent WHERE user_id = $1", [twin]);
      const id = await create(app, owner, orgBody); await send(app, owner, id);
      await setConsent(pool, w.pastOwner, "telegram_dm", "out", "stop_reply");
      await worker();
      const sentTo = telegramSent.map((m) => m.chatId);
      const pastChat = (await pool.query("SELECT chat_id FROM control_plane.telegram_chat_bindings WHERE trip_id = $1 AND chat_id ~ '^[0-9]+$' ORDER BY created_at LIMIT 1", [w.pastTrip])).rows[0].chat_id;
      assert.ok(!sentTo.includes(pastChat), "the shared chat got nothing, whichever account was queued");
      assert.equal(sentTo.length, 2);
    });

    test("F2: an email opt-out (the unsubscribe link) covers every account that holds the same address", async () => {
      const w = await world();
      const owner = await makeOwner("alice"); const app = appWith();
      const two = [await user("Mail A"), await user("Mail B")];
      for (const u of two) { await member(w.pastTrip, u, "organizer"); addresses.set(u, "shared@example.test"); }
      for (const u of two) await pool.query("INSERT INTO control_plane.organizer_addresses(user_id,email_digest,ciphertext,key_id) VALUES ($1,$2,$3,'k_0123456789abcdef')", [u, `sha256:${"a".repeat(64)}`, "x".repeat(60)]);
      const id = await create(app, owner, { ...orgBody, channels: ["email"] });
      assert.equal((await preview(app, owner, id)).email.recipients, 1, "one mail to the shared address");
      const click = await app.inject({ method: "POST", url: `/v1/news/unsubscribe?t=${encodeURIComponent(unsubscribeToken(SECRET, two[1]!))}`, headers: { host: "organizer.example.test" } });
      assert.equal(click.statusCode, 200);
      assert.equal((await preview(app, owner, id)).email.recipients, 0, "the address is opted out under any account");
      assert.equal((await send(app, owner, id)).statusCode, 202);
      await worker();
      assert.equal(mailSent.length, 0);
    });

    test("F3: at send time a suspended or deleted account, a revoked membership and a role that is no longer an organizer's end the row as skipped, and nothing is sent", async () => {
      const w = await world();
      const owner = await makeOwner("alice"); const app = appWith();
      const id = await create(app, owner, orgBody); await send(app, owner, id);
      await pool.query("UPDATE control_plane.users SET status = 'suspended' WHERE id = $1", [w.runOwner]);
      await pool.query("UPDATE control_plane.trip_memberships SET status = 'revoked' WHERE user_id = $1", [w.pastOwner]);
      await pool.query("UPDATE control_plane.trip_memberships SET role = 'member', dashboard_access = false WHERE user_id = $1", [w.soonOwner]);
      await worker();
      assert.equal(telegramSent.length, 0);
      assert.deepEqual((await pool.query("SELECT result, count(*)::int AS n FROM control_plane.announcement_deliveries WHERE announcement_id = $1 GROUP BY result", [id])).rows, [{ result: "skipped", n: 3 }]);
      const id2 = await create(app, owner, orgBody);
      await pool.query("UPDATE control_plane.users SET status = 'active' WHERE id = $1", [w.runOwner]);
      await send(app, owner, id2);
      await pool.query("UPDATE control_plane.users SET status = 'deleted' WHERE id = $1", [w.runOwner]);
      await worker();
      assert.equal((await pool.query("SELECT result FROM control_plane.announcement_deliveries WHERE announcement_id = $1 AND user_id = $2", [id2, w.runOwner])).rows[0].result, "skipped", "a deleted account");
    });

    test("F4: known dates decide whether a trip is running, whatever its lifecycle; no group post goes to such a trip", async () => {
      const at = (iso: string) => new Date(iso);
      const now = at("2026-12-10T12:00:00Z");
      assert.equal(phaseOf({ lifecycle: "intake_confirmed", startDate: "2026-12-08", endDate: "2026-12-14" }, now), "active", "unbuilt but its dates cover today");
      assert.equal(phaseOf({ lifecycle: "completed", startDate: "2026-12-08", endDate: "2026-12-14" }, now), "active", "marked finished early, dates still cover today: do not write to it");
      assert.equal(phaseOf({ lifecycle: "draft", startDate: "2027-03-01", endDate: "2027-03-09" }, now), "upcoming");
      assert.equal(phaseOf({ lifecycle: "active", startDate: "2026-06-01", endDate: "2026-06-09" }, now), "past");
      assert.equal(phaseOf({ lifecycle: "intake_confirmed", startDate: null, endDate: null }, now), "upcoming", "unknown dates keep the lifecycle's answer");
      assert.equal(phaseOf({ lifecycle: "sealed", startDate: null, endDate: null }, now), "past");
      const w = await world();
      const owner = await makeOwner("alice"); const app = appWith();
      const planned = await trip("planned", "intake_confirmed", "2026-12-08", "2026-12-14");
      const planner = await user("Planner"); await member(planned, planner, "owner"); await group(planned);
      const p = await preview(app, owner, await create(app, owner, { ...body, channels: [], groupPost: true, audience: { kind: "trip", state: null, tripId: planned } }));
      assert.deepEqual(p.group, { groups: 0, excluded: { tripRunning: 1, optedOut: 0, noGroup: 0 } });
      void w;
    });

    test("the owner dashboard shows no name for an account whose name was never chosen, instead of the address's local part", async () => {
      const w = await world();
      const owner = await makeOwner("alice"); const app = appWith();
      await pool.query("UPDATE control_plane.users SET display_name = 'someone.private+tag', given_name = NULL WHERE id = $1", [w.pastOwner]);
      await pool.query("UPDATE control_plane.users SET display_name = 'someone.private+tag', given_name = 'Dana' WHERE id = $1", [w.soonOwner]);
      const accounts = (await app.inject({ method: "GET", url: "/v1/owner/accounts?limit=500", headers: bearer(owner.read) })).json() as { accounts: Array<{ id: string; displayName: string }> };
      const byId = Object.fromEntries(accounts.accounts.map((a) => [a.id, a.displayName]));
      assert.equal(byId[w.pastOwner], "(no name)");
      assert.equal(byId[w.soonOwner], "Dana");
      const detail = (await app.inject({ method: "GET", url: `/v1/owner/accounts/${w.pastOwner}`, headers: bearer(owner.read) })).json() as { displayName: string };
      assert.equal(detail.displayName, "(no name)");
      const trips = (await app.inject({ method: "GET", url: "/v1/owner/trips?limit=500", headers: bearer(owner.read) })).body;
      assert.ok(!trips.includes("someone.private"));
    });
  });

  describe("AC-8: the routes, credentials and states (401 / 403 / 404 / 409)", () => {
    const READS: Array<[string, (id: string) => string]> = [
      ["GET", () => "/v1/owner/announcements"], ["GET", () => "/v1/owner/announcements/consent"],
      ["GET", (id) => `/v1/owner/announcements/${id}`], ["GET", (id) => `/v1/owner/announcements/${id}/preview`],
    ];
    const WRITES: Array<[string, (id: string) => string]> = [
      ["POST", () => "/v1/owner/announcements"], ["PATCH", (id) => `/v1/owner/announcements/${id}`],
      ["POST", (id) => `/v1/owner/announcements/${id}/test`], ["POST", (id) => `/v1/owner/announcements/${id}/send`],
      ["PUT", () => `/v1/owner/announcements/consent/user_abcdefgh12`],
    ];

    test("no credential is 401 on every route; a read key is accepted by reads and 403 on every write; an act key does both; nothing was written by the refusals", async () => {
      const owner = await makeOwner("alice"); const app = appWith();
      const id = await create(app, owner, body);
      const before = (await pool.query("SELECT count(*)::int AS n FROM control_plane.announcements")).rows[0].n;
      for (const [method, url] of [...READS, ...WRITES]) {
        const r = await app.inject({ method: method as "GET", url: url(id), headers: onHost(json), payload: method === "GET" ? undefined : {} });
        assert.equal(r.statusCode, 401, `${method} ${url(id)} without a credential`);
      }
      for (const [method, url] of READS) assert.equal((await app.inject({ method: method as "GET", url: url(id), headers: bearer(owner.read) })).statusCode, 200, `read key ${url(id)}`);
      for (const [method, url] of WRITES) {
        const r = await app.inject({ method: method as "POST", url: url(id), headers: bearer(owner.read), payload: {} });
        assert.equal(r.statusCode, 403, `read key on ${method} ${url(id)}`);
        assert.deepEqual(r.json(), { error: "INSUFFICIENT_SCOPE" });
      }
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.announcements")).rows[0].n, before);
      assert.equal((await pool.query("SELECT state FROM control_plane.announcements WHERE id = $1", [id])).rows[0].state, "draft", "the read key could not send");
      assert.equal(telegramSent.length, 0);
    });

    test("an unknown or malformed id is 404 (with a credential), for every route that takes one", async () => {
      const owner = await makeOwner("alice"); const app = appWith();
      for (const bad of ["ann_00000000000000000000000000000000", "nope", "ann_zz"]) {
        for (const [method, url] of [...READS.slice(2), ...WRITES.slice(1, 4)]) {
          const r = await app.inject({ method: method as "GET", url: url(bad), headers: bearer(owner.act), payload: method === "GET" ? undefined : {} });
          assert.equal(r.statusCode, 404, `${method} ${url(bad)}`);
          assert.deepEqual(r.json(), { error: "ANNOUNCEMENT_NOT_FOUND" });
        }
      }
      assert.equal((await app.inject({ method: "PUT", url: "/v1/owner/announcements/consent/user_nobodyhere1", headers: bearer(owner.act), payload: { channel: "email", status: "out" } })).statusCode, 404);
    });

    test("a session needs its CSRF token for a write and not for a read; a session reads and writes the same routes a key does; another origin is refused", async () => {
      const owner = await makeOwner("alice"); const app = appWith();
      const session = (extra: Record<string, string> = {}) => onHost({ cookie: owner.cookie, ...json, ...extra });
      assert.equal((await app.inject({ method: "GET", url: "/v1/owner/announcements", headers: session() })).statusCode, 200);
      const noCsrf = await app.inject({ method: "POST", url: "/v1/owner/announcements", headers: session(), payload: body });
      assert.equal(noCsrf.statusCode, 403); assert.equal((noCsrf.json() as any).error, "CSRF_INVALID");
      const wrongOrigin = await app.inject({ method: "POST", url: "/v1/owner/announcements", headers: session({ "x-csrf-token": owner.csrf, origin: "https://evil.example.test" }), payload: body });
      assert.equal(wrongOrigin.statusCode, 403);
      const ok = await app.inject({ method: "POST", url: "/v1/owner/announcements", headers: session({ "x-csrf-token": owner.csrf, origin: ORIGIN }), payload: body });
      assert.equal(ok.statusCode, 201);
      const id = (ok.json() as any).announcement.id;
      assert.equal((await app.inject({ method: "POST", url: `/v1/owner/announcements/${id}/send`, headers: session({ "x-csrf-token": owner.csrf }), payload: {} })).statusCode, 202, "a session sends with its CSRF token");
    });

    test("on the wrong host, or without nginx's vhost header, every announcement route answers like an unknown path", async () => {
      const owner = await makeOwner("alice"); const app = appWith();
      const id = await create(app, owner, body);
      for (const headers of [{ host: "organizer.example.test", authorization: `Bearer ${owner.act}` }, { host: HOST, authorization: `Bearer ${owner.act}` }]) {
        for (const [method, url] of [...READS, ...WRITES]) {
          const r = await app.inject({ method: method as "GET", url: url(id), headers, payload: method === "GET" ? undefined : {} });
          const unknown = await app.inject({ method: method as "GET", url: "/v1/not-a-route", headers, payload: method === "GET" ? undefined : {} });
          assert.equal(r.statusCode, 404, `${method} ${url(id)}`);
          assert.equal(r.body.replace(/Route \S+ not found/, "R"), unknown.body.replace(/Route \S+ not found/, "R"));
        }
      }
    });

    test("an edit or a second send of a sent announcement is 409, and nothing is queued twice; a draft is edited in place", async () => {
      await world();
      const owner = await makeOwner("alice"); const app = appWith();
      const id = await create(app, owner, body);
      const edited = await app.inject({ method: "PATCH", url: `/v1/owner/announcements/${id}`, headers: bearer(owner.act), payload: { textEn: "Edited text.", channels: ["telegram_dm"] } });
      assert.equal(edited.statusCode, 200);
      assert.equal((edited.json() as any).announcement.textEn, "Edited text.");
      assert.equal((edited.json() as any).announcement.textHe, body.textHe, "a field not named is kept");
      const [a, b] = await Promise.all([send(app, owner, id), send(app, owner, id)]);
      assert.deepEqual([a.statusCode, b.statusCode].sort(), [202, 409], "of two parallel sends exactly one wins");
      const queued = (await pool.query("SELECT count(*)::int AS n FROM control_plane.announcement_deliveries WHERE announcement_id = $1", [id])).rows[0].n;
      assert.equal(queued, 3);
      for (const r of [await send(app, owner, id), await app.inject({ method: "PATCH", url: `/v1/owner/announcements/${id}`, headers: bearer(owner.act), payload: { textEn: "Too late." } })]) {
        assert.equal(r.statusCode, 409); assert.deepEqual(r.json(), { error: "NOT_A_DRAFT" });
      }
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.announcement_deliveries WHERE announcement_id = $1", [id])).rows[0].n, queued);
      assert.equal((await pool.query("SELECT text_en FROM control_plane.announcements WHERE id = $1", [id])).rows[0].text_en, "Edited text.");
    });

    test("a draft with no text, or with nowhere to go, is 400; a bad body is 400 with a closed word", async () => {
      const owner = await makeOwner("alice"); const app = appWith();
      const empty = await create(app, owner, { channels: ["telegram_dm"] });
      assert.deepEqual((await send(app, owner, empty)).json(), { error: "TEXT_REQUIRED" });
      const nowhere = await create(app, owner, { textEn: "hi" });
      assert.deepEqual((await send(app, owner, nowhere)).json(), { error: "CHANNEL_REQUIRED" });
      for (const [payload, error] of [[{ channels: ["whatsapp"] }, "INVALID_CHANNELS"], [{ audience: { kind: "trip", state: null, tripId: "trip_doesnotexist1" } }, "TRIP_NOT_FOUND"], [{ unknown: 1 }, "UNKNOWN_FIELD"]] as const) {
        const r = await app.inject({ method: "POST", url: "/v1/owner/announcements", headers: bearer(owner.act), payload });
        assert.equal(r.statusCode, 400); assert.deepEqual(r.json(), { error });
      }
    });

    test("the list and the show route carry delivery counts by channel and result, and consent counts say how many, never who", async () => {
      const w = await world();
      const owner = await makeOwner("alice"); const app = appWith();
      const id = await create(app, owner, body); await send(app, owner, id); await worker();
      const list = (await app.inject({ method: "GET", url: "/v1/owner/announcements", headers: bearer(owner.read) })).json() as any;
      assert.equal(list.announcements[0].deliveries.telegram_dm.sent, 3);
      const one = (await app.inject({ method: "GET", url: `/v1/owner/announcements/${id}`, headers: bearer(owner.read) })).json() as any;
      assert.equal(one.announcement.state, "sent"); assert.equal(one.deliveries.telegram_dm.sent, 3);
      const consent = (await app.inject({ method: "GET", url: "/v1/owner/announcements/consent", headers: bearer(owner.read) })).json() as any;
      assert.deepEqual(consent, { consent: { email: { in: 0, out: 0 }, telegram_dm: { in: 2, out: 0 } } });
      assert.ok(!JSON.stringify(consent).includes(w.pastYes));
    });

    test("an owner can switch ONE person's product news off but never on", async () => {
      const w = await world();
      const owner = await makeOwner("alice"); const app = appWith();
      const url = `/v1/owner/announcements/consent/${w.pastOwner}`;
      const on = await app.inject({ method: "PUT", url, headers: bearer(owner.act), payload: { channel: "telegram_dm", status: "in" } });
      assert.equal(on.statusCode, 400); assert.deepEqual(on.json(), { error: "ONLY_OPT_OUT_ALLOWED" });
      assert.equal((await pool.query("SELECT 1 FROM control_plane.product_news_consent WHERE user_id = $1", [w.pastOwner])).rowCount, 0);
      const off = await app.inject({ method: "PUT", url, headers: bearer(owner.act), payload: { channel: "telegram_dm", status: "out" } });
      assert.equal(off.statusCode, 200);
      const row = (await pool.query("SELECT status, source FROM control_plane.product_news_consent WHERE user_id = $1", [w.pastOwner])).rows[0];
      assert.deepEqual({ status: row.status, source: row.source }, { status: "out", source: "owner" });
      assert.equal((await app.inject({ method: "PUT", url, headers: bearer(owner.act), payload: { channel: "whatsapp", status: "out" } })).statusCode, 400);
    });
  });
});
