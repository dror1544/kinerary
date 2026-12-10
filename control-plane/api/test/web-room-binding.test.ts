/**
 * Web chat, slice S4 (docs/specs/sprint-9/x-web-group-chat.md): the control plane holds one open `web` binding per trip,
 * routes it like a group to the trip's companion, and keeps it out of every Telegram/WhatsApp-only path.
 * Every test name starts with its criterion (AC-14, AC-15) or with the contract line it pins.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { WebSocket } from "ws";
import { resolveChatRoute, type ChatRoute } from "../src/chat-router.js";
import { openBinding as openGroupBinding } from "../src/group-binding.js";
import { WEB_ROOM_CHAT_ID, chatKind, chatPlatformOf, isPrivateChatId, webRoomChatId } from "../src/identity.js";
import { pollPlanChangesOnce } from "../src/plan-change-poller.js";
import { RelayConnector } from "../src/relay/connector.js";
import {
  CHAT_NOT_IN_SCOPE, outboundChatAllowed, outboundScopeOptions, resolveOutboundRoute, type ScopeRoute,
} from "../src/relay/outbound-scope.js";
import { makeUpgradeToken } from "../src/relay/protocol.js";
import type { ChatInfo, SendResult, TelegramClient } from "../src/relay/telegram-api.js";
import { confirmAudience, enqueueTripMessage, resolveTripAudience, setOutboxTransports } from "../src/trip-audience.js";
import { ensureWebRoomBinding } from "../src/web-room.js";
import { testDatabaseUrl } from "./support/test-database.js";
import {
  freshDatabase, mkTrip, openBinding, setWhatsappSwitch, uid, waGroupId, waSender,
} from "./support/whatsapp-fixture.js";

const SKIP = !testDatabaseUrl();
const KEY = "web-room-test-key-0123456789-0123456789";
const OTHER_KEY = "web-room-other-key-0123456789-0123456789";
const hex32 = () => randomBytes(16).toString("hex");
const roomId = () => `web_${hex32()}@r`;
const PROFILE_OF = (tripRow: { hermes_profile: string }) => tripRow.hermes_profile;

// ── identity: the id, its kind and its platform ─────────────────────────────────────────────────────────────────────────

describe("web room chat ids (no database)", () => {
  test("identity: a web_<32 hex>@r id is platform web and kind GROUP, never private; nothing else claims the shape", () => {
    const id = roomId();
    assert.equal(chatPlatformOf(id), "web");
    assert.equal(chatKind(id), "group");
    assert.equal(isPrivateChatId(id), false, "a room is not a Telegram private chat");
    // the other shapes keep their answers
    assert.equal(chatPlatformOf("-1001234567"), "telegram");
    assert.equal(chatPlatformOf(`wa_${"a".repeat(32)}@g`), "whatsapp");
    assert.equal(chatKind("123456789"), "private");
    assert.equal(chatKind(`wa_${"a".repeat(32)}@p`), "private");
  });

  test("identity: near-misses of the room shape are unknown with no platform (the most restrictive answer)", () => {
    const h = "a".repeat(32);
    for (const id of [`web_${"a".repeat(31)}@r`, `web_${"a".repeat(33)}@r`, `web_${"A".repeat(32)}@r`, `web_${h}@g`, `web_${h}@p`, `web_${h}`, `web${h}@r`,
      `wa_${h}@r`, `web_${h}@r `, ` web_${h}@r`, `web_${h}@r\n`, "web_@r", "", "web_room@r"]) {
      assert.equal(chatKind(id), "unknown", JSON.stringify(id));
      assert.equal(chatPlatformOf(id), null, JSON.stringify(id));
      assert.equal(WEB_ROOM_CHAT_ID.test(id), false, JSON.stringify(id));
    }
  });

  test("webRoomChatId: deterministic, keyed, 32 hex plus @r, different per key and per trip, key needs 32 bytes, no trip id inside", () => {
    const id = webRoomChatId(KEY, "trip_abc");
    assert.match(id, /^web_[0-9a-f]{32}@r$/);
    assert.equal(webRoomChatId(KEY, "trip_abc"), id);
    assert.equal(webRoomChatId(Buffer.from(KEY), "trip_abc"), id, "a Buffer key is the same key");
    assert.notEqual(webRoomChatId(OTHER_KEY, "trip_abc"), id);
    assert.notEqual(webRoomChatId(KEY, "trip_abd"), id);
    assert.ok(!id.includes("abc"));
    assert.throws(() => webRoomChatId("", "trip_abc"), /at least 32 bytes/);
    assert.throws(() => webRoomChatId("x".repeat(31), "trip_abc"), /at least 32 bytes/);
    assert.throws(() => webRoomChatId(undefined as never, "trip_abc"), /at least 32 bytes/);
    assert.throws(() => webRoomChatId(KEY, ""), /trip id is required/);
  });
});

// ── the outbound scope table: a web route is a companion route like any group's ──────────────────────────────────────────

describe("outboundChatAllowed for a web room's route (no database)", () => {
  const web = (hermesProfile: string | null): ScopeRoute => ({ kind: "companion", platform: "web", tripId: "trip-1", hermesProfile, assistantNames: [] });
  const roles = { interviewerProfile: "kinerary-interviewer", multiplexGatewayId: "kinerary-trip-intake" };

  test("scope: the room's own gateway is allowed; another gateway, the interviewer and a stranger are not; no profile is nobody", () => {
    assert.deepEqual(outboundChatAllowed(web("companion-colmar"), "companion-colmar", roles), { allowed: true });
    for (const caller of ["companion-japan", "kinerary-interviewer", "gw_x"]) {
      const verdict = outboundChatAllowed(web("companion-colmar"), caller, roles);
      assert.equal(verdict.allowed, false, caller);
      if (!verdict.allowed) assert.deepEqual([verdict.routeKind, verdict.reason], ["companion", "chat_belongs_to_another_gateway"]);
    }
    for (const caller of ["companion-colmar", "kinerary-trip-intake"]) {
      const verdict = outboundChatAllowed(web(null), caller, roles);
      assert.equal(verdict.allowed, false, caller);
      if (!verdict.allowed) assert.equal(verdict.reason, "companion_not_installed");
    }
  });
});

// ── against PostgreSQL ──────────────────────────────────────────────────────────────────────────────────────────────────────

describe("web room binding against PostgreSQL", { skip: SKIP }, () => {
  let pool: pg.Pool;
  before(async () => { pool = await freshDatabase(); });
  after(async () => { await pool.end(); });

  const insertWeb = (tripId: string, chatId: string, extra: { transport?: string | null; phone?: string | null; closed?: boolean; platform?: string; profile?: string | null } = {}) =>
    pool.query(
      `INSERT INTO control_plane.telegram_chat_bindings (id, chat_id, trip_id, hermes_profile, platform, transport_address, phone_last4, closed_at, closed_reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [uid("tcb"), chatId, tripId, extra.profile === undefined ? "gw-test" : extra.profile, extra.platform ?? "web", extra.transport ?? null, extra.phone ?? null,
        extra.closed ? new Date() : null, extra.closed ? "test" : null],
    );
  const refusedBy = async (p: Promise<unknown>, constraint: string) => assert.rejects(p, (e: { code?: string; constraint?: string }) => {
    assert.equal(e.code, "23514", `expected a CHECK violation, got ${e.code}`);
    assert.equal(e.constraint, constraint);
    return true;
  });

  // AC-14, the migration
  test("AC-14 migration: a web row is accepted with a web_<32 hex>@r id, no address and no phone, open or closed", async () => {
    const trip = await mkTrip(pool);
    await insertWeb(trip, roomId());
    await insertWeb(trip, roomId(), { closed: true });
    const rows = (await pool.query("SELECT platform, transport_address, phone_last4 FROM control_plane.telegram_chat_bindings WHERE trip_id = $1", [trip])).rows;
    assert.equal(rows.length, 2);
    for (const r of rows) assert.deepEqual(r, { platform: "web", transport_address: null, phone_last4: null });
  });

  test("AC-14 migration: a web row refuses any other chat-id shape, and the other platforms refuse a web id", async () => {
    const trip = await mkTrip(pool);
    const h = hex32();
    for (const bad of ["-1001234567", "123456", `wa_${h}@g`, `wa_${h}@p`, `web_${h.slice(0, 31)}@r`, `web_${h.toUpperCase()}@r`, `web_${h}@g`, `web_${h}`, `${trip}`]) {
      await refusedBy(insertWeb(trip, bad), "telegram_chat_bindings_platform_chat_shape_ck");
    }
    // a Telegram row (also the default of a writer that names no platform) and a WhatsApp row cannot carry the room's id
    await refusedBy(insertWeb(trip, roomId(), { platform: "telegram" }), "telegram_chat_bindings_platform_chat_shape_ck");
    await refusedBy(insertWeb(trip, roomId(), { platform: "whatsapp", transport: "100000000000001@lid" }), "telegram_chat_bindings_platform_chat_shape_ck");
    await assert.rejects(
      pool.query("INSERT INTO control_plane.telegram_chat_bindings (id, chat_id, trip_id, hermes_profile) VALUES ($1,$2,$3,'gw-x')", [uid("tcb"), roomId(), trip]),
      (e: { code?: string }) => e.code === "23514",
      "a legacy writer that names no platform gets 'telegram' and cannot write a room id",
    );
    // and an unknown platform is still refused
    await assert.rejects(insertWeb(trip, roomId(), { platform: "sms" }), (e: { code?: string }) => e.code === "23514");
  });

  test("AC-14 migration: a web row carries no transport_address and no phone_last4 (the existing CHECKs say so)", async () => {
    const trip = await mkTrip(pool);
    await refusedBy(insertWeb(trip, roomId(), { transport: "100000000000001@lid" }), "telegram_chat_bindings_transport_address_ck");
    await refusedBy(insertWeb(trip, roomId(), { phone: "4567" }), "telegram_chat_bindings_phone_last4_ck");
  });

  test("AC-14 migration: one OPEN web binding per trip, whatever its chat id; a closed one does not count; other platforms are not limited", async () => {
    const trip = await mkTrip(pool);
    await insertWeb(trip, roomId());
    await assert.rejects(insertWeb(trip, roomId()), (e: { code?: string; constraint?: string }) => e.code === "23505" && e.constraint === "telegram_chat_bindings_web_room_idx");
    await insertWeb(trip, roomId(), { closed: true });
    // two trips cannot share a room id (the existing open-chat-id index)
    const chat = roomId();
    const other = await mkTrip(pool);
    await insertWeb(other, chat);
    const third = await mkTrip(pool);
    await assert.rejects(insertWeb(third, chat), (e: { code?: string; constraint?: string }) => e.code === "23505" && e.constraint === "telegram_chat_bindings_active_chat_idx");
    // the same trip keeps its Telegram and WhatsApp bindings beside the room
    await openBinding(pool, { tripId: trip, chatId: "-1001000000100" });
    await openBinding(pool, { tripId: trip, chatId: waGroupId(), platform: "whatsapp", title: "Family" });
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.telegram_chat_bindings WHERE trip_id = $1 AND closed_at IS NULL", [trip])).rows[0].n, 3);
  });

  test("AC-14 migration: the web migration is the only thing that widened the platform CHECK (telegram and whatsapp rows still insert as before)", async () => {
    const trip = await mkTrip(pool);
    await openBinding(pool, { tripId: trip, chatId: "123456789" });
    await openBinding(pool, { tripId: trip, chatId: waSender().chatId, platform: "whatsapp" });
  });

  // AC-14, "code from before the migration treats a web row as unbound": the base commit's resolveChatRoute returned `unbound`
  // for any platform value other than telegram/whatsapp (`git show 2caf7b72:control-plane/api/src/chat-router.ts`, the line
  // `if (platform !== "telegram" && platform !== "whatsapp") return { kind: "unbound" }`). A run of that unchanged code against
  // a real web row is pasted in the handover. The test below keeps the SAME branch alive in the new code, with a platform
  // value this code does not know ("unknown platform -> unbound", spec "Fail safe").
  test("AC-14 routing: an open web binding resolves to a COMPANION route on platform web with its binding's profile", async () => {
    const trip = await mkTrip(pool, { profile: "gw-colmar" });
    const chat = roomId();
    await insertWeb(trip, chat, { profile: "gw-colmar" });
    const route = await resolveChatRoute(pool, chat);
    assert.equal(route.kind, "companion");
    if (route.kind !== "companion") return;
    assert.deepEqual([route.platform, route.tripId, route.hermesProfile], ["web", trip, "gw-colmar"]);
    assert.equal(chatKind(chat), "group", "as a group, never a DM");
  });

  test("AC-14 routing: a closed web binding, an unbound room id and a room row with no profile do not route as another trip's or a Telegram chat", async () => {
    const trip = await mkTrip(pool);
    const closed = roomId();
    await insertWeb(trip, closed, { closed: true });
    assert.deepEqual(await resolveChatRoute(pool, closed), { kind: "unbound" });
    assert.deepEqual(await resolveChatRoute(pool, roomId()), { kind: "unbound" });
    const noProfile = await mkTrip(pool, { profile: null });
    const chat = roomId();
    await insertWeb(noProfile, chat, { profile: null });
    const route = await resolveChatRoute(pool, chat);
    assert.equal(route.kind, "companion");
    if (route.kind === "companion") assert.equal(route.hermesProfile, null, "an empty profile stays null: the scope check refuses it");
  });

  test("AC-14 routing: a row and an id that disagree on web, and an unknown platform value, are unbound (fail safe)", async () => {
    // The CHECK refuses these rows; the router must still refuse them if a database ever held one, so the row is forged by
    // dropping the shape CHECK inside a rolled-back transaction.
    const trip = await mkTrip(pool);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("ALTER TABLE control_plane.telegram_chat_bindings DROP CONSTRAINT telegram_chat_bindings_platform_chat_shape_ck");
      const room = roomId();
      await client.query("INSERT INTO control_plane.telegram_chat_bindings (id, chat_id, trip_id, hermes_profile, platform) VALUES ($1,$2,$3,'gw-x','telegram')", [uid("tcb"), room, trip]);
      await client.query("INSERT INTO control_plane.telegram_chat_bindings (id, chat_id, trip_id, hermes_profile, platform) VALUES ($1,$2,$3,'gw-x','web')", [uid("tcb"), "-1001000000555", trip]);
      assert.deepEqual(await resolveChatRoute(client as unknown as pg.Pool, room), { kind: "unbound" }, "a room id on a telegram row");
      assert.deepEqual(await resolveChatRoute(client as unknown as pg.Pool, "-1001000000555"), { kind: "unbound" }, "a telegram id on a web row");
      // and a platform value no release knows: the branch an OLDER release takes for 'web'
      await client.query("ALTER TABLE control_plane.telegram_chat_bindings DROP CONSTRAINT telegram_chat_bindings_platform_ck");
      await client.query("INSERT INTO control_plane.telegram_chat_bindings (id, chat_id, trip_id, hermes_profile, platform) VALUES ($1,$2,$3,'gw-x','sms')", [uid("tcb"), "-1001000000556", trip]);
      assert.deepEqual(await resolveChatRoute(client as unknown as pg.Pool, "-1001000000556"), { kind: "unbound" }, "an unknown platform value");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  test("AC-14 routing: resolveOutboundRoute leaves a web route as it is (no WhatsApp switch is read for it); the WhatsApp switch off does not touch it", async () => {
    const trip = await mkTrip(pool);
    const chat = roomId();
    await insertWeb(trip, chat);
    await setWhatsappSwitch(pool, trip, false);
    const route = await resolveOutboundRoute(pool, chat);
    assert.equal(route.kind, "companion");
    if (route.kind === "companion") assert.equal(route.platform, "web");
  });

  // AC-15
  test("AC-15: by default (no web transport, no channel named) a web room is never in the trip_group audience, never targeted by the outbox, never polled for plan changes", async () => {
    const trip = await mkTrip(pool);
    const tgGroup = await openBinding(pool, { tripId: trip, chatId: "-1001000000201" });
    await insertWeb(trip, roomId());
    assert.deepEqual((await resolveTripAudience(pool, trip, "trip_group")).map((a) => a.bindingId), [tgGroup]);
    assert.deepEqual(await resolveTripAudience(pool, trip, "trip_organizer"), []);
    assert.equal(await enqueueTripMessage(pool, { tripId: trip, type: "trip_plan_changed", target: "trip_group", payload: {}, dedupeKey: "web-room-1" }), 1);
    assert.deepEqual((await pool.query("SELECT binding_id FROM control_plane.notification_outbox WHERE trip_id = $1", [trip])).rows, [{ binding_id: tgGroup }]);

    // a trip whose ONLY open binding is the room has no audience at all
    const roomOnly = await mkTrip(pool);
    const roomBinding = (await pool.query<{ id: string }>("INSERT INTO control_plane.telegram_chat_bindings (id, chat_id, trip_id, hermes_profile, platform) VALUES ($1,$2,$3,'gw-x','web') RETURNING id", [uid("tcb"), roomId(), roomOnly])).rows[0]!.id;
    assert.deepEqual(await resolveTripAudience(pool, roomOnly, "trip_group"), []);
    assert.equal(await enqueueTripMessage(pool, { tripId: roomOnly, type: "trip_plan_changed", target: "trip_group", payload: {}, dedupeKey: "web-room-2" }), 0);
    // a targeted row that somehow names the room's binding is refused at send time
    assert.deepEqual(await confirmAudience(pool, { trip_id: roomOnly, target: "trip_group", binding_id: roomBinding }), { ok: false, reason: "no_audience" });

    const polled: string[] = [];
    await pollPlanChangesOnce({ db: pool, exchangeKey: "k", upstreamHostSuffixes: ["sites.example.invalid"], switchOn: async (tripId) => { polled.push(tripId); return false; } });
    assert.ok(polled.includes(trip), "the trip with a Telegram group is polled");
    assert.ok(!polled.includes(roomOnly), "a trip whose only binding is the room has no group to post to");
  });

  test("S2: with the web transport on and the policy allowing it, a caller that NAMES web reaches the room, and the pollers see a room-only trip; a caller that does not name it still does not", async () => {
    const roomOnly = await mkTrip(pool);
    const roomBinding = (await pool.query<{ id: string }>("INSERT INTO control_plane.telegram_chat_bindings (id, chat_id, trip_id, hermes_profile, platform) VALUES ($1,$2,$3,'gw-x','web') RETURNING id", [uid("tcb"), roomId(), roomOnly])).rows[0]!.id;
    setOutboxTransports({ web: true });
    try {
      assert.deepEqual(await resolveTripAudience(pool, roomOnly, "trip_group"), [], "the default caller is Telegram only");
      assert.deepEqual((await resolveTripAudience(pool, roomOnly, "trip_group", ["telegram", "web"])).map((a) => a.bindingId), [roomBinding]);
      assert.equal(await enqueueTripMessage(pool, { tripId: roomOnly, type: "trip_plan_changed", target: "trip_group", payload: {}, dedupeKey: "web-room-s2", channels: ["telegram", "web"] }), 1);
      assert.equal((await confirmAudience(pool, { trip_id: roomOnly, target: "trip_group", binding_id: roomBinding })).ok, true);
      const polled: string[] = [];
      await pollPlanChangesOnce({ db: pool, exchangeKey: "k", upstreamHostSuffixes: ["sites.example.invalid"], switchOn: async (tripId) => { polled.push(tripId); return false; } });
      assert.ok(polled.includes(roomOnly), "a trip whose only binding is a deliverable room is polled");
    } finally { setOutboxTransports({ web: false }); }
  });

  // teardown
  test("teardown: the retire transaction teardown-trip.py sends closes a web binding with the others (reason trip_destroyed, address NULL) and the CHECKs accept it", async () => {
    const trip = await mkTrip(pool, { title: "Teardown" });
    await openBinding(pool, { tripId: trip, chatId: "-1001000000301" });
    await insertWeb(trip, roomId());
    const slug = (await pool.query("SELECT slug FROM control_plane.trips WHERE id=$1", [trip])).rows[0].slug;
    const program = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("teardown_trip", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
seen = []
m.psql = lambda sql: (seen.append(sql), "0")[1]
m.retire_in_db({"id": sys.argv[2], "slug": sys.argv[3], "orig": "web-room-trip"})
print(json.dumps(seen[-1]))
`;
    const script = fileURLToPath(new URL("../../../scripts/teardown-trip.py", import.meta.url));
    const run = spawnSync("python3", ["-I", "-B", "-c", program, script, trip, slug], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    await pool.query(JSON.parse(run.stdout) as string);
    const rows = (await pool.query("SELECT platform, closed_reason, transport_address, phone_last4, closed_at IS NOT NULL AS closed FROM control_plane.telegram_chat_bindings WHERE trip_id = $1 ORDER BY platform", [trip])).rows;
    assert.deepEqual(rows.map((r) => [r.platform, r.closed_reason, r.closed]), [["telegram", "trip_destroyed", true], ["web", "trip_destroyed", true]]);
    assert.deepEqual(rows.map((r) => [r.transport_address, r.phone_last4]), [[null, null], [null, null]]);
  });
});

// ── ensureWebRoomBinding ────────────────────────────────────────────────────────────────────────────────────────────────

describe("ensureWebRoomBinding", { skip: SKIP }, () => {
  let pool: pg.Pool;
  before(async () => { pool = await freshDatabase(); });
  after(async () => { await pool.end(); });
  const openWebRows = async (tripId: string) => (await pool.query("SELECT * FROM control_plane.telegram_chat_bindings WHERE trip_id = $1 AND platform = 'web' AND closed_at IS NULL", [tripId])).rows;

  test("ensure: creates the trip's one open web binding, with the keyed chat id and the trip's profile, no address; a second call returns the same row", async () => {
    const trip = await mkTrip(pool, { profile: "gw-colmar" });
    const first = await ensureWebRoomBinding(pool, trip, KEY);
    assert.ok(first.ok);
    if (!first.ok) return;
    assert.deepEqual([first.created, first.hermesProfile, first.chatId], [true, "gw-colmar", webRoomChatId(KEY, trip)]);
    const second = await ensureWebRoomBinding(pool, trip, KEY);
    assert.ok(second.ok);
    if (second.ok) assert.deepEqual([second.created, second.bindingId, second.chatId], [false, first.bindingId, first.chatId]);
    const rows = await openWebRows(trip);
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].platform, rows[0].transport_address, rows[0].phone_last4, rows[0].hermes_profile, rows[0].proactive_level], ["web", null, null, "gw-colmar", 3]);
    // and the router resolves it, as a companion on the trip's profile
    const route: ChatRoute = await resolveChatRoute(pool, first.chatId);
    assert.ok(route.kind === "companion" && route.platform === "web" && route.hermesProfile === "gw-colmar" && route.tripId === trip);
  });

  test("ensure: concurrent calls open exactly one binding and all return it", async () => {
    const trip = await mkTrip(pool);
    const results = await Promise.all(Array.from({ length: 8 }, () => ensureWebRoomBinding(pool, trip, KEY)));
    assert.ok(results.every((r) => r.ok));
    assert.equal(new Set(results.map((r) => r.ok && r.bindingId)).size, 1);
    assert.equal(results.filter((r) => r.ok && r.created).length, 1, "one of them created it");
    assert.equal((await openWebRows(trip)).length, 1);
  });

  test("ensure: a rotated key finds the room that exists and opens no second one; a new trip gets a different id", async () => {
    const trip = await mkTrip(pool);
    const a = await ensureWebRoomBinding(pool, trip, KEY);
    const b = await ensureWebRoomBinding(pool, trip, OTHER_KEY);
    assert.ok(a.ok && b.ok);
    if (a.ok && b.ok) assert.deepEqual([b.created, b.chatId], [false, a.chatId]);
    const other = await mkTrip(pool);
    const c = await ensureWebRoomBinding(pool, other, KEY);
    assert.ok(c.ok);
    if (a.ok && c.ok) assert.notEqual(c.chatId, a.chatId);
  });

  test("ensure: after the room is closed a new call opens a new one (a closed room is history, not the trip's room)", async () => {
    const trip = await mkTrip(pool);
    const a = await ensureWebRoomBinding(pool, trip, KEY);
    assert.ok(a.ok);
    if (!a.ok) return;
    await pool.query("UPDATE control_plane.telegram_chat_bindings SET closed_at = now(), closed_reason = 'test' WHERE id = $1", [a.bindingId]);
    const b = await ensureWebRoomBinding(pool, trip, KEY);
    assert.ok(b.ok);
    if (b.ok) assert.deepEqual([b.created, b.chatId === a.chatId], [true, true]);
  });

  test("ensure: refuses a trip with no companion profile, an unknown trip and a retired trip, and writes nothing", async () => {
    const noProfile = await mkTrip(pool, { profile: null });
    assert.deepEqual(await ensureWebRoomBinding(pool, noProfile, KEY), { ok: false, reason: "NO_COMPANION_PROFILE" });
    assert.deepEqual(await ensureWebRoomBinding(pool, "trip_doesnotexist", KEY), { ok: false, reason: "TRIP_NOT_FOUND" });
    const retired = await mkTrip(pool, { retired: true });
    assert.deepEqual(await ensureWebRoomBinding(pool, retired, KEY), { ok: false, reason: "TRIP_NOT_FOUND" });
    for (const t of [noProfile, retired]) assert.equal((await openWebRows(t)).length, 0);
  });

  test("ensure: a key under 32 bytes throws before anything is written", async () => {
    const trip = await mkTrip(pool);
    await assert.rejects(ensureWebRoomBinding(pool, trip, "short"), /at least 32 bytes/);
    await assert.rejects(ensureWebRoomBinding(pool, trip, ""), /at least 32 bytes/);
    assert.equal((await openWebRows(trip)).length, 0);
  });

  test("ensure: the profile comes from the same place a group binding's does (trip's own, else the trip's latest binding that has one)", async () => {
    // Parity with openBinding (group-binding.ts), case by case. A trip with no profile anywhere is refused here, and bound with NULL there.
    const cases: Array<{ name: string; tripProfile: string | null; bindings: Array<{ chat: string; profile: string; at: string }>; expected: string }> = [
      { name: "the trip's own profile wins", tripProfile: "gw-own", bindings: [{ chat: "-1001000000401", profile: "gw-old", at: "2026-01-01" }], expected: "gw-own" },
      { name: "no trip profile: the latest binding that has one", tripProfile: null, bindings: [{ chat: "-1001000000402", profile: "gw-first", at: "2026-01-01" }, { chat: "-1001000000403", profile: "gw-second", at: "2026-02-01" }], expected: "gw-second" },
    ];
    for (const c of cases) {
      const trip = await mkTrip(pool, { profile: c.tripProfile });
      for (const b of c.bindings) {
        const id = await openBinding(pool, { tripId: trip, chatId: b.chat, profile: b.profile });
        await pool.query("UPDATE control_plane.telegram_chat_bindings SET created_at = $2 WHERE id = $1", [id, b.at]);
      }
      const ensured = await ensureWebRoomBinding(pool, trip, KEY);
      assert.ok(ensured.ok, c.name);
      const client = await pool.connect();
      try {
        const viaGroup = await openGroupBinding(client, "-1001000000999", trip);
        const row = (await client.query("SELECT hermes_profile FROM control_plane.telegram_chat_bindings WHERE id = $1", [viaGroup])).rows[0];
        assert.equal(ensured.ok && ensured.hermesProfile, PROFILE_OF(row), `${c.name}: the same profile as openBinding`);
        assert.equal(PROFILE_OF(row), c.expected, c.name);
        await client.query("UPDATE control_plane.telegram_chat_bindings SET closed_at = now(), closed_reason = 'test' WHERE id = $1", [viaGroup]);
      } finally {
        client.release();
      }
    }
  });

  test("ensure: a room that exists is returned as it is, even when the trip's profile has changed since (it is never repointed: that is not this function's write)", async () => {
    const trip = await mkTrip(pool, { profile: "gw-old" });
    const a = await ensureWebRoomBinding(pool, trip, KEY);
    assert.ok(a.ok);
    await pool.query("UPDATE control_plane.trips SET hermes_profile = 'gw-new' WHERE id = $1", [trip]);
    const b = await ensureWebRoomBinding(pool, trip, KEY);
    assert.ok(b.ok && b.hermesProfile === "gw-old" && !b.created);
    assert.equal((await openWebRows(trip))[0].hermes_profile, "gw-old");
  });
});

// ── the connector's platform branch, over a real route lookup ───────────────────────────────────────────────────────────────

describe("RelayConnector with a web room binding (real route lookup)", { skip: SKIP }, () => {
  const SECRET = "web-room-connector-secret";
  const OWN = "companion-colmar";
  const OTHER = "companion-japan";
  let pool: pg.Pool;
  let connector: RelayConnector;
  let roomChat: string;
  let japanRoomChat: string;
  let tgGroup: string;
  const telegramCalls: string[] = [];
  const whatsappCalls: string[] = [];
  const logs: string[] = [];
  const exchanges: Array<{ as: string; frame: unknown; reply: unknown }> = [];

  class RecordingTelegram implements TelegramClient {
    async sendMessage(p: { chatId: string }): Promise<SendResult> { telegramCalls.push(`send:${p.chatId}`); return { ok: true, messageId: "555" }; }
    async editMessageText(p: { chatId: string }): Promise<SendResult> { telegramCalls.push(`edit:${p.chatId}`); return { ok: true }; }
    async sendChatAction(p: { chatId: string }): Promise<void> { telegramCalls.push(`typing:${p.chatId}`); }
    async answerCallbackQuery(): Promise<void> {}
    async getChatInfo(chatId: string): Promise<ChatInfo | null> { telegramCalls.push(`info:${chatId}`); return { name: "Trip", type: "group" }; }
    async getUpdates(): Promise<unknown[]> { return []; }
    async deleteWebhookIfPresent(): Promise<void> {}
  }
  const recordingWhatsApp = new Proxy({}, { get: (_t, prop) => async () => { whatsappCalls.push(String(prop)); return { ok: false, reason: "unavailable" }; } });

  before(async () => {
    pool = await freshDatabase();
    const colmar = await mkTrip(pool, { profile: OWN });
    const japan = await mkTrip(pool, { profile: OTHER });
    const room = await ensureWebRoomBinding(pool, colmar, KEY);
    const japanRoom = await ensureWebRoomBinding(pool, japan, KEY);
    assert.ok(room.ok && japanRoom.ok);
    roomChat = room.ok ? room.chatId : "";
    japanRoomChat = japanRoom.ok ? japanRoom.chatId : "";
    tgGroup = "-1001000000501";
    await openBinding(pool, { tripId: colmar, chatId: tgGroup, profile: OWN });
    connector = new RelayConnector({
      gatewaySecrets: [SECRET],
      telegram: new RecordingTelegram(),
      whatsapp: recordingWhatsApp as never,
      port: 0,
      log: (l) => logs.push(l),
      ...outboundScopeOptions(pool, "kinerary-interviewer"),
    });
    await connector.listen();
  });
  after(async () => {
    await connector?.close();
    await pool?.end();
    if (process.env.WEB_ROOM_EVIDENCE === "1") for (const e of exchanges) console.log(`EVIDENCE as=${e.as} frame=${JSON.stringify(e.frame)} reply=${JSON.stringify(e.reply)}`);
  });

  async function ask(as: string, action: Record<string, unknown>): Promise<Record<string, unknown>> {
    const ws = new WebSocket(`ws://127.0.0.1:${connector.address}/relay`, { headers: { authorization: `Bearer ${makeUpgradeToken(as, SECRET, 300)}` } });
    const frames: Record<string, unknown>[] = [];
    ws.on("message", (raw) => { for (const line of String(raw).split("\n")) if (line.trim()) frames.push(JSON.parse(line)); });
    await new Promise<void>((resolve, reject) => { ws.once("open", () => resolve()); ws.once("error", reject); });
    const frame = { type: "outbound", requestId: `req_${exchanges.length}`, action };
    ws.send(JSON.stringify(frame) + "\n");
    const deadline = Date.now() + 3000;
    while (!frames.some((f) => f.type === "outbound_result")) {
      if (Date.now() > deadline) throw new Error("no outbound_result");
      await new Promise((r) => setTimeout(r, 10));
    }
    ws.close();
    const reply = frames.find((f) => f.type === "outbound_result")!;
    exchanges.push({ as, frame, reply });
    return reply.result as Record<string, unknown>;
  }
  const OPS = (chat: string): Array<[string, Record<string, unknown>]> => [
    ["send", { op: "send", chat_id: chat, content: "hello" }],
    ["edit", { op: "edit", chat_id: chat, message_id: "42", content: "revised" }],
    ["typing", { op: "typing", chat_id: chat }],
    ["get_chat_info", { op: "get_chat_info", chat_id: chat }],
  ];

  test("outbound to the room: the room's own gateway is refused PLATFORM_UNAVAILABLE for every op, and neither Telegram nor WhatsApp is called", async () => {
    for (const [name, action] of OPS(roomChat)) {
      const before = [telegramCalls.length, whatsappCalls.length];
      assert.deepEqual(await ask(OWN, action), { success: false, error: "PLATFORM_UNAVAILABLE" }, name);
      assert.deepEqual([telegramCalls.length, whatsappCalls.length], before, `${name}: no transport was called`);
    }
    assert.deepEqual(telegramCalls, []);
    assert.deepEqual(whatsappCalls, []);
    assert.ok(logs.some((l) => l.includes("relay.outbound_platform_unavailable") && l.includes('"platform":"web"')));
    assert.ok(!logs.join("\n").includes(roomChat), "the room's id is never logged raw");
  });

  test("outbound to the room: scope holds as for any chat - another gateway, the interviewer and another trip's room are CHAT_NOT_IN_SCOPE, and nothing is called", async () => {
    for (const as of [OTHER, "kinerary-interviewer", "gw_x"]) {
      for (const [name, action] of OPS(roomChat)) {
        assert.deepEqual(await ask(as, action), { success: false, error: CHAT_NOT_IN_SCOPE }, `${as} ${name}`);
      }
    }
    for (const [name, action] of OPS(japanRoomChat)) assert.deepEqual(await ask(OWN, action), { success: false, error: CHAT_NOT_IN_SCOPE }, `own gateway into another trip's room: ${name}`);
    for (const [name, action] of OPS(roomId())) assert.deepEqual(await ask(OWN, action), { success: false, error: CHAT_NOT_IN_SCOPE }, `an unbound room id: ${name}`);
    assert.deepEqual([telegramCalls, whatsappCalls], [[], []]);
  });

  test("outbound: the same connector still sends to the trip's Telegram group, and the room's presence changes nothing there", async () => {
    const result = await ask(OWN, { op: "send", chat_id: tgGroup, content: "hi" });
    assert.equal(result.success, true);
    assert.deepEqual(telegramCalls, [`send:${tgGroup}`]);
    telegramCalls.length = 0;
  });

  test("outbound: a room id on a Telegram row, and a Telegram id on a room row, are refused platform_mismatch (no transport)", async () => {
    const forged = (route: ScopeRoute) => new RelayConnector({
      gatewaySecrets: [SECRET], telegram: new RecordingTelegram(), port: 0, log: (l) => logs.push(l),
      resolveRoute: async () => route,
    });
    const cases: Array<[string, string, ScopeRoute]> = [
      ["room id, telegram row", roomChat, { kind: "companion", tripId: "t", hermesProfile: OWN, assistantNames: [], platform: "telegram" }],
      ["telegram id, web row", tgGroup, { kind: "companion", tripId: "t", hermesProfile: OWN, assistantNames: [], platform: "web" }],
      ["room id, whatsapp row", roomChat, { kind: "companion", tripId: "t", hermesProfile: OWN, assistantNames: [], platform: "whatsapp" }],
    ];
    for (const [name, chat, route] of cases) {
      const c = forged(route);
      await c.listen();
      const saved = connector;
      connector = c;
      try {
        assert.deepEqual(await ask(OWN, { op: "send", chat_id: chat, content: "x" }), { success: false, error: CHAT_NOT_IN_SCOPE }, name);
      } finally {
        connector = saved;
        await c.close();
      }
    }
    assert.deepEqual(telegramCalls, []);
    assert.ok(logs.some((l) => l.includes("platform_mismatch")));
  });
});
