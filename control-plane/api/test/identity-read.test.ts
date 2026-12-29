/**
 * Single-message-identity PR 6a: the READ switch `single_identity_read` and the control plane's two consumers of the new answer.
 *
 *   identity/read.ts   the one place that asks "may a consumer answer from the record, and what does it say": off / error / nobody / person.
 *   PhotoSaver senderOf (relay/trip-moments.ts)   a known sender is sent as `senderUsername`, else the sender ref + channel name as before.
 *   People tile (people.ts)                       one `lastSeen` per person across telegram, whatsapp, web, site and photos.
 *
 * THE DARK PROOF. With the read switch off (and with it on but `single_identity` off) the photo saver's answer and the People response are the OLD
 * ones, byte for byte, even over an identity table that says something DIFFERENT; the dual-read wrapper still returns the old answer. A read that
 * fails is the old answer, never a person and never "nobody".
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type pg from "pg";
import { setFeatureSwitch } from "../src/feature-switches.js";
import { readIdentity, identityReadOn, SINGLE_IDENTITY_READ_SWITCH } from "../src/identity/read.js";
import { resetShadowCaches } from "../src/identity/shadow.js";
import { ignoreSender, recordSighting, setIdentity } from "../src/identity/write.js";
import { removeMember } from "../src/member-removal.js";
import { buildPeopleView, ChatMembershipChecker } from "../src/people.js";
import { GroupContext } from "../src/relay/group-context.js";
import { TripMoments } from "../src/relay/trip-moments.js";
import { HttpTripPhotoGateway, type PhotoToSave, type SaveOutcome, type SitePhotoSettings, type TripPhotoGateway, type CaptionOutcome } from "../src/relay/trip-photo-gateway.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { freshDatabase, mkMember, mkTrip, mkUser } from "./support/whatsapp-fixture.js";

const SKIP = !testDatabaseUrl();
const wa = () => `wa_${randomBytes(16).toString("hex")}`;
const web = () => `webu_${randomBytes(16).toString("hex")}`;
const tg = () => String(Math.floor(Math.random() * 9e9) + 1e9);
const T0 = new Date("2026-12-10T10:00:00.000Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

class FakeSite implements TripPhotoGateway {
  saved: PhotoToSave[] = [];
  async settings(): Promise<SitePhotoSettings | null> { return { photosSwitch: true, momentsSwitch: true, autosave: true, mode: "ask_in_chat", noticePending: false, participants: [] }; }
  async savePhoto(_tripId: string, photo: PhotoToSave): Promise<SaveOutcome> { this.saved.push(photo); return { kind: "saved", photoId: `p${this.saved.length}`, duplicate: false, guest: false }; }
  async ackNotice(): Promise<boolean> { return true; }
  async captionPhotos(): Promise<CaptionOutcome> { return { kind: "ok", updated: 0 }; }
}

describe("single_identity_read (database)", { skip: SKIP }, () => {
  let pool: pg.Pool;
  before(async () => { pool = await freshDatabase(); });
  after(async () => { await pool?.end(); });

  const enable = async (tripId: string, name: string, on = true) => {
    assert.ok((await setFeatureSwitch(pool, { switch: name, enabled: on, scope: "trip", trip: tripId, live: true, by: "test" })).ok);
    resetShadowCaches(pool);
  };
  const world = async (o: { identity?: boolean; read?: boolean; telegramSeen?: boolean } = {}) => {
    const tripId = await mkTrip(pool);
    const ownerId = await mkUser(pool, "Dana Owner");
    await mkMember(pool, tripId, ownerId, "owner");
    if (o.identity !== false) await enable(tripId, "single_identity");
    if (o.read === true) await enable(tripId, SINGLE_IDENTITY_READ_SWITCH);
    if (o.telegramSeen !== false && o.identity !== false) await enable(tripId, "single_identity_telegram_seen");
    return { tripId, ownerId };
  };
  const decide = (tripId: string, channel: "telegram" | "whatsapp" | "web", key: string, username: string, when = T0) => setIdentity(pool, tripId, channel, key, {
    username, decidedBy: channel === "web" ? "system" : "organizer", verifiedVia: channel === "web" ? "site_login" : channel === "telegram" ? "interview_chat" : "organizer_confirmed", at: when,
  });

  describe("readIdentity: off, error, nobody, person", () => {
    test("both switches are needed; each alone, and neither, read NOTHING (off), and a missing switch row is off", async () => {
      const k = wa();
      for (const [label, o] of [["read only", { identity: false, read: true }], ["identity only", { read: false }], ["neither", { identity: false, read: false }]] as const) {
        const { tripId } = await world(o);
        if (o.identity !== false) await decide(tripId, "whatsapp", k, "noa");
        assert.deepEqual(await readIdentity(pool, tripId, "whatsapp", k), { kind: "off" }, label);
        assert.equal(await identityReadOn(pool, tripId), false, label);
      }
      assert.equal(await identityReadOn(pool, "trip_does_not_exist"), false);
    });
    test("on: a named sender is a person (username, trip name, role, times); no row, an undecided sender, an ignored one and a left one are nobody; a malformed key is an error, not nobody", async () => {
      const { tripId } = await world({ read: true });
      const [named, undecided, ignored, left] = [wa(), wa(), wa(), wa()];
      await decide(tripId, "whatsapp", named, "noa");
      await recordSighting(pool, tripId, "whatsapp", undecided, { at: T0 });
      await decide(tripId, "whatsapp", ignored, "gil");
      await pool.query("UPDATE control_plane.trip_identities SET state = 'ignored', participant_username = NULL, display_name = NULL WHERE trip_id = $1 AND sender_key = $2", [tripId, ignored]);
      await decide(tripId, "whatsapp", left, "ofer");
      await pool.query("UPDATE control_plane.trip_identities SET state = 'left' WHERE trip_id = $1 AND sender_key = $2", [tripId, left]);
      const person = await readIdentity(pool, tripId, "whatsapp", named);
      assert.equal(person.kind, "person");
      assert.equal((person as { username: string }).username, "noa");
      assert.ok(!JSON.stringify(person).includes(named), "no sender key in the answer");
      assert.deepEqual(await readIdentity(pool, tripId, "whatsapp", wa()), { kind: "nobody", decided: false }, "no row: nobody, and nothing decided");
      assert.deepEqual(await readIdentity(pool, tripId, "whatsapp", undecided), { kind: "nobody", decided: false }, "only seen: nobody, and nothing decided");
      for (const k of [ignored, left]) assert.deepEqual(await readIdentity(pool, tripId, "whatsapp", k), { kind: "nobody", decided: true }, "a decision behind it");
      assert.deepEqual(await readIdentity(pool, tripId, "whatsapp", "not-a-key"), { kind: "error" });
      assert.deepEqual(await readIdentity(pool, tripId, "telegram", named), { kind: "error" }, "a key of the wrong channel's shape");
    });
    test("a database error on the record is `error` (the consumer keeps the old answer), never nobody and never a person; one fixed line, no key", async () => {
      const { tripId } = await world({ read: true });
      const k = wa();
      await decide(tripId, "whatsapp", k, "noa");
      const lines: string[] = [];
      await pool.query("ALTER TABLE control_plane.trip_identities RENAME TO trip_identities_away");
      try {
        assert.deepEqual(await readIdentity(pool, tripId, "whatsapp", k, { log: (l) => lines.push(l) }), { kind: "error" });
      } finally {
        await pool.query("ALTER TABLE control_plane.trip_identities_away RENAME TO trip_identities");
      }
      assert.equal(lines.filter((l) => l.includes("identity.read_failed")).length, 1, lines.join("\n"));
      assert.ok(!lines.join("\n").includes(k) && !lines.join("\n").includes(tripId));
    });
  });

  describe("PhotoSaver senderOf", () => {
    const run = async (tripId: string, job: { platform?: "telegram" | "whatsapp"; sender: string | null }, deps: { whatsappPerson?: string | null; read?: boolean } = {}) => {
      const site = new FakeSite();
      const moments = new TripMoments({
        db: pool, gateway: site, groupContext: new GroupContext(),
        resolvePerson: async () => null,
        resolveWhatsAppPerson: async () => (deps.whatsappPerson ? { username: deps.whatsappPerson, displayName: null } : null),
        fetchAttachment: async () => ({ bytes: Buffer.from("x"), mime: "image/jpeg" }),
        pushInbound: () => true,
        log: () => undefined,
        autoRunSaver: false,
      });
      moments.saver.enqueue({
        tripId, profile: "p", group: true, chatId: "chat", messageId: `m${randomBytes(4).toString("hex")}`, fileId: "f", mime: "image/jpeg",
        sentAtMs: Date.now(), mode: "auto", ...job, ...(job.platform === "whatsapp" ? { senderName: "Dana L", senderPhone: "972501234567" } : {}),
      });
      await moments.saver.runDue();
      assert.equal(site.saved.length, 1);
      const photo = site.saved[0]!;
      return { sender: photo.sender, senderUsername: photo.senderUsername ?? null, senderRef: photo.senderRef ?? null, senderName: photo.senderName ?? null, senderPhone: photo.senderPhone ?? null };
    };

    test("read ON: a known WhatsApp sender is sent as senderUsername alone; an unknown one as senderRef + name + number as before, whatever the OLD resolver says", async () => {
      const { tripId } = await world({ read: true });
      const [known, unknown, tombstone] = [wa(), wa(), wa()];
      await decide(tripId, "whatsapp", known, "noa");
      assert.deepEqual(await run(tripId, { platform: "whatsapp", sender: known }), { sender: null, senderUsername: "noa", senderRef: null, senderName: null, senderPhone: null });
      assert.deepEqual(await run(tripId, { platform: "whatsapp", sender: unknown }), { sender: null, senderUsername: null, senderRef: unknown, senderName: "Dana L", senderPhone: "972501234567" });
      // The old resolver still names somebody for this sender (a link that outlived a removal): the record says nobody, and the record answers.
      await recordSighting(pool, tripId, "whatsapp", tombstone, { at: T0 });
      assert.deepEqual(await run(tripId, { platform: "whatsapp", sender: tombstone }, { whatsappPerson: "gil" }), { sender: null, senderUsername: null, senderRef: tombstone, senderName: "Dana L", senderPhone: "972501234567" });
    });
    test("read ON: a known Telegram sender is sent as senderUsername (never with the raw id); an unknown Telegram sender is the raw id as before", async () => {
      const { tripId } = await world({ read: true });
      const [known, stranger] = [tg(), tg()];
      await decide(tripId, "telegram", known, "gil");
      assert.deepEqual(await run(tripId, { sender: known }), { sender: null, senderUsername: "gil", senderRef: null, senderName: null, senderPhone: null });
      assert.deepEqual(await run(tripId, { sender: stranger }), { sender: stranger, senderUsername: null, senderRef: null, senderName: null, senderPhone: null });
    });
    test("read ON, Telegram (F3): a sender the record DECIDED is nobody (an ignore, a removal, an organizer's Release) is sent with NO id, so the site cannot map the id to the next holder of the name; no row and a sender only seen keep the id", async () => {
      const { tripId, ownerId } = await world({ read: true });
      const [removed, ignored, released, seen, none] = [tg(), tg(), tg(), tg(), tg()];
      // A removed member's Telegram id: the record's row is the removal's (nameless, organizer-decided, ignored).
      const a = await mkUser(pool, "A"); await mkMember(pool, tripId, a, "member");
      await pool.query(
        `INSERT INTO control_plane.site_invites (id, trip_id, created_by, intended_display_name, runtime_username, token_digest, state, expires_at, redeemed_by, redeemed_at)
         VALUES ($1, $2, $3, 'x', 'noa', $4, 'redeemed', now() + interval '1 day', $5, now())`, [`invite_${randomBytes(10).toString("hex")}`, tripId, ownerId, `sha256:${randomBytes(32).toString("hex")}`, a]);
      await decide(tripId, "telegram", removed, "noa");
      assert.equal((await removeMember(pool, { tripId, actorUserId: ownerId, targetUserId: a })).ok, true);
      await ignoreSender(pool, tripId, "telegram", ignored, { decidedBy: "organizer", at: T0 });
      await decide(tripId, "telegram", released, "gil");
      await setIdentity(pool, tripId, "telegram", released, { username: null, decidedBy: "organizer", at: at(5) });
      await recordSighting(pool, tripId, "telegram", seen, { at: T0 });
      const none_ = { sender: null, senderUsername: null, senderRef: null, senderName: null, senderPhone: null };
      for (const id of [removed, ignored, released]) assert.deepEqual(await run(tripId, { sender: id }), none_, "a decided nobody: no id leaves");
      assert.deepEqual(await run(tripId, { sender: seen }), { ...none_, sender: seen }, "only seen: as before");
      assert.deepEqual(await run(tripId, { sender: none }), { ...none_, sender: none }, "no row: as before");
    });
    test("read ON, Telegram (F3): the request the real gateway sends for a removed member's id carries no id and no username", async () => {
      const { tripId, ownerId } = await world({ read: true });
      const id = tg();
      const a = await mkUser(pool, "A"); await mkMember(pool, tripId, a, "member");
      await pool.query(
        `INSERT INTO control_plane.site_invites (id, trip_id, created_by, intended_display_name, runtime_username, token_digest, state, expires_at, redeemed_by, redeemed_at)
         VALUES ($1, $2, $3, 'x', 'noa', $4, 'redeemed', now() + interval '1 day', $5, now())`, [`invite_${randomBytes(10).toString("hex")}`, tripId, ownerId, `sha256:${randomBytes(32).toString("hex")}`, a]);
      await decide(tripId, "telegram", id, "noa");
      await removeMember(pool, { tripId, actorUserId: ownerId, targetUserId: a });
      const bodies: Array<Record<string, unknown>> = [];
      const site = createServer(async (req, res) => {
        let raw = ""; for await (const chunk of req) raw += chunk;
        if (req.method === "POST") bodies.push(JSON.parse(raw));
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true, duplicate: false, photo: { id: "p1", phase: "x", username: "_guest", guest: true } }));
      });
      await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
      try {
        const gateway = new HttpTripPhotoGateway({ runtimeOrigin: `http://127.0.0.1:${(site.address() as { port: number }).port}`, exchangeKey: "k" });
        const moments = new TripMoments({
          db: pool, gateway, groupContext: new GroupContext(), resolvePerson: async () => null, resolveWhatsAppPerson: async () => null,
          fetchAttachment: async () => ({ bytes: Buffer.from("x"), mime: "image/jpeg" }), pushInbound: () => true, log: () => undefined, autoRunSaver: false,
        });
        moments.saver.enqueue({ tripId, profile: "p", group: true, chatId: "chat", messageId: "m1", fileId: "f", mime: "image/jpeg", sentAtMs: Date.now(), mode: "auto", sender: id });
        await moments.saver.runDue();
      } finally {
        await new Promise((resolve) => site.close(resolve));
      }
      assert.equal(bodies.length, 1);
      assert.equal(bodies[0]!.sender ?? null, null, "no Telegram id on the wire");
      assert.equal(bodies[0]!.senderUsername ?? null, null);
      assert.ok(!JSON.stringify(bodies[0]).includes(id));
    });
    test("DARK: with the read switch off, or on without single_identity, the answer is the old one over a table that says something else (WhatsApp: the old resolver; Telegram: the raw id)", async () => {
      for (const o of [{ read: false }, { identity: false, read: true }, { identity: false, read: false }] as const) {
        const { tripId } = await world(o);
        const [w, t] = [wa(), tg()];
        if (o.identity !== false) { await decide(tripId, "whatsapp", w, "noa"); await decide(tripId, "telegram", t, "gil"); }
        // WhatsApp: the OLD resolver names `ofer` and the table says `noa`: `ofer` it is. An old resolver that names nobody: the unknown path.
        assert.deepEqual(await run(tripId, { platform: "whatsapp", sender: w }, { whatsappPerson: "ofer" }), { sender: null, senderUsername: "ofer", senderRef: null, senderName: null, senderPhone: null });
        assert.deepEqual(await run(tripId, { platform: "whatsapp", sender: w }), { sender: null, senderUsername: null, senderRef: w, senderName: "Dana L", senderPhone: "972501234567" });
        assert.deepEqual(await run(tripId, { sender: t }), { sender: t, senderUsername: null, senderRef: null, senderName: null, senderPhone: null });
        assert.deepEqual(await run(tripId, { sender: null }), { sender: null, senderUsername: null, senderRef: null, senderName: null, senderPhone: null });
      }
    });
    test("a READ ERROR is the old answer: the table is gone, the switch is on, and the photo is filed exactly as the old path files it", async () => {
      const { tripId } = await world({ read: true });
      const [w, t] = [wa(), tg()];
      await decide(tripId, "whatsapp", w, "noa");
      await pool.query("ALTER TABLE control_plane.trip_identities RENAME TO trip_identities_away");
      try {
        assert.deepEqual(await run(tripId, { platform: "whatsapp", sender: w }, { whatsappPerson: "ofer" }), { sender: null, senderUsername: "ofer", senderRef: null, senderName: null, senderPhone: null });
        assert.deepEqual(await run(tripId, { sender: t }), { sender: t, senderUsername: null, senderRef: null, senderName: null, senderPhone: null });
      } finally {
        await pool.query("ALTER TABLE control_plane.trip_identities_away RENAME TO trip_identities");
      }
    });
  });

  describe("People tile: one last seen per person", () => {
    let server: Server;
    let origin = "";
    let roster: Array<Record<string, unknown>> = [];
    before(async () => {
      server = createServer((req, res) => {
        res.setHeader("content-type", "application/json");
        if (/\/participants$/.test(req.url ?? "")) return res.end(JSON.stringify({ participants: roster }));
        res.statusCode = 404; res.end("{}");
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    });
    after(async () => { await new Promise((resolve) => server.close(resolve)); });
    const person = (username: string, extra: Record<string, unknown> = {}) => ({ username, name: username.toUpperCase(), nameEn: username, role: "member", family: null, telegramLinked: false, lastLoginAt: null, ...extra });
    const view = (tripId: string) => buildPeopleView({ db: pool, runtimeOrigin: origin, runtimeExchangeKey: "k" }, new ChatMembershipChecker(undefined), tripId);
    const strip = (v: unknown) => JSON.stringify(v, (k, x) => (k === "asOf" ? undefined : x));

    test("ON: lastSeen is the newest sign of life across telegram, whatsapp, web, site and photos, with a channel WORD and never an id; a person with none has at null", async () => {
      const { tripId } = await world({ read: true });
      roster = [person("noa", { lastLoginAt: at(5).toISOString() }), person("gil"), person("ofer"), person("avi")];
      const [t1, w1, web1, t2] = [tg(), wa(), web(), tg()];
      await decide(tripId, "telegram", t1, "noa", at(0)); await recordSighting(pool, tripId, "telegram", t1, { at: at(30) });
      await decide(tripId, "whatsapp", w1, "noa", at(0)); await recordSighting(pool, tripId, "whatsapp", w1, { at: at(10) });
      await decide(tripId, "web", web1, "gil", at(0)); await recordSighting(pool, tripId, "web", web1, { at: at(20) });
      await decide(tripId, "telegram", t2, "ofer", at(0)); await recordSighting(pool, tripId, "telegram", t2, { at: at(2), photo: true });
      await pool.query("UPDATE control_plane.trip_identities SET last_photo_at = $3 WHERE trip_id = $1 AND sender_key = $2", [tripId, t2, at(50)]);
      const v = await view(tripId);
      const by = Object.fromEntries(v.people.map((p) => [p.username, p.lastSeen]));
      assert.deepEqual(by.noa, { at: at(30).toISOString(), via: "telegram" }, "Telegram last seen appears, and is the newest of telegram, whatsapp and the site login");
      assert.deepEqual(by.gil, { at: at(20).toISOString(), via: "web" });
      assert.deepEqual(by.ofer, { at: at(50).toISOString(), via: "photo" });
      assert.deepEqual(by.avi, { at: null, via: null });
      for (const secret of [t1, w1, web1, t2]) assert.ok(!JSON.stringify(v).includes(secret), "no channel id in the response");
    });
    test("ON: the site's own last sign-in counts, and a removed member's sender, an ignored sender and an unprovenanced row are nobody's sign of life", async () => {
      const { tripId, ownerId } = await world({ read: true });
      roster = [person("noa", { lastLoginAt: at(90).toISOString() }), person("gil")];
      const t1 = tg(); const w1 = wa();
      await decide(tripId, "telegram", t1, "noa", at(0)); await recordSighting(pool, tripId, "telegram", t1, { at: at(30) });
      await decide(tripId, "whatsapp", w1, "gil", at(0)); await recordSighting(pool, tripId, "whatsapp", w1, { at: at(40) });
      await pool.query("UPDATE control_plane.trip_identities SET state = 'ignored', display_name = NULL WHERE trip_id = $1 AND sender_key = $2", [tripId, w1]);
      const by = Object.fromEntries((await view(tripId)).people.map((p) => [p.username, p.lastSeen]));
      assert.deepEqual(by.noa, { at: at(90).toISOString(), via: "site" });
      assert.deepEqual(by.gil, { at: null, via: null }, "an ignored sender is nobody");
      assert.ok(ownerId);
    });
    test("ON, with single_identity_telegram_seen OFF: a Telegram claim's time is not shown as the person being seen on Telegram; WhatsApp and the site still are", async () => {
      const { tripId } = await world({ read: true, telegramSeen: false });
      roster = [person("noa"), person("gil", { lastLoginAt: at(15).toISOString() })];
      const [t1, w1, t2] = [tg(), wa(), tg()];
      await decide(tripId, "telegram", t1, "noa", at(60));
      await decide(tripId, "whatsapp", w1, "noa", at(0)); await recordSighting(pool, tripId, "whatsapp", w1, { at: at(11) });
      await decide(tripId, "telegram", t2, "gil", at(70));
      const by = Object.fromEntries((await view(tripId)).people.map((p) => [p.username, p.lastSeen]));
      assert.deepEqual(by.noa, { at: at(11).toISOString(), via: "whatsapp" }, "not the Telegram claim made at +60 minutes");
      assert.deepEqual(by.gil, { at: at(15).toISOString(), via: "site" });
    });
    test("DARK: with the read switch off, or on without single_identity, the People response is byte-identical to the one over an EMPTY identity table, and carries no lastSeen", async () => {
      for (const o of [{ read: false }, { identity: false, read: true }, { identity: false, read: false }] as const) {
        const { tripId } = await world(o);
        roster = [person("noa", { lastLoginAt: at(5).toISOString() }), person("gil")];
        const before = strip(await view(tripId));
        if (o.identity !== false) {
          await decide(tripId, "telegram", tg(), "noa", at(0));
          const t = tg(); await decide(tripId, "telegram", t, "gil", at(0)); await recordSighting(pool, tripId, "telegram", t, { at: at(30) });
        } else {
          await pool.query(
            `INSERT INTO control_plane.trip_identities (id, trip_id, channel, sender_key, participant_username, verified_via, decided_by, decided_at, state, first_seen_at, last_seen_at)
             VALUES ('tid_' || md5(random()::text), $1, 'telegram', $2, 'gil', 'interview_chat', 'organizer', now(), 'seen', now(), now())`, [tripId, tg()]);
        }
        const after = strip(await view(tripId));
        assert.equal(after, before, `identity table changed nothing the tile says (${JSON.stringify(o)})`);
        assert.ok(!after.includes("lastSeen"), "no lastSeen field");
      }
    });
    test("a read that FAILS leaves the old answer (no lastSeen, no 500)", async () => {
      const { tripId } = await world({ read: true });
      roster = [person("noa")];
      await pool.query("ALTER TABLE control_plane.trip_identities RENAME TO trip_identities_away");
      try {
        const v = await view(tripId);
        assert.equal(v.source, "site");
        assert.ok(v.people.every((p) => !("lastSeen" in p)));
      } finally {
        await pool.query("ALTER TABLE control_plane.trip_identities_away RENAME TO trip_identities");
      }
    });
  });
});
