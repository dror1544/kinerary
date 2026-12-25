/**
 * The organizer's side of the WhatsApp identity link (docs/specs/sprint-9/x-whatsapp-identity-link.md): AC-5 to AC-9, AC-15, AC-16, AC-18, AC-22.
 *
 *   GET    /v1/trips/:id/whatsapp-people                      the one-pass "who is who" list
 *   POST   /v1/trips/:id/whatsapp-people/:rowId/confirm       { username }
 *   POST   /v1/trips/:id/whatsapp-people/confirm-many         { pairs: [{ rowId, username }] }
 *   POST   /v1/trips/:id/whatsapp-people/:rowId/ignore|unignore
 *   GET    /v1/trips/:id/whatsapp-identity-links              the links this feature made, with no private binding
 *   DELETE /v1/trips/:id/whatsapp-identity-links/:linkId      Release
 *
 * Policy "account" (a Telegram-minted session is refused 403 before the handler); the same viewers as the People panel; a member, a secondary
 * organizer, a stranger, another trip's owner and a switch that is off get ONE 404 before the gateway is asked. The gateway here is a real HTTP
 * server that records every request and enforces the real site routes' rules (tests/whatsapp-identity-link-site.test.js proves those on a booted
 * site). Every response the boundary review needs is an `EVIDENCE` line, and each body is grepped for every value that must never leave.
 */
import assert from "node:assert/strict";
import http from "node:http";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { validateArchitectureProfile } from "../src/config.js";
import { resolveWhatsAppPerson } from "../src/chat-binding-codes.js";
import { setFeatureSwitch } from "../src/feature-switches.js";
import { digestTelegramId } from "../src/identity.js";
import { sha256, type PortalDependencies } from "../src/portal.js";
import { PORTAL_SCOPE_POLICY } from "../src/portal-scope.js";
import { TEST_BOT_TOKEN, launchFields, signedInitData } from "./support/mini-app-init-data.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { freshDatabase, mkMember, mkTrip, mkUser, openBinding, uid, waSender } from "./support/whatsapp-fixture.js";

const SKIP = !testDatabaseUrl();
const ORIGIN = "http://portal.example.test";
const EXCHANGE_KEY = "exchange-key";
const PHONE = "972541234567";
const hex = () => randomBytes(8).toString("hex");

const profile = validateArchitectureProfile({
  version: 1, environment: "test", public_api: { bind_host: "127.0.0.1", port: 4310 },
  worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: 4311 },
  database: { connection_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
  adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" },
  test_resources: { enabled: false },
});

interface SiteSender { username: string | null; name: string | null; ignored: boolean; photos: number; lastPhotoAt: string | null }

