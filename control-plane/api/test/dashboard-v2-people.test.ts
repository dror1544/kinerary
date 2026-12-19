/**
 * The People tile's read (docs/specs/sprint-9/x-dashboard-people-and-status.md, P3: AC-P8, AC-P9, AC-P10, AC-P11).
 *
 *   GET /v1/trips/:id/people   the trip site's own traveller list (through the runtime gateway), joined here to the accounts, the site
 *                              invites, what the dashboard saw of each person and, per person, whether they are in the chats.
 *
 * The gateway here is a real HTTP server on a loopback port that records every request, so "no site request" is "the gateway saw
 * nothing". Telegram is a stand-in with `getChatMember` that counts its calls. Every response the boundary review needs is an EVIDENCE
 * line, and the body is grepped for every value that must never leave: a Telegram id, a digest, a phone digit, a chat title, a chat id.
 */
import assert from "node:assert/strict";
import http from "node:http";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { validateArchitectureProfile } from "../src/config.js";
import { setFeatureSwitch } from "../src/feature-switches.js";
import { digestTelegramId } from "../src/identity.js";
import { ChatMembershipChecker } from "../src/people.js";
import { sha256, type PortalDependencies } from "../src/portal.js";
import { TEST_BOT_TOKEN, launchFields, signedInitData } from "./support/mini-app-init-data.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { freshDatabase, mkMember, mkTrip, mkUser, openBinding, uid, waSender } from "./support/whatsapp-fixture.js";

const SKIP = !testDatabaseUrl();
const ORIGIN = "http://portal.example.test";
const EXCHANGE_KEY = "exchange-key";
const hex = () => randomBytes(8).toString("hex");

// Values planted in the database that must never be in a response body.
// The ids are new for each fixture (below): the checker caches by chat and user, and a test must not inherit another's answer.
let GROUP_CHAT_ID = "-1009876543210";
const GROUP_TITLE = "PLANTED-GROUP-TITLE";
let LEE_TELEGRAM = "5550001001";
let DANA_TELEGRAM = "5550002002";
const OTHER_TELEGRAM = "5550003003";
const PHONE_LAST4 = "7391";
const OWNER_DIGEST = digestTelegramId("5550009009");

const profile = validateArchitectureProfile({
  version: 1, environment: "test", public_api: { bind_host: "127.0.0.1", port: 4310 },
  worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: 4311 },
  database: { connection_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
  adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" },
  test_resources: { enabled: false },
});

