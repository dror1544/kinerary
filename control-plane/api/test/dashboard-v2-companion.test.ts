/**
 * The Companion tile's two routes (docs/specs/sprint-9/x-dashboard-user-pages.md, S5a: AC-17, AC-18; decisions D3, D4, D7, D11).
 *
 *   GET /v1/trips/:id/companion  -> { name, names, level: 1|2|3|"mixed"|null, effectiveLevel, groups, platforms, renamePolicy }
 *   PUT /v1/trips/:id/companion  { name?, level?, renamePolicy? } -> the same shape
 *
 * `renamePolicy` ("organizers" | "everyone", Dror 2026-12-01) is who may rename the companion with `/name`; the same gate as the name and
 * the level (the owner on a full session), validated with them before anything is written.
 *
 * Gates (each one a test below): GET is the S2 cover gate (an owner or an organizer with dashboard access, a full or a Telegram-minted
 * session, the trip switch `dashboard_v2` on, else 404 before anything); PUT is #690's gate (the OWNER on a full session, rate-limited)
 * plus the switch. A rename writes through assistant-names.ts, the home `/name` and the companion's tool use; the level goes through
 * `setGroupProactiveLevel`, the function `/proactive` uses. Every response that matters to the boundary review is an `EVIDENCE` line.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { setAssistantNames } from "../src/assistant-names.js";
import { dispatchUpdate, OutageNoticeLimiter } from "../src/relay/dispatch.js";
import type { TelegramUpdate } from "../src/relay/normalize.js";
import { resolveChatRoute, setGroupProactiveLevel } from "../src/chat-router.js";
import { validateArchitectureProfile } from "../src/config.js";
import { setFeatureSwitch } from "../src/feature-switches.js";
import { digestTelegramId } from "../src/identity.js";
import { sha256, type PortalDependencies } from "../src/portal.js";
import { PORTAL_SCOPE_POLICY } from "../src/portal-scope.js";
import { isAddressedToAssistant } from "../src/relay/addressing.js";
import { companionGate, type GateDeps, type InboundTurn } from "../src/relay/companion-gate.js";
import type { GroupJudge, JudgeOutcome } from "../src/relay/group-judge.js";
import type { WireMessageEvent } from "../src/relay/protocol.js";
import { conversationMark } from "../src/relay/stay-silent.js";
import { TEST_BOT_TOKEN, launchFields, signedInitData } from "./support/mini-app-init-data.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { freshDatabase, mkMember, mkTrip, mkUser, openBinding, uid, waGroupId, waSender } from "./support/whatsapp-fixture.js";

const SKIP = !testDatabaseUrl();
const ORIGIN = "http://portal.example.test";
const hex = () => randomBytes(8).toString("hex");

const profile = validateArchitectureProfile({
  version: 1, environment: "test", public_api: { bind_host: "127.0.0.1", port: 4310 },
  worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: 4311 },
  database: { connection_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
  adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" },
  test_resources: { enabled: false },
});

describe("dashboard_v2: the companion's name and group level", { skip: SKIP }, () => {
  let pool: pg.Pool;
  const logLines: string[] = [];
  const makeApp = () => buildApp(profile, {
    portal: {
      db: pool, runtimeAccounts: { participantExists: async () => true, provisionParticipant: async () => {} },
      publicOrigin: ORIGIN, runtimeOrigin: "http://runtime.example.test", runtimeExchangeKey: "exchange-key",
      runtimeUpstreamHostSuffixes: ["internal"], telegramBotUsername: "kinerary_bot", sessionTtlSeconds: 3600,
      enrollmentTtlSeconds: 3600, approvalTtlSeconds: 3600, emailAuthLog: (line: string) => { logLines.push(line); },
      telegramMiniApp: { botToken: TEST_BOT_TOKEN, maxAgeSeconds: 300, enabled: () => true },
    } as PortalDependencies,
  });
  let app: ReturnType<typeof makeApp>;
  before(async () => { pool = await freshDatabase(); app = makeApp(); });
  after(async () => { await app.close(); await pool.end(); });

  type Sess = { cookie: string; csrf: string };
  async function fullSession(userId: string): Promise<Sess> {
    const raw = `sess-${hex()}`, csrf = `csrf-${hex()}`;
    await pool.query(
      "INSERT INTO control_plane.web_sessions(id,user_id,token_digest,csrf_digest,expires_at) VALUES ($1,$2,$3,$4,now() + interval '1 hour')",
      [uid("wsess"), userId, sha256(raw), sha256(csrf)]);
    return { cookie: `kit_session=${raw}; kit_csrf=${csrf}`, csrf };
  }
  async function telegramSession(userId: string, tripId: string): Promise<Sess> {
    const telegramId = 8_000_000_000 + Math.floor(Math.random() * 1_000_000_000);
    await pool.query(
      "INSERT INTO control_plane.telegram_organizer_trip_links(id,user_id,trip_id,telegram_subject_digest,verified_via) VALUES ($1,$2,$3,$4,'enrollment_redemption')",
      [`otl_${randomBytes(16).toString("hex")}`, userId, tripId, digestTelegramId(String(telegramId))]);
    const initData = signedInitData(launchFields(telegramId, Date.now(), { query_id: `AA${hex()}`, start_param: tripId }));
    const response = await app.inject({ method: "POST", url: "/v1/auth/telegram-mini-app", headers: { "content-type": "application/json", origin: ORIGIN }, payload: JSON.stringify({ initData }) });
    assert.equal(response.statusCode, 200, response.body);
    const cookies = ([] as string[]).concat(response.headers["set-cookie"] as string[]);
    const pick = (name: string) => decodeURIComponent(cookies.find((c) => c.startsWith(`${name}=`))!.split(";")[0]!.slice(name.length + 1));
    return { cookie: `kit_session=${pick("kit_session")}; kit_csrf=${pick("kit_csrf")}`, csrf: pick("kit_csrf") };
  }
  // The request each response answered, so an EVIDENCE line is a request/response PAIR (the session cookie and CSRF token are never printed).
  const asked = new WeakMap<object, string>();
  const call = async (session: Sess | null, method: string, url: string, payload?: unknown) => {
    const r = await app.inject({
      method: method as "GET", url,
      headers: { ...(session ? { cookie: session.cookie, "x-csrf-token": session.csrf } : {}), origin: ORIGIN, ...(payload !== undefined ? { "content-type": "application/json" } : {}) },
      ...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}),
    });
    asked.set(r, `${method} ${url}${session ? "" : " (no session)"}${payload !== undefined ? ` ${JSON.stringify(payload)}` : ""}`);
    return r;
  };
  const evidence = (label: string, r: { statusCode: number; headers: Record<string, unknown>; body: string }) =>
    console.log(`EVIDENCE ${label}: REQUEST ${asked.get(r) ?? "?"} -> HTTP ${r.statusCode} cache-control=${String(r.headers["cache-control"])} body=${r.body}`);
  const notFound = (r: { statusCode: number; body: string }) => { assert.equal(r.statusCode, 404, r.body); assert.deepEqual(JSON.parse(r.body), { error: "NOT_FOUND" }); };
  const groupChat = () => `-100${Math.floor(1e9 + Math.random() * 8e9)}`;
  const setSwitch = async (tripId: string, enabled: boolean) => {
    const result = await setFeatureSwitch(pool, { switch: "dashboard_v2", enabled, scope: "trip", trip: tripId, live: true, by: "test" });
    if (!result.ok) throw new Error(`could not set the switch: ${JSON.stringify(result)}`);
  };
  const levelsOf = async (tripId: string) => Object.fromEntries((await pool.query<{ chat_id: string; proactive_level: number; closed_at: Date | null }>(
    "SELECT chat_id, proactive_level, closed_at FROM control_plane.telegram_chat_bindings WHERE trip_id = $1 ORDER BY created_at, id", [tripId]))
    .rows.map((row) => [row.chat_id, row.closed_at ? `closed:${row.proactive_level}` : row.proactive_level]));
  const tripRow = async (tripId: string) => (await pool.query<{ assistant_names: string[] | null; companion_intro: unknown; companion_rename_policy: string }>(
    "SELECT assistant_names, companion_intro, companion_rename_policy FROM control_plane.trips WHERE id = $1", [tripId])).rows[0]!;

  /** A trip with the switch on, an owner, an organizer with dashboard access, a secondary organizer, members, another trip with its owner. */
  const fixture = async (opts: { switchOn?: boolean; names?: string[] } = {}) => {
    const tripId = await mkTrip(pool, { title: "Alsace" });
    await pool.query("UPDATE control_plane.trips SET assistant_names = $2::text[], companion_intro = $3::jsonb WHERE id = $1",
      [tripId, opts.names ?? ["Lumi", "לומי"], JSON.stringify({ assistant_name: (opts.names ?? ["Lumi"])[0], language: "en" })]);
    const ownerId = await mkUser(pool, "Dana Owner"); await mkMember(pool, tripId, ownerId, "owner");
    const organizerId = await mkUser(pool, "Olive Organizer"); await mkMember(pool, tripId, organizerId, "organizer");
    const secondaryId = await mkUser(pool, "Sec Organizer"); await mkMember(pool, tripId, secondaryId, "organizer");
    await pool.query("UPDATE control_plane.trip_memberships SET dashboard_access = false WHERE trip_id = $1 AND user_id = $2", [tripId, secondaryId]);
    const memberId = await mkUser(pool, "Noa Member"); await mkMember(pool, tripId, memberId, "member");
    const accessMemberId = await mkUser(pool, "Gal Member With Access"); await mkMember(pool, tripId, accessMemberId, "member");
    await pool.query("UPDATE control_plane.trip_memberships SET dashboard_access = true WHERE trip_id = $1 AND user_id = $2", [tripId, accessMemberId]);
    const otherTrip = await mkTrip(pool, { title: "Elsewhere" });
    const otherOwnerId = await mkUser(pool, "Other Owner"); await mkMember(pool, otherTrip, otherOwnerId, "owner");
    if (opts.switchOn !== false) await setSwitch(tripId, true);
    return {
      tripId, ownerId, otherTrip,
      owner: await fullSession(ownerId), organizer: await fullSession(organizerId), secondary: await fullSession(secondaryId),
      member: await fullSession(memberId), accessMember: await fullSession(accessMemberId), otherOwner: await fullSession(otherOwnerId),
    };
  };
  const url = (tripId: string) => `/v1/trips/${tripId}/companion`;
  // `status` (x-dashboard-people-and-status P1) is read from other tables and has its own test file (dashboard-v2-companion-status.test.ts).
  const withoutStatus = ({ status: _status, ...settings }: Record<string, unknown>) => settings;

  test("the policy rows: reading is a 'trip' route (a Telegram-minted session may read), writing is 'account' (it may not)", () => {
    assert.equal(PORTAL_SCOPE_POLICY["GET /v1/trips/:id/companion"], "trip");
    assert.equal(PORTAL_SCOPE_POLICY["PUT /v1/trips/:id/companion"], "account");
  });

  test("owner GET: the first name, the list, no groups yet; PUT with a name renames, answers the same shape, no-store", async () => {
    const f = await fixture();
    const got = await call(f.owner, "GET", url(f.tripId));
    evidence("owner GET (no groups)", got);
    assert.equal(got.statusCode, 200);
    assert.equal(got.headers["cache-control"], "private, no-store");
    assert.deepEqual(withoutStatus(got.json()), { name: "Lumi", names: ["Lumi", "לומי"], level: null, effectiveLevel: null, groups: 0, platforms: { telegram: 0, whatsapp: 0 }, renamePolicy: "organizers" });
    const put = await call(f.owner, "PUT", url(f.tripId), { name: "Solo / סולו" });
    evidence("owner PUT name", put);
    assert.equal(put.statusCode, 200);
    assert.equal(put.headers["cache-control"], "private, no-store");
    assert.deepEqual(withoutStatus(put.json()), { name: "Solo", names: ["Solo", "סולו"], level: null, effectiveLevel: null, groups: 0, platforms: { telegram: 0, whatsapp: 0 }, renamePolicy: "organizers" });
    assert.deepEqual((await tripRow(f.tripId)).assistant_names, ["Solo", "סולו"]);
  });

  test("AC-18: the level set on the dashboard reaches every open Telegram group of THIS trip and nothing else; /proactive 2 in one group changes that group only", async () => {
    const f = await fixture();
    const [a, b, c] = [groupChat(), groupChat(), groupChat()] as [string, string, string];
    await openBinding(pool, { tripId: f.tripId, chatId: a });
    await openBinding(pool, { tripId: f.tripId, chatId: b });
    const closed = groupChat();
    await openBinding(pool, { tripId: f.tripId, chatId: closed });
    await pool.query("UPDATE control_plane.telegram_chat_bindings SET closed_at = now(), closed_reason = 'test' WHERE chat_id = $1", [closed]);
    await openBinding(pool, { tripId: f.otherTrip, chatId: c });
    // The owner's own private chat, a WhatsApp one-to-one chat and a web chat on the SAME trip are not groups: untouched.
    // (WhatsApp GROUPS follow the level too since S5a2: the next test.)
    const dm = "7123456789", wa = waSender().chatId;
    await openBinding(pool, { tripId: f.tripId, chatId: dm });
    await openBinding(pool, { tripId: f.tripId, chatId: wa, platform: "whatsapp" });

    const before = await call(f.owner, "GET", url(f.tripId));
    evidence("owner GET (two groups, both at the default)", before);
    assert.deepEqual(withoutStatus(before.json()), { name: "Lumi", names: ["Lumi", "לומי"], level: 3, effectiveLevel: 3, groups: 2, platforms: { telegram: 2, whatsapp: 0 }, renamePolicy: "organizers" });

    const put = await call(f.owner, "PUT", url(f.tripId), { level: 1 });
    evidence("owner PUT level 1", put);
    assert.equal(put.statusCode, 200);
    assert.deepEqual(withoutStatus(put.json()), { name: "Lumi", names: ["Lumi", "לומי"], level: 1, effectiveLevel: 1, groups: 2, platforms: { telegram: 2, whatsapp: 0 }, renamePolicy: "organizers" });
    assert.deepEqual(await levelsOf(f.tripId), { [a]: 1, [b]: 1, [closed]: "closed:3", [dm]: 3, [wa]: 3 });
    assert.deepEqual(await levelsOf(f.otherTrip), { [c]: 3 }, "another trip's group is untouched");

    // The existing /proactive write still moves one group alone, and the panel then reads "mixed".
    assert.equal(await setGroupProactiveLevel(pool, a, 2, f.tripId), 1);
    assert.deepEqual(await levelsOf(f.tripId), { [a]: 2, [b]: 1, [closed]: "closed:3", [dm]: 3, [wa]: 3 });
    const mixed = await call(f.owner, "GET", url(f.tripId));
    evidence("owner GET after /proactive 2 in one group", mixed);
    assert.deepEqual(withoutStatus(mixed.json()), { name: "Lumi", names: ["Lumi", "לומי"], level: "mixed", effectiveLevel: "mixed", groups: 2, platforms: { telegram: 2, whatsapp: 0 }, renamePolicy: "organizers" });

    // A second dashboard write evens them out again.
    const again = await call(f.owner, "PUT", url(f.tripId), { level: 2 });
    assert.deepEqual(again.json().level, 2);
    assert.deepEqual(await levelsOf(f.tripId), { [a]: 2, [b]: 2, [closed]: "closed:3", [dm]: 3, [wa]: 3 });
  });

  /**
   * The Alsace-shaped trip (S5a2): one Telegram group, two WhatsApp groups (all at the default 3), a Telegram DM, a WhatsApp one-to-one
   * chat, a web room, one CLOSED group per platform, and a second trip with a group of each platform.
   */
  const alsace = async () => {
    const f = await fixture();
    const g = {
      tg: groupChat(), wa1: waGroupId(), wa2: waGroupId(), tgDm: String(7_000_000_000 + Math.floor(Math.random() * 1_000_000_000)), waDm: waSender().chatId, web: `web_${randomBytes(16).toString("hex")}@r`,
      tgClosed: groupChat(), waClosed: waGroupId(), otherTg: groupChat(), otherWa: waGroupId(),
    };
    await openBinding(pool, { tripId: f.tripId, chatId: g.tg, title: "Family chat" });
    await openBinding(pool, { tripId: f.tripId, chatId: g.wa1, platform: "whatsapp", title: "Alsace 1" });
    await openBinding(pool, { tripId: f.tripId, chatId: g.wa2, platform: "whatsapp", title: "Alsace 2" });
    await openBinding(pool, { tripId: f.tripId, chatId: g.tgDm });
    await openBinding(pool, { tripId: f.tripId, chatId: g.waDm, platform: "whatsapp" });
    await openBinding(pool, { tripId: f.tripId, chatId: g.web, platform: "web", transportAddress: null });
    await openBinding(pool, { tripId: f.tripId, chatId: g.tgClosed });
    await openBinding(pool, { tripId: f.tripId, chatId: g.waClosed, platform: "whatsapp" });
    await pool.query("UPDATE control_plane.telegram_chat_bindings SET closed_at = now(), closed_reason = 'test', transport_address = NULL WHERE chat_id = ANY($1::text[])", [[g.tgClosed, g.waClosed]]);
    await openBinding(pool, { tripId: f.otherTrip, chatId: g.otherTg });
    await openBinding(pool, { tripId: f.otherTrip, chatId: g.otherWa, platform: "whatsapp" });
    return { f, g };
  };

  test("S5a2: the level reaches every OPEN group of the trip, Telegram AND WhatsApp, and never a DM, a one-to-one chat, a web room, a closed group or another trip", async () => {
    const { f, g } = await alsace();
    const before = await call(f.owner, "GET", url(f.tripId));
    evidence("owner GET (Alsace-shaped: 1 Telegram + 2 WhatsApp groups)", before);
    assert.deepEqual(withoutStatus(before.json()), { name: "Lumi", names: ["Lumi", "לומי"], level: 3, effectiveLevel: 3, groups: 3, platforms: { telegram: 1, whatsapp: 2 }, renamePolicy: "organizers" });

    const put = await call(f.owner, "PUT", url(f.tripId), { level: 1 });
    evidence("owner PUT level 1 (Alsace-shaped)", put);
    assert.equal(put.statusCode, 200);
    assert.deepEqual(withoutStatus(put.json()), { name: "Lumi", names: ["Lumi", "לומי"], level: 1, effectiveLevel: 1, groups: 3, platforms: { telegram: 1, whatsapp: 2 }, renamePolicy: "organizers" });
    assert.deepEqual(await levelsOf(f.tripId), {
      [g.tg]: 1, [g.wa1]: 1, [g.wa2]: 1, [g.tgDm]: 3, [g.waDm]: 3, [g.web]: 3, [g.tgClosed]: "closed:3", [g.waClosed]: "closed:3",
    });
    assert.deepEqual(await levelsOf(f.otherTrip), { [g.otherTg]: 3, [g.otherWa]: 3 }, "another trip's groups, of both apps, are untouched");

    // Each app's group moved by the existing per-group write is "mixed" in the panel; a dashboard write evens them all out again.
    assert.equal(await setGroupProactiveLevel(pool, g.wa2, 2, f.tripId), 1);
    const mixed = await call(f.owner, "GET", url(f.tripId));
    evidence("owner GET after one WhatsApp group moved by the per-group write", mixed);
    assert.deepEqual(withoutStatus(mixed.json()), { name: "Lumi", names: ["Lumi", "לומי"], level: "mixed", effectiveLevel: "mixed", groups: 3, platforms: { telegram: 1, whatsapp: 2 }, renamePolicy: "organizers" });
    await call(f.owner, "PUT", url(f.tripId), { level: 2 });
    assert.deepEqual(Object.values(await levelsOf(f.tripId)).slice(0, 3), [2, 2, 2]);
  });

  test("S5a2: a trip with WhatsApp groups only (no Telegram group) has a level to set, and 'no group' means neither app", async () => {
    const f = await fixture();
    const wa = waGroupId();
    await openBinding(pool, { tripId: f.tripId, chatId: wa, platform: "whatsapp" });
    await openBinding(pool, { tripId: f.tripId, chatId: waSender().chatId, platform: "whatsapp" });
    const put = await call(f.owner, "PUT", url(f.tripId), { level: 2 });
    evidence("owner PUT level 2 (one WhatsApp group, one WhatsApp one-to-one chat)", put);
    assert.equal(put.statusCode, 200);
    assert.deepEqual(withoutStatus(put.json()), { name: "Lumi", names: ["Lumi", "לומי"], level: 2, effectiveLevel: 2, groups: 1, platforms: { telegram: 0, whatsapp: 1 }, renamePolicy: "organizers" });
    // Only a one-to-one WhatsApp chat: not a group, so the same 409 as a trip with nothing.
    const g = await fixture();
    await openBinding(pool, { tripId: g.tripId, chatId: waSender().chatId, platform: "whatsapp" });
    const none = await call(g.owner, "PUT", url(g.tripId), { level: 2 });
    evidence("owner PUT level 2 (a WhatsApp one-to-one chat only)", none);
    assert.equal(none.statusCode, 409);
    assert.equal(none.json().error, "NO_GROUPS");
    assert.deepEqual((await call(g.owner, "GET", url(g.tripId))).json().platforms, { telegram: 0, whatsapp: 0 });
  });

  test("S5a2: reply capture off reads as level 1 for the WhatsApp groups too, and the level set stays what the organizer chose", async () => {
    const { f } = await alsace();
    await pool.query("UPDATE control_plane.trips SET companion_reply_capture_enabled = false WHERE id = $1", [f.tripId]);
    const got = await call(f.owner, "GET", url(f.tripId));
    evidence("owner GET, reply capture off, 1 Telegram + 2 WhatsApp groups", got);
    assert.deepEqual(withoutStatus(got.json()), { name: "Lumi", names: ["Lumi", "לומי"], level: 3, effectiveLevel: 1, groups: 3, platforms: { telegram: 1, whatsapp: 2 }, renamePolicy: "organizers" });
  });

  test("S5a2: a body that names another trip, a chat id, a platform or a list of groups changes nothing about WHICH groups move", async () => {
    const { f, g } = await alsace();
    const r = await call(f.owner, "PUT", url(f.tripId), {
      level: 1, tripId: f.otherTrip, trip_id: f.otherTrip, chatId: g.otherWa, chat_id: g.otherTg, chatIds: [g.otherTg, g.tgDm, g.waDm],
      platform: "whatsapp", platforms: { telegram: 0, whatsapp: 99 }, groups: [g.otherWa], bindingId: "tcb_x", kind: "person",
    });
    evidence("owner PUT level 1 with hostile fields in the body", r);
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.json().platforms, { telegram: 1, whatsapp: 2 });
    assert.equal(r.json().groups, 3);
    assert.deepEqual(await levelsOf(f.otherTrip), { [g.otherTg]: 3, [g.otherWa]: 3 });
    const own = await levelsOf(f.tripId);
    assert.deepEqual([own[g.tgDm], own[g.waDm], own[g.web]], [3, 3, 3], "no one-to-one chat or web room moved");
    assert.deepEqual([own[g.tg], own[g.wa1], own[g.wa2]], [1, 1, 1]);
  });

  // ── The relay-side check: the group gate itself, on the database the route wrote (no relay is booted) ──
  const YES: JudgeOutcome = { kind: "yes", confidence: 0.9, ms: 300, model: "fake/judge" };
  const scriptedJudge = (): GroupJudge & { calls: string[] } => {
    const calls: string[] = [];
    return { calls, model: () => "fake/judge", async judge(input) { calls.push(input.text); return YES; } };
  };
  /** An unaddressed message in a WhatsApp group, through `companionGate` the way the WhatsApp loop calls it (the alias as chat id, WhatsApp wording). */
  const unaddressedInWhatsAppGroup = async (chatId: string, judge: GroupJudge) => {
    const route = await resolveChatRoute(pool, chatId);
    assert.equal(route.kind, "companion");
    if (route.kind !== "companion") throw new Error("not a companion route");
    const turn: InboundTurn = {
      platform: "whatsapp", chatId, chatType: "group", rawChatType: "supergroup", chatName: null, senderId: `wa_${"3".repeat(32)}`, senderName: "Ann",
      text: "does anyone know the wifi password?", messageId: "9", isReplyToAssistant: false, attachment: null, repliedToAttachment: null,
    };
    const event: WireMessageEvent = {
      text: turn.text, message_type: "text", message_id: turn.messageId,
      source: { platform: "whatsapp", chat_id: chatId, chat_type: "group", chat_name: null, user_id: turn.senderId, user_name: "Ann", thread_id: null, chat_topic: null, profile: route.hermesProfile ?? "gw" },
    };
    const deps: GateDeps = {
      db: pool, log: () => {}, assistantHandle: "KinneryBot", resolvePerson: async () => null, outageNotices: { allow: () => true },
      companionPendingText: "still finishing", platformWording: "whatsapp", groupJudge: judge,
    };
    return companionGate(turn, { kind: "event", event, route: route as never }, deps);
  };

  test("S5a2: the level the dashboard sets is the level the relay's group gate acts on in a WhatsApp group: 1 no longer lets an unaddressed message in, 3 does", async () => {
    const { f, g } = await alsace();
    const put1 = await call(f.owner, "PUT", url(f.tripId), { level: 1 });
    assert.equal(put1.statusCode, 200);
    const quiet = scriptedJudge();
    const held = await unaddressedInWhatsAppGroup(g.wa1, quiet);
    assert.deepEqual(held, { kind: "drop", reason: "NOT_ADDRESSED" }, "level 1: an unaddressed message is not forwarded");
    assert.equal(quiet.calls.length, 0, "level 1: the judge is never even asked (so the drop is the level's doing, not a 'no')");

    const put2 = await call(f.owner, "PUT", url(f.tripId), { level: 2 });
    assert.equal(put2.statusCode, 200);
    const level2 = scriptedJudge();
    assert.deepEqual(await unaddressedInWhatsAppGroup(g.wa2, level2), { kind: "drop", reason: "NOT_ADDRESSED" });
    assert.equal(level2.calls.length, 0, "level 2: no judge either");

    const put3 = await call(f.owner, "PUT", url(f.tripId), { level: 3 });
    assert.equal(put3.statusCode, 200);
    const joins = scriptedJudge();
    const let3 = await unaddressedInWhatsAppGroup(g.wa1, joins);
    assert.equal(let3.kind, "to_gateway", "level 3: the judge said yes, so it is forwarded");
    assert.equal((let3 as { event: WireMessageEvent }).event.text.includes(conversationMark()), true);
    assert.equal(joins.calls.length, 1, "level 3: the judge was asked once");
  });

  test("a level change is logged once per group that moved, the way /proactive logs it: no chat id, a repeat of the current level is silent", async () => {
    const f = await fixture();
    await openBinding(pool, { tripId: f.tripId, chatId: groupChat() });
    await openBinding(pool, { tripId: f.tripId, chatId: groupChat() });
    logLines.length = 0;
    await call(f.owner, "PUT", url(f.tripId), { level: 1 });
    const changed = logLines.map((line) => JSON.parse(line)).filter((line) => line.event === "trip_bot.proactive_changed");
    assert.equal(changed.length, 2);
    for (const line of changed) { assert.equal(line.proactive_level, 1); assert.equal(line.previous_level, 3); assert.equal(line.via, "dashboard"); }
    assert.ok(!logLines.join("\n").includes("-100"), "no chat id in the log");
    assert.ok(!logLines.join("\n").includes("wa_"), "no WhatsApp alias in the log");
    logLines.length = 0;
    await call(f.owner, "PUT", url(f.tripId), { level: 1 });
    assert.equal(logLines.map((line) => JSON.parse(line)).filter((line) => line.event === "trip_bot.proactive_changed").length, 0);
  });

  test("effectiveLevel: a trip with reply capture off acts at level 1 whatever is stored, and the response says so", async () => {
    const f = await fixture();
    await openBinding(pool, { tripId: f.tripId, chatId: groupChat() });
    await pool.query("UPDATE control_plane.trips SET companion_reply_capture_enabled = false WHERE id = $1", [f.tripId]);
    const got = await call(f.owner, "GET", url(f.tripId));
    evidence("owner GET, reply capture off", got);
    assert.deepEqual(withoutStatus(got.json()), { name: "Lumi", names: ["Lumi", "לומי"], level: 3, effectiveLevel: 1, groups: 1, platforms: { telegram: 1, whatsapp: 0 }, renamePolicy: "organizers" });
    const put = await call(f.owner, "PUT", url(f.tripId), { level: 2 });
    assert.deepEqual(withoutStatus(put.json()), { name: "Lumi", names: ["Lumi", "לומי"], level: 2, effectiveLevel: 1, groups: 1, platforms: { telegram: 1, whatsapp: 0 }, renamePolicy: "organizers" });
    // Groups that differ, with capture off: what was set is "mixed", what the companion does is level 1 in all of them.
    const second = groupChat();
    await openBinding(pool, { tripId: f.tripId, chatId: second });
    await setGroupProactiveLevel(pool, second, 3, f.tripId);
    const mixedOff = await call(f.owner, "GET", url(f.tripId));
    evidence("owner GET, two groups set differently, reply capture off", mixedOff);
    assert.deepEqual(withoutStatus(mixedOff.json()), { name: "Lumi", names: ["Lumi", "לומי"], level: "mixed", effectiveLevel: 1, groups: 2, platforms: { telegram: 2, whatsapp: 0 }, renamePolicy: "organizers" });
    await pool.query("UPDATE control_plane.trips SET companion_reply_capture_enabled = true WHERE id = $1", [f.tripId]);
    assert.equal((await call(f.owner, "GET", url(f.tripId))).json().effectiveLevel, "mixed");
  });

  test("AC-17: a rename through the route is the same write /name makes, and the next group message using the new name (not the old) is addressed", async () => {
    const f = await fixture({ names: ["Lumi"] });
    const chat = groupChat();
    await openBinding(pool, { tripId: f.tripId, chatId: chat });
    const addressed = async (text: string) => {
      const route = await resolveChatRoute(pool, chat);
      assert.equal(route.kind, "companion");
      return isAddressedToAssistant({ chatType: "group", text, assistantNames: route.kind === "companion" ? route.assistantNames : [] });
    };
    assert.equal(await addressed("Lumi, what is the plan?"), true);
    assert.equal(await addressed("Solo, what is the plan?"), false);

    const put = await call(f.owner, "PUT", url(f.tripId), { name: "Solo" });
    assert.equal(put.statusCode, 200);
    assert.equal(await addressed("Solo, what is the plan?"), true, "the new name is heard from the very next message, no restart");
    assert.equal(await addressed("Lumi, what is the plan?"), false, "a rename REPLACES the list: the old name no longer wakes it");
    const viaRoute = await tripRow(f.tripId);
    assert.deepEqual(viaRoute.assistant_names, ["Solo"]);
    assert.equal((viaRoute.companion_intro as { assistant_name: string }).assistant_name, "Solo", "the stored introduction moves with it");

    // The same single home /name and the companion's tool call: what they write is exactly what the route wrote.
    assert.deepEqual(await setAssistantNames(pool, f.tripId, ["Solo"]), ["Solo"]);
    const viaCommand = await tripRow(f.tripId);
    assert.deepEqual(viaCommand, viaRoute);
  });

  test("a rename sends the whole list: two names stay two names, a slash or a comma separates them, and a one-name save replaces both", async () => {
    const f = await fixture();
    assert.deepEqual((await call(f.owner, "PUT", url(f.tripId), { name: "Lumi / לומי" })).json().names, ["Lumi", "לומי"]);
    assert.deepEqual((await call(f.owner, "PUT", url(f.tripId), { name: "  Tal   Bot  " })).json().names, ["Tal Bot"]);
    assert.deepEqual((await tripRow(f.tripId)).assistant_names, ["Tal Bot"]);
  });

  test("who may read: the owner and an organizer with dashboard access (200); everyone else gets one 404 and no switch/trip detail leaks", async () => {
    const f = await fixture();
    for (const [label, session] of [["owner", f.owner], ["organizer with dashboard access", f.organizer]] as const) {
      const r = await call(session, "GET", url(f.tripId));
      evidence(`${label} GET`, r);
      assert.equal(r.statusCode, 200, label);
      assert.equal(r.json().name, "Lumi");
    }
    for (const [label, session] of [
      ["secondary organizer (no dashboard access)", f.secondary], ["member", f.member], ["member with dashboard_access", f.accessMember], ["other trip's owner", f.otherOwner],
    ] as const) {
      const r = await call(session, "GET", url(f.tripId));
      evidence(`${label} GET`, r);
      notFound(r);
    }
    const none = await call(null, "GET", url(f.tripId));
    evidence("no session GET", none);
    assert.equal(none.statusCode, 401);
    const missing = await call(f.owner, "GET", url("trip_doesnotexist"));
    notFound(missing);
  });

  test("who may write: only the owner (200); an organizer with dashboard access, a secondary organizer, a member, a member with dashboard_access and another trip's owner get one 404 and NOTHING is written", async () => {
    const f = await fixture();
    await openBinding(pool, { tripId: f.tripId, chatId: groupChat() });
    const before = JSON.stringify([await tripRow(f.tripId), await levelsOf(f.tripId)]);
    for (const [label, session] of [
      ["organizer with dashboard access", f.organizer], ["secondary organizer", f.secondary], ["member", f.member],
      ["member with dashboard_access", f.accessMember], ["other trip's owner", f.otherOwner],
    ] as const) {
      const r = await call(session, "PUT", url(f.tripId), { name: "Hacked", level: 1 });
      evidence(`${label} PUT`, r);
      notFound(r);
    }
    // A caller who is not entitled learns nothing from a malformed body either: 404, not 400.
    notFound(await call(f.member, "PUT", url(f.tripId), { name: "x", level: 9 }));
    assert.equal(JSON.stringify([await tripRow(f.tripId), await levelsOf(f.tripId)]), before);
    const none = await call(null, "PUT", url(f.tripId), { level: 1 });
    evidence("no session PUT", none);
    assert.equal(none.statusCode, 401);
    assert.equal(JSON.stringify([await tripRow(f.tripId), await levelsOf(f.tripId)]), before);
  });

  test("a Telegram-minted session may READ the trip it is linked to, and a write is refused 403 ACCOUNT_SIGN_IN_REQUIRED with nothing written", async () => {
    const f = await fixture();
    await openBinding(pool, { tripId: f.tripId, chatId: groupChat() });
    const scoped = await telegramSession(f.ownerId, f.tripId);
    const got = await call(scoped, "GET", url(f.tripId));
    evidence("scoped Telegram session GET", got);
    assert.equal(got.statusCode, 200);
    assert.equal(got.json().name, "Lumi");
    const put = await call(scoped, "PUT", url(f.tripId), { name: "Hacked", level: 1 });
    evidence("scoped Telegram session PUT", put);
    assert.equal(put.statusCode, 403);
    assert.equal(put.json().error, "ACCOUNT_SIGN_IN_REQUIRED");
    assert.deepEqual((await tripRow(f.tripId)).assistant_names, ["Lumi", "לומי"]);
    assert.equal((await call(f.owner, "GET", url(f.tripId))).json().level, 3);
  });

  test("the switch off: 404 before anything for the owner, on read and on write, and no write happens", async () => {
    const f = await fixture({ switchOn: false });
    await openBinding(pool, { tripId: f.tripId, chatId: groupChat() });
    notFound(await call(f.owner, "GET", url(f.tripId)));
    const put = await call(f.owner, "PUT", url(f.tripId), { name: "Solo", level: 1 });
    evidence("owner PUT, switch off", put);
    notFound(put);
    assert.deepEqual((await tripRow(f.tripId)).assistant_names, ["Lumi", "לומי"]);
    assert.deepEqual(Object.values(await levelsOf(f.tripId)), [3]);
    // Switched on for THIS trip only: another trip with the switch off stays dark.
    await setSwitch(f.otherTrip, false);
    notFound(await call(f.otherOwner, "GET", url(f.otherTrip)));
  });

  // One fixture per attempt: the route admits ten writes a minute per user (tested last), so a loop of refusals gets a fresh owner each time.
  const refusedWrite = async (payload: unknown) => {
    const f = await fixture();
    await openBinding(pool, { tripId: f.tripId, chatId: groupChat() });
    const before = JSON.stringify([await tripRow(f.tripId), await levelsOf(f.tripId)]);
    const r = await call(f.owner, "PUT", url(f.tripId), payload);
    assert.equal(JSON.stringify([await tripRow(f.tripId), await levelsOf(f.tripId)]), before, `nothing written for ${JSON.stringify(payload)}`);
    return r;
  };

  test("an invalid name is one fixed 400 sentence and NOTHING is written (the valid level beside it is not applied either)", async () => {
    const cases: Array<[string, unknown]> = [
      ["too short", "a"], ["too long", "x".repeat(41)], ["more than three names", "A1 / B2 / C3 / D4"], ["empty", "   "],
      ["only separators", " / , / "], ["an @handle", "@kinerary_bot"], ["markup", "<b>Tal</b>"], ["a line break", "Tal\nBot"],
      ["a control character", "Tal\u0007Bot"], ["a bidi override", "Lumi\u202eimuL"], ["a bidi isolate", "Lu\u2066mi"], ["a zero-width space", "Lu\u200bmi"],
      ["not a string", 42], ["a list", ["Lumi"]], ["null", null],
    ];
    for (const [label, name] of cases) {
      const r = await refusedWrite({ name, level: 1 });
      evidence(`PUT name ${label}`, r);
      assert.equal(r.statusCode, 400, `${label}: ${r.body}`);
      assert.equal(r.json().error, "INVALID_COMPANION_NAME", label);
      assert.match(r.json().message, /^[A-Z][^\n]+\.$/, `${label}: one plain sentence`);
      assert.deepEqual(Object.keys(r.json()).sort(), ["error", "message"]);
    }
    const f = await fixture();
    // exactly three names, at the limit, are fine; Hebrew, a hyphen, an apostrophe and a dot are ordinary names
    assert.equal((await call(f.owner, "PUT", url(f.tripId), { name: "Ab / Cd / Ef" })).statusCode, 200);
    assert.equal((await call(f.owner, "PUT", url(f.tripId), { name: "לומי-בוט / O'Lumi / Mr. Lu" })).statusCode, 200);
  });

  test("an invalid level is a 400 and nothing is written; a request with neither field, or no groups for a level, is refused with a sentence", async () => {
    for (const level of [0, 4, -1, 1.5, "2", "high", null, true, [], {}]) {
      const r = await refusedWrite({ name: "Solo", level });
      assert.equal(r.statusCode, 400, `${JSON.stringify(level)}: ${r.body}`);
      assert.equal(r.json().error, "INVALID_COMPANION_LEVEL");
    }
    evidence("PUT level 4", await refusedWrite({ level: 4 }));
    const empty = await refusedWrite({});
    assert.equal(empty.statusCode, 400);
    assert.equal(empty.json().error, "INVALID_REQUEST");
    assert.equal((await refusedWrite([1])).statusCode, 400);
    // No group yet: a level has nothing to apply to, and the answer says so rather than doing nothing.
    const f = await fixture();
    const before = JSON.stringify([await tripRow(f.tripId), await levelsOf(f.tripId)]);
    const none = await call(f.owner, "PUT", url(f.tripId), { name: "Solo", level: 2 });
    evidence("PUT level with no groups", none);
    assert.equal(none.statusCode, 409);
    assert.equal(none.json().error, "NO_GROUPS");
    assert.match(none.json().message, /group/i);
    assert.equal(JSON.stringify([await tripRow(f.tripId), await levelsOf(f.tripId)]), before, "and the name beside it was not written either");
  });

  test("no response body ever carries a chat id, a WhatsApp alias or address, a group title, a user id or a number", async () => {
    const f = await fixture();
    const chat = groupChat(), wa = waGroupId(), waAddress = "120363041000001@g.us";
    await openBinding(pool, { tripId: f.tripId, chatId: chat, title: "The Cohen family trip" });
    await openBinding(pool, { tripId: f.tripId, chatId: wa, platform: "whatsapp", title: "Cohen WhatsApp group", transportAddress: waAddress });
    const bodies = [
      (await call(f.owner, "GET", url(f.tripId))).body,
      (await call(f.owner, "PUT", url(f.tripId), { level: 2, name: "Solo" })).body,
      (await call(f.owner, "PUT", url(f.tripId), { name: "@" })).body,
      (await call(f.organizer, "GET", url(f.tripId))).body,
    ].join("\n");
    for (const forbidden of [chat, chat.slice(1), wa, wa.slice(3, 20), waAddress, "120363041000001", "g.us", "wa_", "@g", "@p", "Cohen", f.ownerId, f.tripId, "binding"]) {
      assert.ok(!bodies.includes(forbidden), `${forbidden} must not be in a body`);
    }
    const first = JSON.parse(bodies.split("\n")[0]!);
    assert.deepEqual(Object.keys(first).sort(), ["effectiveLevel", "groups", "level", "name", "names", "platforms", "renamePolicy", "status"]);
    assert.deepEqual(Object.keys(first.platforms).sort(), ["telegram", "whatsapp"]);
    assert.deepEqual(first.platforms, { telegram: 1, whatsapp: 1 });
    assert.equal(first.groups, 2);
  });


  // ── Who may rename the companion (2026-12-01): `renamePolicy` ─────────────────────────────────────────────────────────────────────────
  const policyOf = async (tripId: string) => (await tripRow(tripId)).companion_rename_policy;
  const telegramMessage = (from: number | null, chat: string, text: string, id: number): TelegramUpdate => ({
    update_id: id,
    message: { message_id: id, ...(from === null ? {} : { from: { id: from, first_name: "Sender" } }), chat: { id: chat, type: "supergroup" }, text },
  }) as TelegramUpdate;
  const slashName = async (chat: string, from: number, text: string) =>
    dispatchUpdate(pool, telegramMessage(from, chat, text, Math.floor(Math.random() * 1e6)), undefined, undefined, {}, { renameRefusals: new OutageNoticeLimiter() });
  const POLICY_SENTENCE = "Choose who may rename the companion: organizers only, or everyone.";

  test("renamePolicy: GET shows 'organizers' by default; the owner sets 'everyone' alone, and the answer is read back; a body with no groups needs none", async () => {
    const f = await fixture();
    const got = await call(f.owner, "GET", url(f.tripId));
    evidence("owner GET (policy default)", got);
    assert.equal(got.json().renamePolicy, "organizers");
    const put = await call(f.owner, "PUT", url(f.tripId), { renamePolicy: "everyone" });
    evidence("owner PUT renamePolicy everyone", put);
    assert.equal(put.statusCode, 200, put.body);
    assert.equal(put.json().renamePolicy, "everyone");
    assert.deepEqual(put.json().names, ["Lumi", "לומי"], "the name is untouched by a policy-only body");
    assert.equal(await policyOf(f.tripId), "everyone");
    assert.equal((await call(f.organizer, "GET", url(f.tripId))).json().renamePolicy, "everyone", "an organizer with dashboard access sees it");
    const back = await call(f.owner, "PUT", url(f.tripId), { renamePolicy: "organizers" });
    assert.equal(back.json().renamePolicy, "organizers");
    assert.equal(await policyOf(f.tripId), "organizers");
  });

  test("renamePolicy together with a name and a level: all three apply, in one answer", async () => {
    const f = await fixture();
    await openBinding(pool, { tripId: f.tripId, chatId: groupChat() });
    const put = await call(f.owner, "PUT", url(f.tripId), { name: "Solo", level: 1, renamePolicy: "everyone" });
    evidence("owner PUT name+level+renamePolicy", put);
    assert.equal(put.statusCode, 200, put.body);
    assert.deepEqual(withoutStatus(put.json()), { name: "Solo", names: ["Solo"], level: 1, effectiveLevel: 1, groups: 1, platforms: { telegram: 1, whatsapp: 0 }, renamePolicy: "everyone" });
  });

  test("AC-5: the policy the owner sets is the one /name obeys: 'everyone' lets a non-organizer rename, setting it back refuses them", async () => {
    const f = await fixture();
    const chat = groupChat();
    await openBinding(pool, { tripId: f.tripId, chatId: chat });
    const stranger = 7_100_001;
    const refused = await slashName(chat, stranger, "/name Zed");
    assert.equal(refused.kind === "reply" && refused.reply.text, "Only an organizer can rename me.");
    assert.deepEqual((await tripRow(f.tripId)).assistant_names, ["Lumi", "לומי"]);

    assert.equal((await call(f.owner, "PUT", url(f.tripId), { renamePolicy: "everyone" })).statusCode, 200);
    const allowed = await slashName(chat, stranger, "/name Zed");
    console.log(`EVIDENCE /name Zed by a non-organizer after the owner set 'everyone' -> ${JSON.stringify(allowed)}`);
    assert.equal(allowed.kind === "reply" && /Zed/.test(allowed.reply.text), true);
    assert.deepEqual((await tripRow(f.tripId)).assistant_names, ["Zed"]);
    const invalid = await slashName(chat, stranger, "/name @nobody");
    assert.equal(invalid.kind === "reply" && /won't work/.test(invalid.reply.text), true, "the allow-list still applies");
    assert.deepEqual((await tripRow(f.tripId)).assistant_names, ["Zed"]);

    assert.equal((await call(f.owner, "PUT", url(f.tripId), { renamePolicy: "organizers" })).statusCode, 200);
    const refusedAgain = await slashName(chat, stranger, "/name Yan");
    console.log(`EVIDENCE /name Yan by a non-organizer after the owner set 'organizers' again -> ${JSON.stringify(refusedAgain)}`);
    assert.equal(refusedAgain.kind === "reply" && refusedAgain.reply.text, "Only an organizer can rename me.");
    assert.deepEqual((await tripRow(f.tripId)).assistant_names, ["Zed"]);
  });

  test("renamePolicy: only the trip's owner on a full session writes it; everyone else gets one 404 and NOTHING is written", async () => {
    const f = await fixture();
    const before = JSON.stringify(await tripRow(f.tripId));
    for (const [label, session] of [
      ["organizer with dashboard access", f.organizer], ["secondary organizer", f.secondary], ["member", f.member],
      ["member with dashboard_access", f.accessMember], ["other trip's owner", f.otherOwner],
    ] as const) {
      const r = await call(session, "PUT", url(f.tripId), { renamePolicy: "everyone" });
      evidence(`${label} PUT renamePolicy`, r);
      notFound(r);
    }
    notFound(await call(f.member, "PUT", url(f.tripId), { renamePolicy: "nonsense" }));
    assert.equal(JSON.stringify(await tripRow(f.tripId)), before);
    assert.equal((await call(null, "PUT", url(f.tripId), { renamePolicy: "everyone" })).statusCode, 401);
    assert.equal(JSON.stringify(await tripRow(f.tripId)), before);
  });

  test("renamePolicy: a Telegram-minted session may read it and is refused 403 ACCOUNT_SIGN_IN_REQUIRED on write; the switch off is 404 for the owner", async () => {
    const f = await fixture();
    const scoped = await telegramSession(f.ownerId, f.tripId);
    assert.equal((await call(scoped, "GET", url(f.tripId))).json().renamePolicy, "organizers");
    const put = await call(scoped, "PUT", url(f.tripId), { renamePolicy: "everyone" });
    evidence("scoped Telegram session PUT renamePolicy", put);
    assert.equal(put.statusCode, 403);
    assert.equal(put.json().error, "ACCOUNT_SIGN_IN_REQUIRED");
    assert.equal(await policyOf(f.tripId), "organizers");

    const dark = await fixture({ switchOn: false });
    const off = await call(dark.owner, "PUT", url(dark.tripId), { renamePolicy: "everyone" });
    evidence("owner PUT renamePolicy, switch off", off);
    notFound(off);
    notFound(await call(dark.owner, "GET", url(dark.tripId)));
    assert.equal(await policyOf(dark.tripId), "organizers");
  });

  test("renamePolicy: anything but the two literal strings is one fixed 400, and NOTHING beside it is written (a valid name, a valid level)", async () => {
    for (const bad of ["Everyone", "EVERYONE", "organizer", "anyone", "owner", "", " everyone", "everyone ", true, false, 1, 0, null, ["everyone"], { v: "everyone" }]) {
      const r = await refusedWrite({ name: "Solo", level: 1, renamePolicy: bad });
      assert.equal(r.statusCode, 400, `${JSON.stringify(bad)}: ${r.body}`);
      assert.deepEqual(r.json(), { error: "INVALID_COMPANION_RENAME_POLICY", message: POLICY_SENTENCE }, JSON.stringify(bad));
    }
    evidence("PUT renamePolicy 'anyone' with a valid name and level", await refusedWrite({ name: "Solo", level: 1, renamePolicy: "anyone" }));
    // The refusal order: an invalid policy beside a valid name is refused whole; a valid policy beside an invalid name is too.
    const r = await refusedWrite({ name: "@", renamePolicy: "everyone" });
    assert.equal(r.statusCode, 400);
    // A valid policy beside a level that cannot apply (no group) is refused whole: the policy is not applied either.
    const f = await fixture();
    const none = await call(f.owner, "PUT", url(f.tripId), { level: 2, renamePolicy: "everyone" });
    assert.equal(none.statusCode, 409);
    assert.equal(await policyOf(f.tripId), "organizers");
  });

  test("renamePolicy: a change is logged as trip_bot.rename_policy_changed (via dashboard, the new value, no chat id, no name); a repeat is silent", async () => {
    const f = await fixture();
    await openBinding(pool, { tripId: f.tripId, chatId: groupChat() });
    logLines.length = 0;
    await call(f.owner, "PUT", url(f.tripId), { renamePolicy: "everyone", name: "Secretname" });
    const changed = logLines.map((line) => JSON.parse(line)).filter((line) => line.event === "trip_bot.rename_policy_changed");
    console.log(`EVIDENCE log line: ${JSON.stringify(changed)}`);
    assert.equal(changed.length, 1);
    assert.deepEqual(changed[0], { ...changed[0], level: "info", event: "trip_bot.rename_policy_changed", via: "dashboard", rename_policy: "everyone" });
    assert.ok(!logLines.join("\n").includes("-100"), "no chat id in the log");
    assert.ok(!logLines.join("\n").includes("Secretname"), "no name text in the log");
    logLines.length = 0;
    await call(f.owner, "PUT", url(f.tripId), { renamePolicy: "everyone" });
    assert.equal(logLines.map((line) => JSON.parse(line)).filter((line) => line.event === "trip_bot.rename_policy_changed").length, 0);
    await call(f.owner, "PUT", url(f.tripId), { renamePolicy: "organizers" });
    assert.equal(logLines.map((line) => JSON.parse(line)).filter((line) => line.event === "trip_bot.rename_policy_changed").length, 1);
  });

  test("ten writes a minute per user, then 429 with retry-after, before anything is written", async () => {
    const f = await fixture();
    for (let i = 0; i < 10; i += 1) assert.equal((await call(f.owner, "PUT", url(f.tripId), { name: `Name${i}` })).statusCode, 200);
    const eleventh = await call(f.owner, "PUT", url(f.tripId), { name: "Eleventh" });
    evidence("eleventh PUT in a minute", eleventh);
    assert.equal(eleventh.statusCode, 429);
    assert.equal(eleventh.headers["retry-after"], "60");
    assert.deepEqual((await tripRow(f.tripId)).assistant_names, ["Name9"]);
  });
});