describe("whatsapp identity links: the organizer's list, Confirm, Confirm all, Release", { skip: SKIP }, () => {
  let pool: pg.Pool;
  let app: ReturnType<typeof buildApp>;
  let gateway: http.Server;
  let gatewayOrigin = "";
  const seen: Array<{ method: string; url: string; key: string | undefined; body: string }> = [];
  // What the trip site holds, and what its gateway answers (the real routes' rules, in miniature).
  let roster: unknown[] | "down" = [];
  let sendersRoute: "ok" | "missing" = "ok";
  const siteSenders = new Map<string, SiteSender>();
  let putAnswer: { status: number; body: unknown } | null = null;

  before(async () => {
    pool = await freshDatabase();
    gateway = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks).toString();
      seen.push({ method: req.method ?? "", url: req.url ?? "", key: req.headers["x-api-key"] as string | undefined, body });
      res.setHeader("content-type", "application/json");
      const url = req.url ?? "";
      if (req.method === "GET" && /\/participants$/.test(url)) {
        if (roster === "down") { res.statusCode = 502; return res.end("{}"); }
        return res.end(JSON.stringify({ participants: roster }));
      }
      if (/\/whatsapp-senders/.test(url)) {
        if (sendersRoute === "missing") { res.statusCode = 404; return res.end("{}"); }
        if (req.method === "GET") {
          return res.end(JSON.stringify({ senders: [...siteSenders].map(([ref, s]) => ({ ref, name: s.name, firstSeen: "2026-12-01T10:00:00.000Z", lastSeen: "2026-12-04T10:00:00.000Z", lastPhotoAt: s.lastPhotoAt, photoCount: s.photos, username: s.username, ignored: s.ignored })) }));
        }
        const ref = /whatsapp-senders\/(wa_[0-9a-f]{32})/.exec(url)?.[1] ?? "";
        const username = (JSON.parse(body || "{}") as { username?: string }).username ?? "";
        if (req.method === "PUT") {
          if (putAnswer) { res.statusCode = putAnswer.status; return res.end(JSON.stringify(putAnswer.body)); }
          const current = siteSenders.get(ref) ?? { username: null, name: null, ignored: false, photos: 0, lastPhotoAt: null };
          if (current.username === username) return res.end(JSON.stringify({ ok: true, unchanged: true, recredited: 0 }));
          if (current.username) { res.statusCode = 409; return res.end(JSON.stringify({ error: "sender_taken" })); }
          if ([...siteSenders].some(([r, s]) => r !== ref && s.username === username)) { res.statusCode = 409; return res.end(JSON.stringify({ error: "already_linked" })); }
          siteSenders.set(ref, { ...current, username, name: null, ignored: false });
          return res.end(JSON.stringify({ ok: true, recredited: current.photos }));
        }
        if (req.method === "DELETE") {
          const current = siteSenders.get(ref);
          if (current && current.username === username) { siteSenders.set(ref, { ...current, username: null }); return res.end(JSON.stringify({ ok: true, cleared: true, returned: current.photos })); }
          return res.end(JSON.stringify({ ok: true, cleared: false, returned: 0 }));
        }
      }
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
  const call = (session: Sess | null, method: string, url: string, body?: unknown, extra: { noCsrf?: boolean } = {}) => app.inject({
    method: method as "GET", url,
    headers: { ...(session ? { cookie: session.cookie, ...(extra.noCsrf ? {} : { "x-csrf-token": session.csrf }) } : {}), origin: ORIGIN, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
  const evidence = (label: string, r: { statusCode: number; headers: Record<string, unknown>; body: string }) =>
    console.log(`EVIDENCE ${label}: HTTP ${r.statusCode} cache-control=${String(r.headers["cache-control"])} body=${r.body}`);

  const rosterOf = () => [
    { username: "dana", name: "דנה כהן", nameEn: "Dana Cohen", role: "organizer", family: null, telegramLinked: false, lastLoginAt: null },
    { username: "noa", name: "נועה לוי", nameEn: "Noa Levi", role: "member", family: null, telegramLinked: false, lastLoginAt: null },
    { username: "lee", name: "לי", nameEn: "Lee", role: "member", family: null, telegramLinked: false, lastLoginAt: null },
    { username: "avi", name: "אבי", nameEn: "Avi Katz", role: "member", family: null, telegramLinked: false, lastLoginAt: null },
    { username: "avi2", name: "אבי שני", nameEn: "Avi Second", role: "member", family: null, telegramLinked: false, lastLoginAt: null },
    { username: "dan", name: "דן", nameEn: "Dan Stone", role: "member", family: null, telegramLinked: false, lastLoginAt: null },
  ];
  const reset = () => { seen.length = 0; roster = rosterOf(); sendersRoute = "ok"; siteSenders.clear(); putAnswer = null; };

  /** A trip with an owner, a member, a secondary organizer, a stranger and another trip's owner; presence rows for the senders given. */
  const fixture = async (options: { switchOn?: boolean; senders?: Array<{ name: string | null; ref?: string }> } = {}) => {
    const tripId = await mkTrip(pool, { title: "Alsace" });
    const ownerId = await mkUser(pool, "Dana Owner"); await mkMember(pool, tripId, ownerId, "owner");
    const member = await mkUser(pool, "Noa"); await mkMember(pool, tripId, member, "member");
    const secondary = await mkUser(pool, "Sec"); await mkMember(pool, tripId, secondary, "organizer");
    await pool.query("UPDATE control_plane.trip_memberships SET dashboard_access = false WHERE trip_id = $1 AND user_id = $2", [tripId, secondary]);
    const stranger = await mkUser(pool, "Stranger");
    const otherOwner = await mkUser(pool, "Other Owner"); const otherTrip = await mkTrip(pool, { title: "Elsewhere" }); await mkMember(pool, otherTrip, otherOwner, "owner");
    if (options.switchOn !== false) assert.ok((await setFeatureSwitch(pool, { switch: "whatsapp_identity_link", enabled: true, scope: "trip", trip: tripId, live: true, by: "test" })).ok);
    const rows: Array<{ id: string; ref: string }> = [];
    for (const sender of options.senders ?? []) {
      const ref = sender.ref ?? waSender().senderId;
      const id = `wip_${randomBytes(16).toString("hex")}`;
      await pool.query("INSERT INTO control_plane.whatsapp_chat_presence(id,trip_id,sender_id,first_seen_at,last_seen_at,display_name) VALUES ($1,$2,$3,'2026-12-01T10:00:00Z','2026-12-04T10:00:00Z',$4)", [id, tripId, ref, sender.name]);
      rows.push({ id, ref });
    }
    return {
      tripId, ownerId, member, secondary, stranger, otherTrip, rows,
      owner: await fullSession(ownerId), memberS: await fullSession(member), secondaryS: await fullSession(secondary), strangerS: await fullSession(stranger), otherOwnerS: await fullSession(otherOwner),
    };
  };
  const base = (tripId: string) => `/v1/trips/${tripId}`;
  const linksIn = async (tripId: string) => (await pool.query("SELECT * FROM control_plane.trip_person_links WHERE trip_id = $1 AND platform = 'whatsapp' ORDER BY created_at", [tripId])).rows;
  /** A body must never carry an id, a digest, a number, a chat, a group title or a prompt token. */
  const clean = (label: string, text: string, extra: string[] = []) => {
    for (const needle of [/wa_[0-9a-f]{32}/, new RegExp(PHONE), /@lid|@g\.us|@s\.whatsapp\.net/, /sha256:/, ...extra.map((e) => new RegExp(e))]) assert.ok(!needle.test(text), `${label} carries ${needle}`);
  };

  test("every route is classified 'account', so a Telegram-minted session is refused before any handler", () => {
    for (const key of [
      "GET /v1/trips/:id/whatsapp-people", "POST /v1/trips/:id/whatsapp-people/confirm-many", "POST /v1/trips/:id/whatsapp-people/:rowId/confirm",
      "POST /v1/trips/:id/whatsapp-people/:rowId/ignore", "POST /v1/trips/:id/whatsapp-people/:rowId/unignore",
      "GET /v1/trips/:id/whatsapp-identity-links", "DELETE /v1/trips/:id/whatsapp-identity-links/:linkId",
    ]) assert.equal(PORTAL_SCOPE_POLICY[key], "account", key);
  });

  test("AC-16: a scoped Telegram session is 403 on every route, no session is 401, a mutation without the CSRF header is 403; the gateway is never asked and nothing is written", async () => {
    reset();
    const f = await fixture({ senders: [{ name: "Noa Levi" }] });
    const scoped = await telegramSession(f.ownerId, f.tripId);
    const urls: Array<[string, string, unknown?]> = [
      ["GET", `${base(f.tripId)}/whatsapp-people`], ["GET", `${base(f.tripId)}/whatsapp-identity-links`],
      ["POST", `${base(f.tripId)}/whatsapp-people/${f.rows[0]!.id}/confirm`, { username: "noa" }], ["POST", `${base(f.tripId)}/whatsapp-people/confirm-many`, { pairs: [] }],
      ["POST", `${base(f.tripId)}/whatsapp-people/${f.rows[0]!.id}/ignore`, {}], ["DELETE", `${base(f.tripId)}/whatsapp-identity-links/tpl_${"0".repeat(32)}`],
    ];
    for (const [method, url, body] of urls) {
      const scopedResponse = await call(scoped, method, url, body);
      if (method === "GET" && url.endsWith("whatsapp-people")) evidence("scoped Telegram session GET whatsapp-people", scopedResponse);
      assert.equal(scopedResponse.statusCode, 403, `${method} ${url}`);
      assert.equal((await call(null, method, url, body)).statusCode, 401, `${method} ${url} without a session`);
      if (method !== "GET") assert.equal((await call(f.owner, method, url, body, { noCsrf: true })).statusCode, 403, `${method} ${url} without the CSRF header`);
    }
    assert.deepEqual(seen, [], "no request reached the gateway");
    assert.deepEqual(await linksIn(f.tripId), []);
  });

  test("AC-16: a member, a secondary organizer, a stranger, another trip's owner, a trip that does not exist and a trip with the switch off get ONE 404 before the gateway is asked", async () => {
    reset();
    const f = await fixture({ senders: [{ name: "Noa Levi" }] });
    const off = await fixture({ switchOn: false, senders: [{ name: "Noa Levi" }] });
    for (const [label, session] of [["member", f.memberS], ["secondary organizer", f.secondaryS], ["stranger", f.strangerS], ["another trip's owner", f.otherOwnerS]] as const) {
      const list = await call(session, "GET", `${base(f.tripId)}/whatsapp-people`);
      if (label === "stranger") evidence("non-member GET whatsapp-people", list);
      assert.equal(list.statusCode, 404, `${label} GET`);
      assert.deepEqual(list.json(), { error: "NOT_FOUND" });
      assert.equal((await call(session, "POST", `${base(f.tripId)}/whatsapp-people/${f.rows[0]!.id}/confirm`, { username: "noa" })).statusCode, 404, `${label} confirm`);
      assert.equal((await call(session, "POST", `${base(f.tripId)}/whatsapp-people/confirm-many`, { pairs: [{ rowId: f.rows[0]!.id, username: "noa" }] })).statusCode, 404, `${label} confirm-many`);
      assert.equal((await call(session, "POST", `${base(f.tripId)}/whatsapp-people/${f.rows[0]!.id}/ignore`, {})).statusCode, 404, `${label} ignore`);
      assert.equal((await call(session, "GET", `${base(f.tripId)}/whatsapp-identity-links`)).statusCode, 404, `${label} links`);
    }
    const offList = await call(off.owner, "GET", `${base(off.tripId)}/whatsapp-people`);
    evidence("owner GET whatsapp-people, switch off", offList);
    assert.equal(offList.statusCode, 404);
    assert.equal((await call(off.owner, "POST", `${base(off.tripId)}/whatsapp-people/${off.rows[0]!.id}/confirm`, { username: "noa" })).statusCode, 404);
    assert.equal((await call(off.owner, "GET", `${base(off.tripId)}/whatsapp-identity-links`)).statusCode, 404, "switch off and no links: the same single 404");
    assert.equal((await call(f.owner, "GET", `${base("trip_doesnotexist01")}/whatsapp-people`)).statusCode, 404);
    assert.equal((await call(f.owner, "GET", `${base(f.otherTrip)}/whatsapp-people`)).statusCode, 404, "an owner reading another trip's list");
    assert.deepEqual(seen, [], "no request reached the gateway");
    assert.deepEqual(await linksIn(f.tripId), []);
  });

  test("AC-5, AC-6: opening the list shows presence and the site's photo senders merged, each with at most one suggestion and its basis, writes NOTHING to the links or the site, and no number, id or digest is in the body", async () => {
    reset();
    const exact = waSender().senderId, similar = waSender().senderId, two = waSender().senderId, assigned = waSender().senderId, siteOnly = waSender().senderId, textOnly = waSender().senderId;
    const f = await fixture({ senders: [{ name: "Noa Levi", ref: exact }, { name: "Lee Someone", ref: similar }, { name: "Avi", ref: two }, { name: null, ref: textOnly }] });
    siteSenders.set(assigned, { username: "dan", name: null, ignored: false, photos: 3, lastPhotoAt: "2026-12-03T12:00:00.000Z" });
    siteSenders.set(siteOnly, { username: null, name: "Site Only", ignored: false, photos: 1, lastPhotoAt: "2026-12-02T12:00:00.000Z" });
    siteSenders.set(similar, { username: null, name: "Lee Someone", ignored: false, photos: 0, lastPhotoAt: null });
    const response = await call(f.owner, "GET", `${base(f.tripId)}/whatsapp-people`);
    evidence("owner GET whatsapp-people", response);
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["cache-control"], "private, no-store");
    clean("the list", response.body, ["Site Only\\b.*" + PHONE]);
    const list = response.json() as { rows: Array<{ id: string; displayName: string | null; photoCount: number | null; suggestion: { username: string; basis: string; name: string } | null; lastPhoto: string | null }>; hidden: unknown[]; travellers: Array<{ username: string }>; siteRead: boolean; rosterRead: boolean };
    assert.equal(list.siteRead, true);
    assert.equal(list.rosterRead, true);
    const byName = Object.fromEntries(list.rows.map((r) => [r.displayName ?? "(text only)", r]));
    assert.deepEqual(byName["Noa Levi"]!.suggestion, { username: "noa", name: "נועה לוי", nameEn: "Noa Levi", basis: "exact_name" });
    assert.deepEqual(byName["Lee Someone"]!.suggestion, { username: "lee", name: "לי", nameEn: "Lee", basis: "first_name" });
    assert.equal(byName["Avi"]!.suggestion, null, "two travellers called Avi: no suggestion");
    assert.equal(list.rows.find((r) => r.id === f.rows[3]!.id)!.suggestion, null, "a sender who only wrote text and has no name: no suggestion");
    const siteAssigned = list.rows.find((r) => r.suggestion?.basis === "site_assignment")!;
    assert.deepEqual(siteAssigned.suggestion, { username: "dan", name: "דן", nameEn: "Dan Stone", basis: "site_assignment" });
    assert.equal(siteAssigned.photoCount, 3);
    assert.equal(siteAssigned.lastPhoto, "2026-12-03T12:00:00.000Z");
    assert.ok(list.rows.some((r) => r.displayName === "Site Only"), "a photo sender the control plane never saw is on the list (the backfill)");
    assert.deepEqual(list.travellers.map((t) => t.username).sort(), ["avi", "avi2", "dan", "dana", "lee", "noa"], "the picker: every traveller with no WhatsApp link (a pick the site refuses is a 409, never a half link)");
    assert.deepEqual(await linksIn(f.tripId), [], "opening the list writes no link");
    assert.deepEqual(seen.filter((s) => s.method !== "GET"), [], "and writes nothing to the site");
    assert.equal(seen.filter((s) => /whatsapp-senders/.test(s.url) && s.method === "GET").length, 1);
  });

  test("AC-7: Confirm links the sender as `organizer_confirmed` (participant role, no account, the roster name), clears the WhatsApp name, sends no notice, and the People response then reads the sender as seen", async () => {
    reset();
    const ref = waSender().senderId;
    const f = await fixture({ senders: [{ name: "Noa Levi", ref }] });
    siteSenders.set(ref, { username: null, name: null, ignored: false, photos: 2, lastPhotoAt: null });
    const response = await call(f.owner, "POST", `${base(f.tripId)}/whatsapp-people/${f.rows[0]!.id}/confirm`, { username: "noa" });
    evidence("owner POST whatsapp-people/:rowId/confirm", response);
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json(), { status: "linked" });
    clean("the confirm answer", response.body);
    const [link] = await linksIn(f.tripId);
    assert.deepEqual(
      [link.telegram_user_id, link.participant_username, link.display_name, link.role, link.verified_via, link.account_user_id, link.platform],
      [ref, "noa", "נועה לוי", "participant", "organizer_confirmed", null, "whatsapp"],
    );
    assert.equal(siteSenders.get(ref)!.username, "noa", "the site holds it too");
    const put = seen.find((s) => s.method === "PUT")!;
    assert.deepEqual(JSON.parse(put.body), { username: "noa" });
    assert.equal(put.key, EXCHANGE_KEY);
    const [row] = (await pool.query("SELECT display_name, state FROM control_plane.whatsapp_chat_presence WHERE id = $1", [f.rows[0]!.id])).rows;
    assert.deepEqual([row.display_name, row.state], [null, "seen"], "the WhatsApp name is erased once decided");
    assert.equal((await pool.query("SELECT 1 FROM control_plane.notification_outbox WHERE trip_id = $1 AND notification_type = 'whatsapp_identity_claim_notice'", [f.tripId])).rowCount, 0, "an organizer's own confirmation sends no notice");
    // It is on the list of links this feature made, and off the list of senders waiting.
    const links = await call(f.owner, "GET", `${base(f.tripId)}/whatsapp-identity-links`);
    evidence("owner GET whatsapp-identity-links", links);
    assert.equal(links.statusCode, 200);
    clean("the links list", links.body);
    assert.deepEqual((links.json() as { links: Array<{ username: string; via: string; suspended: boolean }> }).links.map((l) => [l.username, l.via, l.suspended]), [["noa", "organizer_confirmed", false]]);
    // The site's organizer then marks the sender "not a member": the link is still listed (Release is the organizer's), now as suspended.
    await pool.query("UPDATE control_plane.whatsapp_chat_presence SET state = 'ignored', display_name = NULL, ignored_by = 'site', blocked_until = 'infinity' WHERE id = $1", [f.rows[0]!.id]);
    const paused = await call(f.owner, "GET", `${base(f.tripId)}/whatsapp-identity-links`);
    evidence("owner GET whatsapp-identity-links, the sender suspended by the site's Not a member", paused);
    clean("the links list, suspended", paused.body);
    assert.deepEqual((paused.json() as { links: Array<{ username: string; suspended: boolean }> }).links.map((l) => [l.username, l.suspended]), [["noa", true]]);
    await pool.query("UPDATE control_plane.whatsapp_chat_presence SET state = 'seen', ignored_by = NULL, blocked_until = NULL WHERE id = $1", [f.rows[0]!.id]);
    const after = (await call(f.owner, "GET", `${base(f.tripId)}/whatsapp-people`)).json() as { rows: Array<{ id: string }>; travellers: Array<{ username: string }> };
    assert.ok(!after.rows.some((r) => r.id === f.rows[0]!.id));
    assert.ok(!after.travellers.some((t) => t.username === "noa"), "the traveller is no longer offered");
    // Confirming the same sender again, or a taken traveller or a bad row, is refused and changes nothing.
    assert.equal((await call(f.owner, "POST", `${base(f.tripId)}/whatsapp-people/${f.rows[0]!.id}/confirm`, { username: "lee" })).statusCode, 409);
    assert.equal((await call(f.owner, "POST", `${base(f.tripId)}/whatsapp-people/wip_${"0".repeat(32)}/confirm`, { username: "lee" })).statusCode, 404);
    assert.equal((await call(f.owner, "POST", `${base(f.tripId)}/whatsapp-people/${f.rows[0]!.id}/confirm`, { username: "NOT valid" })).statusCode, 400);
    assert.equal((await linksIn(f.tripId)).length, 1);
  });

  test("AC-9: an organizer may confirm a sender as an organizer's traveller; the link carries no account, so the role derived from it is participant and no sign-in follows", async () => {
    reset();
    const ref = waSender().senderId;
    const f = await fixture({ senders: [{ name: "Dana Cohen", ref }] });
    const response = await call(f.owner, "POST", `${base(f.tripId)}/whatsapp-people/${f.rows[0]!.id}/confirm`, { username: "dana" });
    assert.equal(response.statusCode, 200, response.body);
    const [link] = await linksIn(f.tripId);
    assert.deepEqual([link.role, link.account_user_id], ["participant", null]);
    assert.deepEqual(await resolveWhatsAppPerson(pool, f.tripId, ref), { username: "dana", displayName: "דנה כהן", role: "participant" });
  });

  test("AC-8: Confirm all validates each pair as a single confirm: a changed suggestion, a first-name match, a forged traveller and a traveller since linked are refused with a reason, and the others still apply", async () => {
    reset();
    const [a, b, c, d, e] = [waSender().senderId, waSender().senderId, waSender().senderId, waSender().senderId, waSender().senderId];
    const f = await fixture({ senders: [{ name: "Noa Levi", ref: a }, { name: "Avi Katz", ref: b }, { name: "Lee Someone", ref: c }, { name: "Dana Cohen", ref: d }, { name: "Nobody", ref: e }] });
    siteSenders.set(e, { username: "avi2", name: null, ignored: false, photos: 0, lastPhotoAt: null }); // an organizer already assigned this sender on the site
    const ids = Object.fromEntries([a, b, c, d, e].map((ref, i) => [["a", "b", "c", "d", "e"][i]!, f.rows[i]!.id]));
    const response = await call(f.owner, "POST", `${base(f.tripId)}/whatsapp-people/confirm-many`, {
      pairs: [
        { rowId: ids.a, username: "noa" }, // exact: applied
        { rowId: ids.b, username: "noa" }, // forged: the server suggested avi for this row, not noa
        { rowId: ids.c, username: "lee" }, // first-name only: never in a bulk confirm
        { rowId: ids.d, username: "dana" }, // exact on an organizer's traveller: applied (an organizer's own click may link anyone)
        { rowId: ids.e, username: "avi2" }, // site_assignment: applied
        { rowId: ids.a, username: "noa" }, // the same row twice
        { rowId: `wip_${"0".repeat(32)}`, username: "avi" },
      ],
    });
    evidence("owner POST whatsapp-people/confirm-many", response);
    assert.equal(response.statusCode, 200, response.body);
    clean("confirm-many", response.body);
    const out = response.json() as { applied: string[]; refused: Array<{ rowId: string; reason: string }> };
    assert.deepEqual(out.applied.sort(), [ids.a!, ids.d!, ids.e!].sort());
    assert.deepEqual(Object.fromEntries(out.refused.map((r) => [r.rowId === ids.a ? "a-again" : r.rowId === ids.b ? "b" : r.rowId === ids.c ? "c" : "unknown", r.reason])), {
      "a-again": "DUPLICATE", b: "SUGGESTION_CHANGED", c: "WEAK_MATCH", unknown: "NOT_FOUND",
    });
    assert.deepEqual((await linksIn(f.tripId)).map((l) => l.participant_username).sort(), ["avi2", "dana", "noa"]);
    // Bad bodies are 400 before anything is read.
    for (const body of [{}, { pairs: [] }, { pairs: "x" }, { pairs: [{ rowId: 1, username: "noa" }] }, { pairs: [{ rowId: ids.b, username: "BAD NAME" }] }, { pairs: Array.from({ length: 101 }, () => ({ rowId: ids.b, username: "avi" })) }]) {
      assert.equal((await call(f.owner, "POST", `${base(f.tripId)}/whatsapp-people/confirm-many`, body)).statusCode, 400, JSON.stringify(body).slice(0, 60));
    }
  });

  test("F3: two senders whose names both match one traveller are both marked contested; neither is in \"Confirm all\" (the server refuses both), and a single confirm still works", async () => {
    reset();
    const [real, twin, other] = [waSender().senderId, waSender().senderId, waSender().senderId];
    const f = await fixture({ senders: [{ name: "Noa Levi", ref: real }, { name: "noa  LEVI", ref: twin }, { name: "Avi Katz", ref: other }] });
    const list = (await call(f.owner, "GET", `${base(f.tripId)}/whatsapp-people`)).json() as { rows: Array<{ id: string; contested: boolean; suggestion: { username: string } | null }> };
    assert.deepEqual(list.rows.map((r) => [r.id, r.contested, r.suggestion?.username]).sort(), [
      [f.rows[0]!.id, true, "noa"], [f.rows[1]!.id, true, "noa"], [f.rows[2]!.id, false, "avi"],
    ].sort());
    const response = await call(f.owner, "POST", `${base(f.tripId)}/whatsapp-people/confirm-many`, { pairs: [
      { rowId: f.rows[1]!.id, username: "noa" }, { rowId: f.rows[0]!.id, username: "noa" }, { rowId: f.rows[2]!.id, username: "avi" },
    ] });
    evidence("owner POST confirm-many with two rows matching one traveller", response);
    const out = response.json() as { applied: string[]; refused: Array<{ rowId: string; reason: string }> };
    assert.deepEqual(out.applied, [f.rows[2]!.id]);
    assert.deepEqual(out.refused.map((r) => r.reason).sort(), ["CONTESTED", "CONTESTED"]);
    assert.deepEqual((await linksIn(f.tripId)).map((l) => l.participant_username), ["avi"], "neither twin was linked");
    assert.equal((await call(f.owner, "POST", `${base(f.tripId)}/whatsapp-people/${f.rows[0]!.id}/confirm`, { username: "noa" })).statusCode, 200, "the organizer's own pick of the right one still works");
  });

  test("F1: the site's \"not a member\" is copied onto the control plane's row when the list is opened: the sender moves to Hidden, name erased, and `ignored` alone keeps prompts away (the follow writes no block of its own: N3)", async () => {
    reset();
    const ref = waSender().senderId;
    const f = await fixture({ senders: [{ name: "The Driver", ref }] });
    siteSenders.set(ref, { username: null, name: null, ignored: true, photos: 0, lastPhotoAt: null });
    const list = (await call(f.owner, "GET", `${base(f.tripId)}/whatsapp-people`)).json() as { rows: unknown[]; hidden: Array<{ id: string }> };
    assert.deepEqual(list.rows, []);
    assert.deepEqual(list.hidden.map((h) => h.id), [f.rows[0]!.id]);
    const [row] = (await pool.query("SELECT state, display_name, blocked_until FROM control_plane.whatsapp_chat_presence WHERE id = $1", [f.rows[0]!.id])).rows;
    assert.deepEqual([row.state, row.display_name, String(row.blocked_until)], ["ignored", null, "null"]);
    // A confirm of that sender is refused by the site's own rule even if the organizer's request names a traveller.
    putAnswer = { status: 409, body: { error: "sender_ignored" } };
    assert.notEqual((await call(f.owner, "POST", `${base(f.tripId)}/whatsapp-people/${f.rows[0]!.id}/confirm`, { username: "noa" })).statusCode, 200);
    assert.deepEqual(await linksIn(f.tripId), []);
  });

  test("AC-22: a site or gateway without the routes (404) shows presence rows without the site columns, and a confirm there changes nothing", async () => {
    reset();
    sendersRoute = "missing";
    const ref = waSender().senderId;
    const f = await fixture({ senders: [{ name: "Noa Levi", ref }] });
    const response = await call(f.owner, "GET", `${base(f.tripId)}/whatsapp-people`);
    assert.equal(response.statusCode, 200);
    const list = response.json() as { rows: Array<{ photoCount: number | null; suggestion: { basis: string } | null }>; siteRead: boolean };
    assert.equal(list.siteRead, false);
    assert.equal(list.rows.length, 1);
    assert.equal(list.rows[0]!.photoCount, null);
    assert.equal(list.rows[0]!.suggestion!.basis, "exact_name", "the name suggestion still works from the roster");
    const confirm = await call(f.owner, "POST", `${base(f.tripId)}/whatsapp-people/${f.rows[0]!.id}/confirm`, { username: "noa" });
    evidence("owner POST confirm on a site without the routes", confirm);
    assert.equal(confirm.statusCode, 502);
    assert.deepEqual(confirm.json(), { error: "SITE_UNREACHABLE" });
    assert.deepEqual(await linksIn(f.tripId), [], "half a link is never written");
    // A roster that cannot be read: no suggestions, nothing to pick, and a confirm is refused.
    sendersRoute = "ok";
    roster = "down";
    const blind = (await call(f.owner, "GET", `${base(f.tripId)}/whatsapp-people`)).json() as { rosterRead: boolean; travellers: unknown[]; rows: Array<{ suggestion: unknown }> };
    assert.equal(blind.rosterRead, false);
    assert.deepEqual(blind.travellers, []);
    assert.equal(blind.rows[0]!.suggestion, null);
    assert.equal((await call(f.owner, "POST", `${base(f.tripId)}/whatsapp-people/${f.rows[0]!.id}/confirm`, { username: "noa" })).statusCode, 502);
    assert.deepEqual(await linksIn(f.tripId), []);
  });

  test("\"Not a member\" hides a sender (name erased, no prompt), is reversible from Hidden, and a linked sender cannot be hidden", async () => {
    reset();
    const [a, b] = [waSender().senderId, waSender().senderId];
    const f = await fixture({ senders: [{ name: "The Driver", ref: a }, { name: "Noa Levi", ref: b }] });
    const ignore = await call(f.owner, "POST", `${base(f.tripId)}/whatsapp-people/${f.rows[0]!.id}/ignore`, {});
    assert.equal(ignore.statusCode, 200, ignore.body);
    const [row] = (await pool.query("SELECT display_name, state, blocked_until FROM control_plane.whatsapp_chat_presence WHERE id = $1", [f.rows[0]!.id])).rows;
    assert.deepEqual([row.display_name, row.state, String(row.blocked_until)], [null, "ignored", "Infinity"]);
    const list = (await call(f.owner, "GET", `${base(f.tripId)}/whatsapp-people`)).json() as { rows: Array<{ id: string }>; hidden: Array<{ id: string }> };
    assert.deepEqual(list.rows.map((r) => r.id), [f.rows[1]!.id]);
    assert.deepEqual(list.hidden.map((r) => r.id), [f.rows[0]!.id]);
    clean("hidden list", JSON.stringify(list));
    assert.equal((await call(f.owner, "POST", `${base(f.tripId)}/whatsapp-people/${f.rows[0]!.id}/unignore`, {})).statusCode, 200);
    assert.equal((await pool.query("SELECT state FROM control_plane.whatsapp_chat_presence WHERE id = $1", [f.rows[0]!.id])).rows[0].state, "seen");
    assert.equal((await call(f.owner, "POST", `${base(f.tripId)}/whatsapp-people/${f.rows[1]!.id}/confirm`, { username: "noa" })).statusCode, 200);
    assert.equal((await call(f.owner, "POST", `${base(f.tripId)}/whatsapp-people/${f.rows[1]!.id}/ignore`, {})).statusCode, 409, "a linked sender is not a visitor");
    assert.equal((await call(f.owner, "POST", `${base(f.tripId)}/whatsapp-people/wip_${"0".repeat(32)}/ignore`, {})).statusCode, 404);
  });

  test("AC-15: Release deletes the link, clears the site's assignment only if it still names that sender's traveller, offers the traveller again, blocks the sender from prompts, sends nothing; again, or another trip's id, is a 404 that changes nothing", async () => {
    reset();
    const ref = waSender().senderId;
    const f = await fixture({ senders: [{ name: "Noa Levi", ref }] });
    const other = await fixture({ senders: [] });
    assert.equal((await call(f.owner, "POST", `${base(f.tripId)}/whatsapp-people/${f.rows[0]!.id}/confirm`, { username: "noa" })).statusCode, 200);
    const [link] = await linksIn(f.tripId);
    seen.length = 0;
    // Another trip's owner, with this trip's link id: a 404 that changes nothing.
    assert.equal((await call(other.owner, "DELETE", `${base(other.tripId)}/whatsapp-identity-links/${link.id}`)).statusCode, 404);
    assert.equal((await linksIn(f.tripId)).length, 1);
    const released = await call(f.owner, "DELETE", `${base(f.tripId)}/whatsapp-identity-links/${link.id}`);
    evidence("owner DELETE whatsapp-identity-links/:linkId", released);
    assert.equal(released.statusCode, 200);
    assert.deepEqual(released.json(), { status: "released" });
    assert.deepEqual(await linksIn(f.tripId), []);
    assert.equal(siteSenders.get(ref)!.username, null, "the site's assignment was cleared");
    const del = seen.find((s) => s.method === "DELETE")!;
    assert.deepEqual(JSON.parse(del.body), { username: "noa" });
    const blocked = (await pool.query("SELECT blocked_until FROM control_plane.whatsapp_chat_presence WHERE trip_id = $1 AND sender_id = $2", [f.tripId, ref])).rows[0];
    assert.equal(String(blocked.blocked_until), "Infinity", "that sender is not asked again on this trip");
    const listed = (await call(f.owner, "GET", `${base(f.tripId)}/whatsapp-people`)).json() as { rows: unknown[]; travellers: Array<{ username: string }> };
    assert.equal(listed.rows.length, 1, "the sender is back on the list as a row to decide");
    assert.ok(listed.travellers.some((t) => t.username === "noa"), "and the traveller is offered again");
    assert.equal((await pool.query("SELECT 1 FROM control_plane.notification_outbox WHERE trip_id = $1", [f.tripId])).rowCount, 0, "nothing is sent to the released person");
    assert.equal((await call(f.owner, "DELETE", `${base(f.tripId)}/whatsapp-identity-links/${link.id}`)).statusCode, 404, "releasing again");
    // An organizer re-assigned the sender on the site since: Release clears only what is this link's.
    assert.equal((await call(f.owner, "POST", `${base(f.tripId)}/whatsapp-people/${f.rows[0]!.id}/confirm`, { username: "lee" })).statusCode, 200);
    siteSenders.set(ref, { ...siteSenders.get(ref)!, username: "avi" });
    const [second] = await linksIn(f.tripId);
    assert.equal((await call(f.owner, "DELETE", `${base(f.tripId)}/whatsapp-identity-links/${second.id}`)).statusCode, 200);
    assert.equal(siteSenders.get(ref)!.username, "avi", "an assignment that is no longer this link's is left alone");
  });

  test("AC-15, F-participant-only: Release is for links this feature made with no account and no private binding; an owner's own link, a dashboard-code link and a link with a binding are not listed and cannot be released by id", async () => {
    reset();
    const f = await fixture({});
    const owned = uid("tpl"), dash = uid("tpl"), bound = uid("tpl");
    const [s1, s2, s3] = [waSender(), waSender(), waSender()];
    await pool.query("INSERT INTO control_plane.trip_person_links(id,trip_id,telegram_user_id,participant_username,display_name,role,verified_via,platform,account_user_id) VALUES ($1,$2,$3,'dana','Dana','participant','dashboard_code','whatsapp',$4)", [owned, f.tripId, s1.senderId, f.ownerId]);
    await pool.query("INSERT INTO control_plane.trip_person_links(id,trip_id,telegram_user_id,participant_username,display_name,role,verified_via,platform) VALUES ($1,$2,$3,'noa','Noa','participant','dashboard_code','whatsapp')", [dash, f.tripId, s2.senderId]);
    await pool.query("INSERT INTO control_plane.trip_person_links(id,trip_id,telegram_user_id,participant_username,display_name,role,verified_via,platform) VALUES ($1,$2,$3,'lee','Lee','participant','organizer_confirmed','whatsapp')", [bound, f.tripId, s3.senderId]);
    await openBinding(pool, { tripId: f.tripId, chatId: s3.chatId, platform: "whatsapp", transportAddress: "100000000000777@lid" });
    const list = (await call(f.owner, "GET", `${base(f.tripId)}/whatsapp-identity-links`)).json() as { links: unknown[] };
    assert.deepEqual(list.links, []);
    for (const id of [owned, dash, bound]) assert.equal((await call(f.owner, "DELETE", `${base(f.tripId)}/whatsapp-identity-links/${id}`)).statusCode, 404, id);
    assert.equal((await linksIn(f.tripId)).length, 3);
    assert.equal((await call(f.owner, "DELETE", `${base(f.tripId)}/whatsapp-identity-links/not-an-id`)).statusCode, 404);
  });

  test("the way back: with the switch OFF a trip that HAS links still lists and Releases them (the site is not asked to list); a stranger and a trip without links get the 404", async () => {
    reset();
    const ref = waSender().senderId;
    const f = await fixture({ senders: [{ name: "Noa Levi", ref }] });
    assert.equal((await call(f.owner, "POST", `${base(f.tripId)}/whatsapp-people/${f.rows[0]!.id}/confirm`, { username: "noa" })).statusCode, 200);
    assert.ok((await setFeatureSwitch(pool, { switch: "whatsapp_identity_link", enabled: false, scope: "trip", trip: f.tripId, live: true, by: "test" })).ok);
    const [link] = await linksIn(f.tripId);
    seen.length = 0;
    const list = await call(f.owner, "GET", `${base(f.tripId)}/whatsapp-identity-links`);
    evidence("owner GET whatsapp-identity-links, switch OFF but a link exists", list);
    assert.equal(list.statusCode, 200);
    assert.equal((list.json() as { links: unknown[] }).links.length, 1);
    assert.deepEqual(seen, [], "with the switch off the trip site is not asked at all to list");
    assert.equal((await call(f.owner, "GET", `${base(f.tripId)}/whatsapp-people`)).statusCode, 404, "the who-is-who list itself is off");
    assert.equal((await call(f.strangerS, "GET", `${base(f.tripId)}/whatsapp-identity-links`)).statusCode, 404);
    assert.equal((await call(f.owner, "DELETE", `${base(f.tripId)}/whatsapp-identity-links/${link.id}`)).statusCode, 200);
    assert.equal((await call(f.owner, "GET", `${base(f.tripId)}/whatsapp-identity-links`)).statusCode, 404, "nothing left to show: the same 404 as a trip that never had one");
  });

  test("AC-18: a link whose traveller left the roster is deleted at the next successful roster read; a roster that fails (or is empty) deletes nothing", async () => {
    reset();
    const ref = waSender().senderId;
    const f = await fixture({ senders: [{ name: "Lee", ref }] });
    assert.equal((await call(f.owner, "POST", `${base(f.tripId)}/whatsapp-people/${f.rows[0]!.id}/confirm`, { username: "lee" })).statusCode, 200);
    roster = "down";
    assert.equal((await call(f.owner, "GET", `${base(f.tripId)}/whatsapp-identity-links`)).statusCode, 200);
    assert.equal((await linksIn(f.tripId)).length, 1, "a failed read deletes nothing");
    roster = [];
    await call(f.owner, "GET", `${base(f.tripId)}/whatsapp-identity-links`);
    assert.equal((await linksIn(f.tripId)).length, 1, "an empty roster is not 'everyone left'");
    roster = rosterOf().filter((p) => p.username !== "lee");
    await call(f.owner, "GET", `${base(f.tripId)}/whatsapp-identity-links`);
    assert.deepEqual(await linksIn(f.tripId), [], "the traveller was removed on the site: the link does not outlive them");
  });

  test("AC-17: the People response gains only `whatsappChat` (and only with the switch on); the roster route's closed field list is unchanged", async () => {
    reset();
    const f = await fixture({});
    assert.ok((await setFeatureSwitch(pool, { switch: "dashboard_v2", enabled: true, scope: "trip", trip: f.tripId, live: true, by: "test" })).ok);
    const people = await call(f.owner, "GET", `${base(f.tripId)}/people`);
    assert.equal(people.statusCode, 200, people.body);
    evidence("owner GET people, switch on", people);
    const first = (people.json() as { people: Array<Record<string, unknown>> }).people[0]!;
    assert.deepEqual(Object.keys(first).sort(), ["family", "joined", "name", "role", "site", "telegram", "username", "whatsapp", "whatsappChat"]);
    clean("people", people.body);
    assert.ok((await setFeatureSwitch(pool, { switch: "whatsapp_identity_link", enabled: false, scope: "trip", trip: f.tripId, live: true, by: "test" })).ok);
    const off = (await call(f.owner, "GET", `${base(f.tripId)}/people`)).json() as { people: Array<Record<string, unknown>> };
    assert.deepEqual(Object.keys(off.people[0]!).sort(), ["family", "joined", "name", "role", "site", "telegram", "username", "whatsapp"], "the WhatsApp feature adds nothing to it with the switch off (`joined` is People Add/Remove, x-dashboard-user-pages S6)");
  });
});