type Answer = { status: number; headers: Record<string, string>; body: string };
type Seen = { method: string; url: string; key: string | undefined; cookie: string | undefined; authorization: string | undefined };
const json = (body: unknown): Answer => ({ status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const row = (username: string, name: string, over: Record<string, unknown> = {}) => ({ username, name, role: "member", family: "family-a", telegramLinked: false, lastLoginAt: null, ...over });

describe("dashboard_v2: the People tile", { skip: SKIP }, () => {
  let pool: pg.Pool;
  let gateway: http.Server;
  let gatewayOrigin = "";
  const seen: Seen[] = [];
  let answer: Answer = json({ participants: [] });
  // The Telegram stand-in: what each user id is to the group, and how often it was asked.
  const chatCalls: Array<{ chatId: string; userId: number }> = [];
  let chatAnswer: (userId: number) => { status: string; is_member?: boolean } | Error = () => ({ status: "member" });

  const makeApp = (extra: Partial<PortalDependencies> = {}) => buildApp(profile, {
    portal: {
      db: pool, runtimeAccounts: { participantExists: async () => true, provisionParticipant: async () => {} },
      publicOrigin: ORIGIN, runtimeOrigin: gatewayOrigin, runtimeExchangeKey: EXCHANGE_KEY,
      runtimeUpstreamHostSuffixes: ["internal"], telegramBotUsername: "kinerary_bot", sessionTtlSeconds: 3600,
      enrollmentTtlSeconds: 3600, approvalTtlSeconds: 3600,
      telegramMiniApp: { botToken: TEST_BOT_TOKEN, maxAgeSeconds: 300, enabled: () => true },
      telegramGroups: {
        leaveChat: async () => {},
        getChatMember: async (chatId: string, userId: number) => {
          chatCalls.push({ chatId, userId });
          const result = chatAnswer(userId);
          if (result instanceof Error) throw result;
          return result;
        },
      },
      emailAuthLog: () => {},
      ...extra,
    } as PortalDependencies,
  });
  let app: ReturnType<typeof makeApp>;

  before(async () => {
    gateway = http.createServer((req, res) => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", key: req.headers["x-api-key"] as string | undefined, cookie: req.headers.cookie, authorization: req.headers.authorization });
      res.writeHead(answer.status, answer.headers);
      res.end(answer.body);
    });
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    gatewayOrigin = `http://127.0.0.1:${(gateway.address() as { port: number }).port}`;
    pool = await freshDatabase();
    app = makeApp();
  });
  after(async () => {
    await app.close(); await pool.end();
    gateway.closeAllConnections?.();
    await new Promise<void>((resolve) => gateway.close(() => resolve()));
  });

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
  const get = (session: Sess | null, url: string) => app.inject({ method: "GET", url, headers: { ...(session ? { cookie: session.cookie } : {}), origin: ORIGIN } });
  const evidence = (label: string, r: { statusCode: number; body: string; headers: Record<string, unknown> }) => {
    const headers = Object.fromEntries(Object.entries(r.headers).filter(([name]) => ["content-type", "content-length", "cache-control"].includes(name)));
    console.log(`EVIDENCE ${label}: HTTP ${r.statusCode} headers=${JSON.stringify(headers)} body=${r.body}`);
  };
  const setSwitch = async (tripId: string, enabled: boolean) => {
    const result = await setFeatureSwitch(pool, { switch: "dashboard_v2", enabled, scope: "trip", trip: tripId, live: true, by: "test" });
    if (!result.ok) throw new Error(`could not set the switch: ${JSON.stringify(result)}`);
  };
  const PATH = (tripId: string) => `/v1/trips/${tripId}/people`;

  /**
   * One trip, shaped like Alsace: an owner (Dana, the trip's organizer), a second organizer with the dashboard, a SECONDARY organizer
   * (no dashboard), two member accounts (Noa, who redeemed an invite for `noa`, and Gil, an account with no traveller), a bound Telegram
   * group, a Telegram id for Dana and for Lee, a WhatsApp private chat for Noa, and the trip site's list.
   */
  let serial = 0;
  const fixture = async (opts: { switchOn?: boolean } = {}) => {
    serial += 1;
    GROUP_CHAT_ID = `-100${String(serial).padStart(3, "0")}9876543`;
    LEE_TELEGRAM = `55500${String(serial).padStart(3, "0")}1001`;
    DANA_TELEGRAM = `55500${String(serial).padStart(3, "0")}2002`;
    const tripId = await mkTrip(pool, { title: "Alsace" });
    const ownerId = await mkUser(pool, "Dana Owner"); await mkMember(pool, tripId, ownerId, "owner");
    const organizerId = await mkUser(pool, "Olive Organizer"); await mkMember(pool, tripId, organizerId, "organizer");
    const secondaryId = await mkUser(pool, "Sam Secondary"); await mkMember(pool, tripId, secondaryId, "organizer");
    await pool.query("UPDATE control_plane.trip_memberships SET dashboard_access = false WHERE trip_id = $1 AND user_id = $2", [tripId, secondaryId]);
    await pool.query(
      "INSERT INTO control_plane.trip_secondary_organizers(id,trip_id,user_id,telegram_subject_digest,telegram_first_name,telegram_username,added_by) VALUES ($1,$2,$3,$4,'Sami','sami_handle',$5)",
      [uid("so"), tripId, secondaryId, digestTelegramId("5550004004"), ownerId]);
    const noaId = await mkUser(pool, "Noa Account"); await mkMember(pool, tripId, noaId, "member");
    const gilId = await mkUser(pool, "Gil Account"); await mkMember(pool, tripId, gilId, "member");
    await pool.query(
      `INSERT INTO control_plane.site_invites(id,trip_id,created_by,intended_display_name,runtime_username,token_digest,state,expires_at,redeemed_by,redeemed_at)
       VALUES ($1,$2,$3,'Noa',$4,$5,'redeemed',now() + interval '1 day',$6,now())`, [uid("invite"), tripId, ownerId, "noa", sha256(`invite-a-${hex()}`), noaId]);
    await pool.query(
      `INSERT INTO control_plane.site_invites(id,trip_id,created_by,intended_display_name,runtime_username,token_digest,state,expires_at)
       VALUES ($1,$2,$3,'Tal',$4,$5,'unused',now() + interval '1 day')`, [uid("invite"), tripId, ownerId, "tal", sha256(`invite-b-${hex()}`)]);
    // Noa opened the trip from the dashboard 3 hours ago.
    await pool.query(
      "INSERT INTO control_plane.runtime_launch_grants(id,trip_id,user_id,token_digest,audience,expires_at,consumed_at) VALUES ($1,$2,$3,$4,'runtime_gateway',now() + interval '1 hour', now() - interval '3 hours')",
      [uid("launch"), tripId, noaId, sha256(`grant-${hex()}`)]);
    // The owner's Telegram account is linked (a digest, never to be served).
    await pool.query(
      "INSERT INTO control_plane.telegram_organizer_trip_links(id,user_id,trip_id,telegram_subject_digest,verified_via,last_signed_in_at) VALUES ($1,$2,$3,$4,'enrollment_redemption', now() - interval '1 day')",
      [`otl_${randomBytes(16).toString("hex")}`, ownerId, tripId, OWNER_DIGEST]);
    // The bound Telegram group, and the Telegram ids this database holds for two travellers.
    await openBinding(pool, { tripId, chatId: GROUP_CHAT_ID, platform: "telegram", title: GROUP_TITLE });
    for (const [username, telegramId, role] of [["dana", DANA_TELEGRAM, "organizer"], ["lee", LEE_TELEGRAM, "participant"]] as const) {
      await pool.query(
        "INSERT INTO control_plane.trip_person_links(id,trip_id,telegram_user_id,participant_username,display_name,role,verified_via) VALUES ($1,$2,$3,$4,$5,$6,'interview_chat')",
        [uid("tpl"), tripId, telegramId, username, username, role]);
    }
    // Noa's WhatsApp private chat, open; its address never leaves.
    const wa = waSender();
    await openBinding(pool, { tripId, chatId: wa.chatId, platform: "whatsapp", phoneLast4: PHONE_LAST4 });
    await pool.query(
      "INSERT INTO control_plane.trip_person_links(id,trip_id,telegram_user_id,participant_username,display_name,role,verified_via,platform,account_user_id) VALUES ($1,$2,$3,'noa','Noa','participant','dashboard_code','whatsapp',$4)",
      [uid("tpl"), tripId, wa.senderId, noaId]);
    if (opts.switchOn !== false) await setSwitch(tripId, true);
    answer = json({
      participants: [
        row("dana", "Dana", { role: "organizer", telegramLinked: true, lastLoginAt: "2026-12-05T08:00:00.000Z" }),
        row("noa", "Noa"),
        row("lee", "Lee", { telegramLinked: true }),
        row("mia", "Mia", { telegramLinked: true }),
        row("avi", "Avi"),
        row("tal", "Tal"),
      ],
    });
    chatAnswer = (userId) => (userId === Number(DANA_TELEGRAM) ? { status: "member" } : userId === Number(LEE_TELEGRAM) ? { status: "left" } : new Error("not asked"));
    seen.length = 0;
    chatCalls.length = 0;
    return {
      tripId, ownerId, organizerId, noaId, gilId,
      owner: await fullSession(ownerId), organizer: await fullSession(organizerId), secondary: await fullSession(secondaryId), member: await fullSession(noaId),
    };
  };
  type Person = { username: string; name: string; role: string; site: { state: string; at: string | null }; telegram: string; whatsapp: string };
  const people = (body: string) => Object.fromEntries((JSON.parse(body).people as Person[]).map((p) => [p.username, p]));

  test("AC-P8: the owner gets the roster joined to accounts, invites, launches and the chats, and the gateway is asked once with the exchange key only", async () => {
    const f = await fixture();
    const r = await get(f.owner, PATH(f.tripId));
    evidence("owner, switch on, GET /v1/trips/:id/people", r);
    assert.equal(r.statusCode, 200);
    assert.equal(r.headers["cache-control"], "private, no-store");
    const body = r.json();
    assert.equal(body.source, "site");
    assert.equal(body.count, 6, "the count is the roster's size");
    assert.equal(body.people.length, 6);
    const by = people(r.body);
    // On the site: the site's own login time, the dashboard's launch, an unused invite, nothing at all.
    assert.deepEqual(by.dana!.site, { state: "seen", at: "2026-12-05T08:00:00.000Z" });
    assert.equal(by.noa!.site.state, "seen", "Noa opened it from the dashboard");
    assert.ok(by.noa!.site.at && Date.parse(by.noa!.site.at) < Date.now() - 2 * 3600_000);
    assert.deepEqual(by.tal!.site, { state: "invited", at: null });
    assert.deepEqual(by.avi!.site, { state: "none", at: null });
    assert.equal(body.onSite, 2);
    // The chats (AC-P10): Dana is in the group, Lee was confirmed absent, Avi has no Telegram, Mia's id is not held here.
    assert.equal(by.dana!.telegram, "in_group");
    assert.equal(by.lee!.telegram, "not_in_group");
    assert.equal(by.avi!.telegram, "not_linked");
    assert.equal(by.mia!.telegram, "unknown", "linked, but this database holds no id to ask about: couldn't check, never 'no'");
    assert.equal(by.noa!.whatsapp, "connected");
    assert.equal(by.dana!.whatsapp, "unknown", "WhatsApp is 'unknown' or 'connected', never 'no'");
    assert.equal(body.inChats, 2, "Dana (Telegram) and Noa (WhatsApp)");
    // Secondary organizers: on their own line, by first name, and not in the count.
    assert.deepEqual(body.organizers, [{ name: "Sami" }]);
    assert.ok(!body.people.some((p: Person) => p.name.includes("Sam") || p.name.includes("Sami")));
    // What the gateway saw: one read, with the exchange key and nothing of the caller's.
    assert.equal(seen.length, 1);
    assert.deepEqual([seen[0]!.method, seen[0]!.url, seen[0]!.key], ["GET", `/internal/t/${f.tripId}/participants`, EXCHANGE_KEY]);
    assert.equal(seen[0]!.cookie, undefined);
    assert.equal(seen[0]!.authorization, undefined);
  });

  test("AC-P8: the body has no Telegram id, digest, phone digit, chat title or chat id (a grep over the raw text, in both modes)", async () => {
    const f = await fixture();
    const site = await get(f.owner, PATH(f.tripId));
    assert.equal(site.statusCode, 200);
    answer = { status: 404, headers: { "content-type": "application/json" }, body: '{"error":"NOT_FOUND"}' };
    const accounts = await get(f.owner, PATH(f.tripId));
    assert.equal(accounts.statusCode, 200);
    for (const [mode, text] of [["site", site.body], ["accounts", accounts.body]] as const) {
      for (const planted of [LEE_TELEGRAM, DANA_TELEGRAM, OTHER_TELEGRAM, "5550009009", OWNER_DIGEST, "sha256:", PHONE_LAST4, GROUP_TITLE, GROUP_CHAT_ID, "wa_", "@lid", "@p", "@g", "sami_handle", "telegram_user_id", "chat_id"]) {
        assert.ok(!text.includes(planted), `${mode}: the body carries ${planted}`);
      }
    }
  });

  test("AC-P10: Telegram is asked only about people whose id is held here, in the bound group, and not again for ten minutes", async () => {
    const f = await fixture();
    await get(f.owner, PATH(f.tripId));
    const first = [...chatCalls].map((c) => [c.chatId, c.userId]).sort();
    assert.deepEqual(first, [[GROUP_CHAT_ID, Number(DANA_TELEGRAM)], [GROUP_CHAT_ID, Number(LEE_TELEGRAM)]].sort(), "the two people held, in the one bound group");
    chatCalls.length = 0;
    const again = await get(f.owner, PATH(f.tripId));
    assert.equal(again.statusCode, 200);
    assert.deepEqual(chatCalls, [], "a second look inside ten minutes asks Telegram nothing (cached)");
    assert.equal(people(again.body).dana!.telegram, "in_group");
  });

  test("AC-P8: a second organizer with dashboard access is served", async () => {
    const f = await fixture();
    const r = await get(f.organizer, PATH(f.tripId));
    assert.equal(r.statusCode, 200);
  });

  test("AC-P8: a secondary organizer, a member, a member with dashboard access and another trip's owner are one 404, and the gateway is never asked", async () => {
    const f = await fixture();
    const other = await fixture();
    seen.length = 0; chatCalls.length = 0;
    await pool.query("UPDATE control_plane.trip_memberships SET dashboard_access = true WHERE trip_id = $1 AND user_id = $2", [f.tripId, f.noaId]);
    const ghost = await get(f.member, PATH("trip_doesnotexist000"));
    for (const [label, session] of [["secondary organizer", f.secondary], ["member", f.member], ["member with dashboard access", f.member], ["another trip's owner", other.owner]] as const) {
      const r = await get(session, PATH(f.tripId));
      evidence(`${label}, GET /v1/trips/:id/people`, r);
      assert.equal(r.statusCode, 404, label);
      assert.equal(r.body, '{"error":"NOT_FOUND"}', label);
      assert.equal(r.body, ghost.body, `${label}: the same body as a trip that does not exist`);
    }
    assert.deepEqual(seen, [], "the trip site's gateway was never asked");
    assert.deepEqual(chatCalls, [], "Telegram was never asked");
  });

  test("AC-P8: a Telegram-minted (scoped) session is refused before anything is read (policy 'account'), for its own trip and for another", async () => {
    const f = await fixture();
    const other = await fixture();
    seen.length = 0; chatCalls.length = 0;
    const scoped = await telegramSession(f.ownerId, f.tripId);
    for (const [label, tripId] of [["its own trip", f.tripId], ["another trip", other.tripId]] as const) {
      const r = await get(scoped, PATH(tripId));
      evidence(`scoped Telegram session, ${label}, GET /v1/trips/:id/people`, r);
      assert.equal(r.statusCode, 403, label);
      assert.equal(r.json().error, "ACCOUNT_SIGN_IN_REQUIRED", label);
    }
    assert.deepEqual(seen, []);
    assert.deepEqual(chatCalls, []);
  });

  test("AC-P8: no session is 401, and the switch off is 404, both before the gateway is asked", async () => {
    const f = await fixture({ switchOn: false });
    const none = await get(null, PATH(f.tripId));
    evidence("no session, GET /v1/trips/:id/people", none);
    assert.equal(none.statusCode, 401);
    const off = await get(f.owner, PATH(f.tripId));
    evidence("owner, switch OFF, GET /v1/trips/:id/people", off);
    assert.equal(off.statusCode, 404);
    assert.equal(off.body, '{"error":"NOT_FOUND"}');
    assert.deepEqual(seen, []);
    await setSwitch(f.tripId, true);
    assert.equal((await get(f.owner, PATH(f.tripId))).statusCode, 200);
  });

  test("AC-P9: accounts with no traveller row are listed apart and not counted; a removed participant (absent from the list) is not shown", async () => {
    const f = await fixture();
    const r = await get(f.owner, PATH(f.tripId));
    const body = r.json();
    assert.equal(body.count, body.people.length);
    assert.deepEqual(body.accounts.map((a: { name: string }) => a.name), ["Gil Account"], "Gil has an account and no row; Noa is matched to `noa`; owners and organizers are not 'accounts'");
    assert.ok(!body.people.some((p: Person) => p.username === "zed"));
    // The site drops a removed person from its list: the count follows it.
    answer = json({ participants: [row("noa", "Noa")] });
    const after = (await get(f.owner, PATH(f.tripId))).json();
    assert.equal(after.count, 1);
    assert.deepEqual(after.people.map((p: Person) => p.username), ["noa"]);
  });

  // The owner's own WhatsApp: a private chat made with a dashboard code carries the owner's ACCOUNT and no traveller name (the database never
  // recorded which roster name is the owner's), so it is tied to the one roster row of role organizer, and only when that is not a guess.
  describe("the owner's own WhatsApp connection (an account link with no traveller name)", () => {
    const ownerLink = async (f: { tripId: string; ownerId: string }, opts: { accountId?: string; open?: boolean } = {}) => {
      const wa = waSender();
      if (opts.open !== false) await openBinding(pool, { tripId: f.tripId, chatId: wa.chatId, platform: "whatsapp", phoneLast4: PHONE_LAST4 });
      await pool.query(
        "INSERT INTO control_plane.trip_person_links(id,trip_id,telegram_user_id,participant_username,display_name,role,verified_via,platform,account_user_id) VALUES ($1,$2,$3,NULL,NULL,'participant','dashboard_code','whatsapp',$4)",
        [uid("tpl"), f.tripId, wa.senderId, opts.accountId ?? f.ownerId]);
      return wa;
    };
    const waOf = async (f: { owner: Sess; tripId: string }) => {
      const r = await get(f.owner, PATH(f.tripId));
      assert.equal(r.statusCode, 200, r.body);
      const body = r.json();
      return { body, by: people(r.body), wa: Object.fromEntries((body.people as Person[]).map((p) => [p.username, p.whatsapp])) as Record<string, string> };
    };

    test("one organizer row and the owner's open private chat: that row reads 'connected'; no other row changes, a traveller's own link still reads connected, the shape is unchanged", async () => {
      const f = await fixture();
      const before = await waOf(f);
      assert.equal(before.wa.dana, "unknown");
      await ownerLink(f);
      const after = await waOf(f);
      assert.equal(after.wa.dana, "connected");
      assert.equal(after.wa.noa, "connected", "a traveller's own confirmed link is unchanged");
      for (const other of ["lee", "mia", "avi", "tal"]) assert.equal(after.wa[other], "unknown", `${other} is unchanged`);
      assert.deepEqual(Object.keys(after.body).sort(), Object.keys(before.body).sort(), "the response shape is unchanged");
      assert.deepEqual(Object.keys(after.by.dana!).sort(), Object.keys(before.by.dana!).sort());
      const raw = JSON.stringify(after.body);
      for (const planted of [PHONE_LAST4, "@p", "@lid", "dashboard_code", "account_user_id"]) assert.ok(!raw.includes(planted), `the body carries ${planted}`);
    });

    test("the tile's 'in the chats' count follows the one row that changed", async () => {
      const f = await fixture();
      // Dana is already in the group (Telegram), so she is counted; use a roster whose organizer has no Telegram to see the count move.
      answer = json({ participants: [row("dana", "Dana", { role: "organizer" }), row("noa", "Noa")] });
      const before = (await waOf(f)).body;
      await ownerLink(f);
      const after = (await waOf(f)).body;
      assert.equal(after.inChats, before.inChats + 1);
    });

    test("two rows of role organizer: nobody is guessed, both stay 'unknown'", async () => {
      const f = await fixture();
      await ownerLink(f);
      answer = json({ participants: [
        row("dana", "Dana", { role: "organizer", telegramLinked: true }), row("olive", "Olive", { role: "organizer" }), row("noa", "Noa"),
      ] });
      const { wa } = await waOf(f);
      assert.equal(wa.dana, "unknown");
      assert.equal(wa.olive, "unknown");
      assert.equal(wa.noa, "connected");
    });

    test("no row of role organizer: nobody is guessed", async () => {
      const f = await fixture();
      await ownerLink(f);
      answer = json({ participants: [row("dana", "Dana", { telegramLinked: true }), row("noa", "Noa")] });
      assert.equal((await waOf(f)).wa.dana, "unknown");
    });

    test("a closed private chat reads 'unknown' (the link outlives the chat, the tile does not)", async () => {
      const f = await fixture();
      const wa = await ownerLink(f);
      await pool.query("UPDATE control_plane.telegram_chat_bindings SET closed_at = now(), closed_reason = 'membership_ended', transport_address = NULL, phone_last4 = NULL WHERE trip_id = $1 AND chat_id = $2", [f.tripId, wa.chatId]);
      assert.equal((await waOf(f)).wa.dana, "unknown");
    });

    test("a secondary organizer's (or any non-owner organizer's) account link maps to nobody", async () => {
      const f = await fixture();
      await ownerLink(f, { accountId: f.organizerId });
      const secondary = (await pool.query<{ user_id: string }>("SELECT user_id FROM control_plane.trip_secondary_organizers WHERE trip_id = $1", [f.tripId])).rows[0]!.user_id;
      await ownerLink(f, { accountId: secondary });
      const { wa, body } = await waOf(f);
      assert.equal(wa.dana, "unknown", "the one organizer row is the owner's; a link of another account is not hers");
      for (const person of body.people as Person[]) if (person.username !== "noa") assert.equal(person.whatsapp, "unknown", `${person.username}`);
    });

    test("a member account's link with no traveller name maps to nobody", async () => {
      const f = await fixture();
      await ownerLink(f, { accountId: f.gilId });
      assert.equal((await waOf(f)).wa.dana, "unknown");
    });

    test("two active owners: the owner is not known, so nobody is guessed", async () => {
      const f = await fixture();
      await ownerLink(f);
      const second = await mkUser(pool, "Second Owner"); await mkMember(pool, f.tripId, second, "owner");
      assert.equal((await waOf(f)).wa.dana, "unknown");
    });

    test("an organizer row that belongs to another account (a redeemed site invite) is not the owner's: unknown", async () => {
      const f = await fixture();
      await ownerLink(f);
      // `dana` is the one organizer row, but a site invite for `dana` was redeemed by Gil's account: that row is Gil's.
      await pool.query(
        `INSERT INTO control_plane.site_invites(id,trip_id,created_by,intended_display_name,runtime_username,token_digest,state,expires_at,redeemed_by,redeemed_at)
         VALUES ($1,$2,$3,'Dana',$4,$5,'redeemed',now() + interval '1 day',$6,now())`, [uid("invite"), f.tripId, f.ownerId, "dana", sha256(`invite-c-${hex()}`), f.gilId]);
      assert.equal((await waOf(f)).wa.dana, "unknown");
    });

    test("a link that names a traveller keeps naming that traveller: the owner's named link is not also the organizer row", async () => {
      const f = await fixture();
      const wa = waSender();
      await openBinding(pool, { tripId: f.tripId, chatId: wa.chatId, platform: "whatsapp", phoneLast4: PHONE_LAST4 });
      await pool.query(
        "INSERT INTO control_plane.trip_person_links(id,trip_id,telegram_user_id,participant_username,display_name,role,verified_via,platform,account_user_id) VALUES ($1,$2,$3,'lee','Lee','participant','dashboard_code','whatsapp',$4)",
        [uid("tpl"), f.tripId, wa.senderId, f.ownerId]);
      const states = (await waOf(f)).wa;
      assert.equal(states.lee, "connected");
      assert.equal(states.dana, "unknown");
    });
  });

  test("AC-P10: a Bot API error, a refusal and an exhausted rate limit are 'couldn't check', never 'not in the group'", async () => {
    const f = await fixture();
    chatAnswer = () => new Error("Telegram is down");
    const down = people((await get(f.owner, PATH(f.tripId))).body);
    assert.equal(down.dana!.telegram, "unknown");
    assert.equal(down.lee!.telegram, "unknown");
    // A restricted member who has left is out; one still in is in; one with no `is_member` is not guessed at.
    const restricted = async (result: { status: string; is_member?: boolean }) => {
      const g = await fixture();
      chatAnswer = () => result;
      return people((await get(g.owner, PATH(g.tripId))).body).dana!.telegram;
    };
    assert.equal(await restricted({ status: "restricted", is_member: true }), "in_group");
    assert.equal(await restricted({ status: "restricted", is_member: false }), "not_in_group");
    assert.equal(await restricted({ status: "restricted" }), "unknown");
    assert.equal(await restricted({ status: "unavailable" }), "unknown");
    assert.equal(await restricted({ status: "kicked" }), "not_in_group");
    assert.equal(await restricted({ status: "creator" }), "in_group");
  });

  test("AC-P10: a trip with no bound Telegram group says so, and asks Telegram nothing", async () => {
    const f = await fixture();
    await pool.query("UPDATE control_plane.telegram_chat_bindings SET closed_at = now(), closed_reason = 'dashboard_removed' WHERE trip_id = $1 AND chat_id = $2", [f.tripId, GROUP_CHAT_ID]);
    const by = people((await get(f.owner, PATH(f.tripId))).body);
    assert.equal(by.dana!.telegram, "no_group");
    assert.equal(by.avi!.telegram, "not_linked");
    assert.deepEqual(chatCalls, []);
  });

  test("AC-P11: an old site (the route answers 404) gives the account-based list, labelled as such, with no error text", async () => {
    const f = await fixture();
    answer = { status: 404, headers: { "content-type": "application/json" }, body: '{"error":"NOT_FOUND","detail":"SECRETPATH"}' };
    const r = await get(f.owner, PATH(f.tripId));
    evidence("old site (404), GET /v1/trips/:id/people", r);
    assert.equal(r.statusCode, 200);
    const body = r.json();
    assert.equal(body.source, "accounts");
    assert.deepEqual(body.people, []);
    assert.deepEqual(body.accounts.map((a: { name: string }) => a.name).sort(), ["Dana Owner", "Gil Account", "Noa Account", "Olive Organizer"]);
    assert.equal(body.count, 4, "secondary organizers are not counted");
    assert.equal(body.inChats, null, "no chat facts are claimed for accounts");
    assert.deepEqual(body.organizers, [{ name: "Sami" }]);
    assert.ok(!/error|SECRETPATH|NOT_FOUND/i.test(r.body));
    assert.deepEqual(chatCalls, [], "Telegram is not asked about accounts");
  });

  test("AC-P11: a gateway that fails (500, 502, a redirect, not JSON, a bad row, a dead port) is the same fallback, and says nothing of why", async () => {
    const f = await fixture();
    const badRows = [
      { participants: [{ username: "Dana Levi", name: "x", role: "member", family: null, telegramLinked: false, lastLoginAt: null }] },
      { participants: [row("dana", "Dana"), row("dana", "Dana")] },
      { participants: [{ ...row("dana", "Dana"), role: "owner" }] },
      { nothing: true },
    ];
    const cases: Array<[string, Answer]> = [
      ["500", { status: 500, headers: { "content-type": "text/plain" }, body: "stack trace SECRETPATH" }],
      ["502", { status: 502, headers: { "content-type": "application/json" }, body: '{"error":"UPSTREAM_ERROR"}' }],
      ["a redirect", { status: 302, headers: { location: "http://127.0.0.1:9/x" }, body: "" }],
      ["not JSON", { status: 200, headers: { "content-type": "application/json" }, body: "nope" }],
      ["html", { status: 200, headers: { "content-type": "text/html" }, body: "<b>hi</b>" }],
      ["more than 500 people", json({ participants: Array.from({ length: 501 }, (_, i) => row(`p${i}`, "P")) })],
      ...badRows.map((body, i): [string, Answer] => [`a malformed list (${i})`, json(body)]),
    ];
    for (const [label, failing] of cases) {
      answer = failing;
      const r = await get(f.owner, PATH(f.tripId));
      assert.equal(r.statusCode, 200, label);
      assert.equal(r.json().source, "accounts", label);
      assert.ok(!r.body.includes("SECRETPATH"), label);
    }
    const dead = makeApp({ runtimeOrigin: "http://127.0.0.1:9" });
    try {
      const r = await dead.inject({ method: "GET", url: PATH(f.tripId), headers: { cookie: f.owner.cookie, origin: ORIGIN } });
      assert.equal(r.statusCode, 200);
      assert.equal(r.json().source, "accounts");
    } finally { await dead.close(); }
  });

  test("a failing fallback never invents a headcount: the old list is `accounts`, its count is not called people on the trip", async () => {
    const f = await fixture();
    answer = { status: 404, headers: { "content-type": "application/json" }, body: "{}" };
    const body = (await get(f.owner, PATH(f.tripId))).json();
    assert.equal(body.source, "accounts");
    assert.equal(body.people.length, 0);
  });
});

describe("ChatMembershipChecker: cached ten minutes, rate-limited, bounded", () => {
  const member = { status: "member" };
  const fakeClock = () => { let t = 1_000_000; return { now: () => t, advance: (ms: number) => { t += ms; } }; };

  test("a definite answer is cached for ten minutes and then asked again", async () => {
    const clock = fakeClock();
    let calls = 0;
    const checker = new ChatMembershipChecker({ getChatMember: async () => { calls += 1; return member; } }, { now: clock.now });
    assert.equal(await checker.check("-100", "1"), "in");
    assert.equal(await checker.check("-100", "1"), "in");
    assert.equal(calls, 1);
    clock.advance(9 * 60_000);
    await checker.check("-100", "1");
    assert.equal(calls, 1, "still cached at nine minutes");
    clock.advance(2 * 60_000);
    await checker.check("-100", "1");
    assert.equal(calls, 2, "asked again after ten");
  });

  test("a failed question is remembered for a minute only, and is 'unknown'", async () => {
    const clock = fakeClock();
    let calls = 0;
    const checker = new ChatMembershipChecker({ getChatMember: async () => { calls += 1; throw new Error("down"); } }, { now: clock.now });
    assert.equal(await checker.check("-100", "1"), "unknown");
    assert.equal(await checker.check("-100", "1"), "unknown");
    assert.equal(calls, 1);
    clock.advance(61_000);
    await checker.check("-100", "1");
    assert.equal(calls, 2);
  });

  test("no more than the allowed number of questions leave in a minute; the rest are 'unknown', never a guess", async () => {
    const clock = fakeClock();
    let calls = 0;
    const checker = new ChatMembershipChecker({ getChatMember: async () => { calls += 1; return member; } }, { now: clock.now, callsPerMinute: 3 });
    const states = [];
    for (let id = 1; id <= 5; id += 1) states.push(await checker.check("-100", String(id)));
    assert.deepEqual(states, ["in", "in", "in", "unknown", "unknown"]);
    assert.equal(calls, 3);
    clock.advance(61_000);
    assert.equal(await checker.check("-100", "4"), "in", "the next minute has room again");
  });

  test("the same question asked twice at once is asked once; the cache is bounded; a malformed id or no adapter is 'unknown' without a call", async () => {
    let calls = 0;
    const checker = new ChatMembershipChecker({ getChatMember: async () => { calls += 1; await new Promise((r) => setTimeout(r, 10)); return member; } }, { maxEntries: 2, callsPerMinute: 100 });
    assert.deepEqual(await Promise.all([checker.check("-100", "1"), checker.check("-100", "1")]), ["in", "in"]);
    assert.equal(calls, 1);
    await checker.check("-100", "2"); await checker.check("-100", "3"); // evicts "1"
    calls = 0;
    await checker.check("-100", "1");
    assert.equal(calls, 1, "the oldest answer was dropped");
    assert.equal(await checker.check("not-a-chat", "1"), "unknown");
    assert.equal(await checker.check("-100", "not-a-user"), "unknown");
    assert.equal(await new ChatMembershipChecker(undefined).check("-100", "1"), "unknown");
  });
});
