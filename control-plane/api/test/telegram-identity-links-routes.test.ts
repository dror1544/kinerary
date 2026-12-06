/**
 * The organizer's side of the Telegram identity link (docs/specs/sprint-9/x-telegram-identity-link.md): AC-16 and AC-17.
 *
 *   GET    /v1/trips/:id/telegram-identity-links           the people who linked themselves: traveller, first name, @handle, date
 *   DELETE /v1/trips/:id/telegram-identity-links/:linkId   Release one
 *
 * Policy "account": a Telegram-minted session is refused 403 before the handler (portal-scope, default deny). The same viewers as the People
 * panel (the owner, or an organizer with dashboard access); everyone else, another trip's owner and a trip whose switch is off get ONE 404
 * BEFORE the trip site, the gateway or Telegram is asked. The gateway here is a real HTTP server that records every request. Every response
 * the boundary review needs is an `EVIDENCE` line, and each body is grepped for every value that must never leave.
 */
import assert from "node:assert/strict";
import http from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { validateArchitectureProfile } from "../src/config.js";
import { setFeatureSwitch } from "../src/feature-switches.js";
import { digestTelegramId } from "../src/identity.js";
import { sha256, type PortalDependencies } from "../src/portal.js";
import { PORTAL_SCOPE_POLICY } from "../src/portal-scope.js";
import { TEST_BOT_TOKEN, launchFields, signedInitData } from "./support/mini-app-init-data.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { freshDatabase, mkMember, mkTrip, mkUser, openBinding, uid } from "./support/whatsapp-fixture.js";

const SKIP = !testDatabaseUrl();
const ORIGIN = "http://portal.example.test";
const EXCHANGE_KEY = "exchange-key";
const hex = () => randomBytes(8).toString("hex");
let groupSeq = 0;
const GROUP_TITLE = "PLANTED-GROUP-TITLE";

const profile = validateArchitectureProfile({
  version: 1, environment: "test", public_api: { bind_host: "127.0.0.1", port: 4310 },
  worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: 4311 },
  database: { connection_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
  adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" },
  test_resources: { enabled: false },
});

describe("telegram identity links: the organizer's list and Release", { skip: SKIP }, () => {
  let pool: pg.Pool;
  let app: ReturnType<typeof buildApp>;
  let gateway: http.Server;
  let gatewayOrigin = "";
  const seen: Array<{ method: string; url: string; key: string | undefined; body: string }> = [];
  let roster: unknown[] | "down" = [];
  let deleteAnswer: { status: number; body: unknown } = { status: 200, body: { ok: true, cleared: true } };

  before(async () => {
    pool = await freshDatabase();
    gateway = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      seen.push({ method: req.method ?? "", url: req.url ?? "", key: req.headers["x-api-key"] as string | undefined, body: Buffer.concat(chunks).toString() });
      res.setHeader("content-type", "application/json");
      if (req.method === "GET" && /\/participants$/.test(req.url ?? "")) {
        if (roster === "down") { res.statusCode = 502; return res.end("{}"); }
        return res.end(JSON.stringify({ participants: roster }));
      }
      if (req.method === "DELETE") { res.statusCode = deleteAnswer.status; return res.end(JSON.stringify(deleteAnswer.body)); }
      res.statusCode = 404; res.end("{}");
    });
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    gatewayOrigin = `http://127.0.0.1:${(gateway.address() as { port: number }).port}`;
    app = buildApp(profile, {
      portal: {
        db: pool, runtimeAccounts: { participantExists: async () => true, provisionParticipant: async () => {} },
        publicOrigin: ORIGIN, runtimeOrigin: gatewayOrigin, runtimeExchangeKey: EXCHANGE_KEY,
        runtimeUpstreamHostSuffixes: ["internal"], telegramBotUsername: "kinerary_bot", sessionTtlSeconds: 3600,
        enrollmentTtlSeconds: 3600, approvalTtlSeconds: 3600,
        telegramMiniApp: { botToken: TEST_BOT_TOKEN, maxAgeSeconds: 300, enabled: () => true },
      } as PortalDependencies,
    });
  });
  after(async () => { await app.close(); await pool.end(); await new Promise<void>((resolve) => gateway.close(() => resolve())); });

  type Sess = { cookie: string; csrf: string };
  async function fullSession(userId: string): Promise<Sess> {
    const raw = `sess-${hex()}`, csrf = `csrf-${hex()}`;
    await pool.query("INSERT INTO control_plane.web_sessions(id,user_id,token_digest,csrf_digest,expires_at) VALUES ($1,$2,$3,$4,now() + interval '1 hour')", [uid("wsess"), userId, sha256(raw), sha256(csrf)]);
    return { cookie: `kit_session=${raw}; kit_csrf=${csrf}`, csrf };
  }
  async function telegramSession(userId: string, tripId: string): Promise<Sess> {
    const telegramId = 8_000_000_000 + Math.floor(Math.random() * 1_000_000_000);
    await pool.query("INSERT INTO control_plane.telegram_organizer_trip_links(id,user_id,trip_id,telegram_subject_digest,verified_via) VALUES ($1,$2,$3,$4,'enrollment_redemption')",
      [`otl_${randomBytes(16).toString("hex")}`, userId, tripId, digestTelegramId(String(telegramId))]);
    const response = await app.inject({ method: "POST", url: "/v1/auth/telegram-mini-app", headers: { "content-type": "application/json", origin: ORIGIN }, payload: JSON.stringify({ initData: signedInitData(launchFields(telegramId, Date.now(), { query_id: `AA${hex()}`, start_param: tripId })) }) });
    assert.equal(response.statusCode, 200, response.body);
    const cookies = ([] as string[]).concat(response.headers["set-cookie"] as string[]);
    const pick = (name: string) => decodeURIComponent(cookies.find((c) => c.startsWith(`${name}=`))!.split(";")[0]!.slice(name.length + 1));
    return { cookie: `kit_session=${pick("kit_session")}; kit_csrf=${pick("kit_csrf")}`, csrf: pick("kit_csrf") };
  }
  const call = (session: Sess | null, method: string, url: string, extra: { noCsrf?: boolean } = {}) => app.inject({
    method: method as "GET", url,
    headers: { ...(session ? { cookie: session.cookie, ...(extra.noCsrf ? {} : { "x-csrf-token": session.csrf }) } : {}), origin: ORIGIN },
  });
  const evidence = (label: string, r: { statusCode: number; headers: Record<string, unknown>; body: string }) =>
    console.log(`EVIDENCE ${label}: HTTP ${r.statusCode} cache-control=${String(r.headers["cache-control"])} body=${r.body}`);

  const TELEGRAM_ID = "5550001001";
  const fixture = async (options: { switchOn?: boolean; links?: boolean } = {}) => {
    const tripId = await mkTrip(pool, { title: "Alsace" });
    const ownerId = await mkUser(pool, "Dana Owner"); await mkMember(pool, tripId, ownerId, "owner");
    const member = await mkUser(pool, "Noa"); await mkMember(pool, tripId, member, "member");
    const secondary = await mkUser(pool, "Sec"); await mkMember(pool, tripId, secondary, "organizer");
    // A secondary organizer organizes without a dashboard: the membership has no dashboard access.
    await pool.query("UPDATE control_plane.trip_memberships SET dashboard_access = false WHERE trip_id = $1 AND user_id = $2", [tripId, secondary]);
    const stranger = await mkUser(pool, "Stranger");
    const otherOwner = await mkUser(pool, "Other Owner"); const otherTrip = await mkTrip(pool, { title: "Elsewhere" }); await mkMember(pool, otherTrip, otherOwner, "owner");
    await openBinding(pool, { tripId, chatId: `-10098765${String(10_000 + (++groupSeq))}`, platform: "telegram", title: GROUP_TITLE });
    if (options.switchOn !== false) assert.ok((await setFeatureSwitch(pool, { switch: "telegram_identity_link", enabled: true, scope: "trip", trip: tripId, live: true, by: "test" })).ok);
    // One link made by the person themselves (with the prompt that recorded their Telegram name), one made by the interview.
    const selfId = uid("tpl");
    if (options.links !== false) await pool.query("INSERT INTO control_plane.trip_person_links(id,trip_id,telegram_user_id,participant_username,display_name,role,verified_via) VALUES ($1,$2,$3,'lee','Lee','participant','group_chat_claim')", [selfId, tripId, TELEGRAM_ID]);
    if (options.links !== false) await pool.query(
      `INSERT INTO control_plane.telegram_identity_prompts(id,trip_id,telegram_user_id,token_digest,state,telegram_first_name,telegram_username,claimed_username,created_at,decided_at,expires_at)
       VALUES ($1,$2,$3,$4,'used','Leo','leo_tg','lee',now(),now(),now())`, [uid("tip"), tripId, TELEGRAM_ID, createHash("sha256").update(hex()).digest("hex")]);
    await pool.query("INSERT INTO control_plane.trip_person_links(id,trip_id,telegram_user_id,participant_username,display_name,role,verified_via) VALUES ($1,$2,$3,'dana','Dana','organizer','interview_chat')", [uid("tpl"), tripId, "5550009999"]);
    return {
      tripId, selfId, ownerId, member, secondary, stranger, otherTrip,
      owner: await fullSession(ownerId), memberS: await fullSession(member), secondaryS: await fullSession(secondary), strangerS: await fullSession(stranger), otherOwnerS: await fullSession(otherOwner),
    };
  };
  const rosterOf = (...names: string[]) => names.map((username) => ({ username, name: username.toUpperCase(), nameEn: username, role: "member", family: null, telegramLinked: true, lastLoginAt: null }));
  const reset = () => { seen.length = 0; roster = rosterOf("lee", "noa"); deleteAnswer = { status: 200, body: { ok: true, cleared: true } }; };
  const linksUrl = (tripId: string) => `/v1/trips/${tripId}/telegram-identity-links`;
  const linkCount = async (tripId: string) => (await pool.query("SELECT count(*)::int AS n FROM control_plane.trip_person_links WHERE trip_id = $1 AND verified_via = 'group_chat_claim'", [tripId])).rows[0].n as number;

  test("both routes are classified 'account', so a Telegram-minted session is refused before any handler", () => {
    assert.equal(PORTAL_SCOPE_POLICY["GET /v1/trips/:id/telegram-identity-links"], "account");
    assert.equal(PORTAL_SCOPE_POLICY["DELETE /v1/trips/:id/telegram-identity-links/:linkId"], "account");
  });

  test("a scoped Telegram session is refused 403 on both, no session is 401, and a Release without the CSRF header is refused; the gateway is never asked", async () => {
    reset();
    const f = await fixture();
    const scoped = await telegramSession(f.ownerId, f.tripId);
    const get = await call(scoped, "GET", linksUrl(f.tripId));
    evidence("scoped Telegram session GET telegram-identity-links", get);
    assert.equal(get.statusCode, 403);
    assert.equal(get.json().error, "ACCOUNT_SIGN_IN_REQUIRED");
    const del = await call(scoped, "DELETE", `${linksUrl(f.tripId)}/${f.selfId}`);
    assert.equal(del.statusCode, 403);
    assert.equal((await call(null, "GET", linksUrl(f.tripId))).statusCode, 401);
    assert.equal((await call(null, "DELETE", `${linksUrl(f.tripId)}/${f.selfId}`)).statusCode, 401);
    assert.equal((await call(f.owner, "DELETE", `${linksUrl(f.tripId)}/${f.selfId}`, { noCsrf: true })).statusCode, 403);
    assert.equal(await linkCount(f.tripId), 1, "nothing was released");
    assert.deepEqual(seen, [], "no request reached the gateway");
  });

  test("AC-16: a member, a secondary organizer, a stranger, another trip's owner and a trip with the switch off AND no links get ONE 404, before the gateway is asked", async () => {
    reset();
    const f = await fixture();
    const off = await fixture({ switchOn: false, links: false });
    for (const [label, session] of [["member", f.memberS], ["secondary organizer", f.secondaryS], ["stranger", f.strangerS], ["another trip's owner", f.otherOwnerS]] as const) {
      const list = await call(session, "GET", linksUrl(f.tripId));
      if (label === "stranger") evidence("non-member GET telegram-identity-links", list);
      assert.equal(list.statusCode, 404, `${label} GET`);
      assert.deepEqual(list.json(), { error: "NOT_FOUND" });
      assert.equal((await call(session, "DELETE", `${linksUrl(f.tripId)}/${f.selfId}`)).statusCode, 404, `${label} DELETE`);
    }
    const offGet = await call(off.owner, "GET", linksUrl(off.tripId));
    evidence("owner GET telegram-identity-links, switch off and no links", offGet);
    assert.equal(offGet.statusCode, 404);
    assert.equal((await call(off.owner, "DELETE", `${linksUrl(off.tripId)}/${off.selfId}`)).statusCode, 404);
    assert.equal((await call(f.owner, "GET", linksUrl("trip_doesnotexist01"))).statusCode, 404);
    assert.deepEqual(seen, [], "no request reached the gateway");
    assert.equal(await linkCount(f.tripId), 1);
  });

  test("the way back: with the switch OFF, a trip that HAS self-made links still lists them and can Release one; a stranger, a member and a trip without links still get the 404", async () => {
    reset();
    const f = await fixture({ switchOn: false });
    const list = await call(f.owner, "GET", linksUrl(f.tripId));
    evidence("owner GET telegram-identity-links, switch OFF but a link exists", list);
    assert.equal(list.statusCode, 200);
    assert.equal(list.json().links.length, 1);
    assert.deepEqual(seen, [], "with the switch off the trip site is not asked to list");
    for (const session of [f.memberS, f.secondaryS, f.strangerS, f.otherOwnerS]) {
      assert.equal((await call(session, "GET", linksUrl(f.tripId))).statusCode, 404);
      assert.equal((await call(session, "DELETE", `${linksUrl(f.tripId)}/${f.selfId}`)).statusCode, 404);
    }
    assert.equal(await linkCount(f.tripId), 1);
    const released = await call(f.owner, "DELETE", `${linksUrl(f.tripId)}/${f.selfId}`);
    evidence("owner DELETE telegram-identity-links/:linkId, switch OFF", released);
    assert.equal(released.statusCode, 200);
    assert.equal(await linkCount(f.tripId), 0);
    assert.ok(seen.some((s) => s.method === "DELETE"), "the site was told to clear the claim");
    // and now there is nothing left to show: the same 404 as a trip that never had one
    assert.equal((await call(f.owner, "GET", linksUrl(f.tripId))).statusCode, 404);
  });

  test("F4: an organizer-role row that kept verified_via 'group_chat_claim' is not in the list and cannot be released by id", async () => {
    reset();
    const f = await fixture();
    const flipped = uid("tpl");
    await pool.query("INSERT INTO control_plane.trip_person_links(id,trip_id,telegram_user_id,participant_username,display_name,role,verified_via) VALUES ($1,$2,'5550007777','zed','Zed','organizer','group_chat_claim')", [flipped, f.tripId]);
    const list = await call(f.owner, "GET", linksUrl(f.tripId));
    assert.deepEqual(list.json().links.map((l: { username: string }) => l.username), ["lee"]);
    assert.ok(!list.body.includes(flipped));
    const del = await call(f.owner, "DELETE", `${linksUrl(f.tripId)}/${flipped}`);
    assert.equal(del.statusCode, 404);
    assert.equal((await pool.query("SELECT role FROM control_plane.trip_person_links WHERE id = $1", [flipped])).rows[0].role, "organizer", "untouched");
    assert.deepEqual(seen.filter((s) => s.method === "DELETE"), [], "the site was never asked to clear anything");
  });

  test("AC-16: the owner's list is the self-made links only: traveller, first name, @handle, date; never an id, a digest, a chat id or a group title", async () => {
    reset();
    const f = await fixture();
    const response = await call(f.owner, "GET", linksUrl(f.tripId));
    evidence("owner GET telegram-identity-links", response);
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["cache-control"], "private, no-store");
    const body = response.json() as { links: Array<Record<string, unknown>> };
    assert.deepEqual(Object.keys(body), ["links"]);
    assert.equal(body.links.length, 1, "the interview's organizer link is not listed");
    assert.deepEqual(Object.keys(body.links[0]!).sort(), ["id", "linkedAt", "name", "telegramFirstName", "telegramUsername", "username"]);
    assert.deepEqual([body.links[0]!.username, body.links[0]!.name, body.links[0]!.telegramFirstName, body.links[0]!.telegramUsername], ["lee", "Lee", "Leo", "leo_tg"]);
    assert.ok(!Number.isNaN(Date.parse(String(body.links[0]!.linkedAt))));
    for (const secret of [TELEGRAM_ID, "5550009999", digestTelegramId(TELEGRAM_ID), "sha256", "-100987651", GROUP_TITLE, "telegram_user_id", "telegram_subject_digest"]) {
      assert.ok(!response.body.includes(secret), `the body carries ${secret}`);
    }
    // An organizer with dashboard access sees the same list.
    const organizer = await mkUser(pool, "Co-organizer"); await mkMember(pool, f.tripId, organizer, "organizer");
    assert.equal((await call(await fullSession(organizer), "GET", linksUrl(f.tripId))).statusCode, 200);
  });

  test("AC-16: a link whose traveller the site no longer lists is gone when the list is read; a site that cannot answer deletes nothing", async () => {
    reset();
    const f = await fixture();
    roster = "down";
    assert.equal((await call(f.owner, "GET", linksUrl(f.tripId))).json().links.length, 1);
    roster = [];
    assert.equal((await call(f.owner, "GET", linksUrl(f.tripId))).json().links.length, 1, "an empty roster is not evidence");
    roster = rosterOf("noa");
    assert.deepEqual((await call(f.owner, "GET", linksUrl(f.tripId))).json(), { links: [] });
    assert.equal(await linkCount(f.tripId), 0);
  });

  test("AC-17: Release clears the site's id (only if it still equals), deletes the link, blocks that account on this trip, and sends nothing", async () => {
    reset();
    const f = await fixture();
    const response = await call(f.owner, "DELETE", `${linksUrl(f.tripId)}/${f.selfId}`);
    evidence("owner DELETE telegram-identity-links/:linkId", response);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { status: "released" });
    assert.ok(!response.body.includes(TELEGRAM_ID));
    const delete_ = seen.find((s) => s.method === "DELETE")!;
    assert.deepEqual([delete_.url, delete_.key, JSON.parse(delete_.body)], [`/internal/t/${f.tripId}/participants/lee/telegram`, EXCHANGE_KEY, { telegramId: TELEGRAM_ID }], "the site is told the id it must still equal");
    assert.equal(await linkCount(f.tripId), 0);
    const blocked = await pool.query("SELECT state, blocked_until FROM control_plane.telegram_identity_prompts WHERE trip_id = $1 AND telegram_user_id = $2 AND state = 'blocked'", [f.tripId, TELEGRAM_ID]);
    assert.equal(blocked.rowCount, 1);
    assert.equal(String(blocked.rows[0].blocked_until), "Infinity");
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.notification_outbox WHERE trip_id = $1", [f.tripId])).rows[0].n, 0, "nothing is queued for the released person");
    // Releasing again, or another trip's link id, is a 404 that changes nothing
    assert.equal((await call(f.owner, "DELETE", `${linksUrl(f.tripId)}/${f.selfId}`)).statusCode, 404);
    const g = await fixture();
    assert.equal((await call(f.owner, "DELETE", `${linksUrl(f.tripId)}/${g.selfId}`)).statusCode, 404);
    assert.equal(await linkCount(g.tripId), 1);
    assert.equal((await call(f.owner, "DELETE", `${linksUrl(f.tripId)}/${encodeURIComponent("x' OR '1'='1")}`)).statusCode, 404);
  });

  test("AC-17: a site that is down changes nothing here (502, the link stays) and a retry works; a site that never held a claim (404) still lets it go", async () => {
    reset();
    const f = await fixture();
    deleteAnswer = { status: 502, body: { error: "UPSTREAM_ERROR" } };
    const down = await call(f.owner, "DELETE", `${linksUrl(f.tripId)}/${f.selfId}`);
    assert.equal(down.statusCode, 502);
    assert.deepEqual(down.json(), { error: "SITE_UNREACHABLE" });
    assert.equal(await linkCount(f.tripId), 1);
    assert.equal((await pool.query("SELECT 1 FROM control_plane.telegram_identity_prompts WHERE trip_id = $1 AND state = 'blocked'", [f.tripId])).rowCount, 0, "not blocked either");
    deleteAnswer = { status: 404, body: { error: "NOT_FOUND" } };
    assert.equal((await call(f.owner, "DELETE", `${linksUrl(f.tripId)}/${f.selfId}`)).statusCode, 200);
    assert.equal(await linkCount(f.tripId), 0);
  });
});
