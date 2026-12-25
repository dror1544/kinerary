/**
 * Add a person, New link and Remove, from the dashboard's People panel (docs/specs/sprint-9/x-dashboard-user-pages.md, S6: AC-20, AC-21, AC-22).
 *
 *   POST /v1/trips/:id/people                    { name, role: traveller|organizer, age: adult|child }   201 { person, invite, joinUrl }
 *   POST /v1/trips/:id/people/:username/link     a new link for a traveller who has not joined           201
 *   POST /v1/trips/:id/people/remove             { kind: traveller, username } | { kind: membership, id } | { kind: invite, id }
 *
 * The trip site is a real HTTP server on a loopback port that keeps its own traveller list, records every request and, when a DELETE
 * arrives, reads this database at that moment: that is how "the site is the LAST step" is proved rather than asserted. The matrix is the
 * one the brief names: owner, co-organizer (the dashboard), secondary organizer, member, stranger, the agent key and a Telegram-minted session.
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
import { sha256, type PortalDependencies } from "../src/portal.js";
import { TEST_BOT_TOKEN, launchFields, signedInitData } from "./support/mini-app-init-data.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { freshDatabase, mkMember, mkTrip, mkUser, uid } from "./support/whatsapp-fixture.js";

const SKIP = !testDatabaseUrl();
const ORIGIN = "http://portal.example.test";
const EXCHANGE_KEY = "exchange-key";
const hex = () => randomBytes(8).toString("hex");

const profile = validateArchitectureProfile({
  version: 1, environment: "test", public_api: { bind_host: "127.0.0.1", port: 4310 },
  worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: 4311 },
  database: { connection_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
  adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" },
  test_resources: { enabled: false },
});

type Roster = Array<{ username: string; name: string; role: "organizer" | "member" }>;
type Seen = { method: string; url: string; key: string | undefined; body: string };

describe("dashboard_v2: Add a person, New link and Remove", { skip: SKIP }, () => {
  let pool: pg.Pool;
  let gateway: http.Server;
  let gatewayOrigin = "";
  const seen: Seen[] = [];
  // What the trip site holds, and how it answers.
  let roster: Roster = [];
  const takenNames = new Set<string>();
  let siteBroken = false;
  // A trip site from before this feature: it has neither new route.
  let siteOld = false;
  // The trip site's list cannot be read.
  let rosterDown = false;
  // What this database said at the moment the site was told to delete a traveller.
  const dbAtSiteDelete: Array<{ username: string; membershipStatus: string | null }> = [];
  const provisioned: string[] = [];
  const removedEvents: unknown[] = [];

  const makeApp = (extra: Partial<PortalDependencies> = {}) => buildApp(profile, {
    portal: {
      db: pool, runtimeAccounts: { participantExists: async () => true, provisionParticipant: async (input: { runtimeUsername: string }) => { provisioned.push(input.runtimeUsername); } },
      publicOrigin: ORIGIN, runtimeOrigin: gatewayOrigin, runtimeExchangeKey: EXCHANGE_KEY,
      runtimeUpstreamHostSuffixes: ["internal"], telegramBotUsername: "kinerary_bot", sessionTtlSeconds: 3600,
      enrollmentTtlSeconds: 3600, approvalTtlSeconds: 3600,
      telegramMiniApp: { botToken: TEST_BOT_TOKEN, maxAgeSeconds: 300, enabled: () => true },
      emailAuthLog: () => {},
      afterPersonRemoved: async (event: unknown) => { removedEvents.push(event); },
      ...extra,
    } as PortalDependencies,
  });
  let app: ReturnType<typeof makeApp>;

  before(async () => {
    gateway = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks).toString();
      seen.push({ method: req.method ?? "", url: req.url ?? "", key: req.headers["x-api-key"] as string | undefined, body });
      const reply = (status: number, payload: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(payload)); };
      const url = req.url ?? "";
      const tripId = url.match(/^\/internal\/t\/([^/]+)/)?.[1] ?? "";
      if (siteBroken && req.method !== "GET") return reply(500, { error: "boom" });
      if (siteOld && req.method !== "GET") return reply(404, { error: "Not found" });
      if (req.method === "GET" && url.endsWith("/participants") && rosterDown) return reply(500, { error: "boom" });
      if (req.method === "GET" && url.endsWith("/participants")) {
        return reply(200, { participants: roster.map((p) => ({ ...p, nameEn: null, family: null, telegramLinked: false, lastLoginAt: null })) });
      }
      if (req.method === "POST" && url.endsWith("/participants/create")) {
        const input = JSON.parse(body) as { username: string; name: string };
        const held = roster.find((p) => p.username === input.username);
        if (held?.role === "organizer") return reply(403, { error: "organizer_username" });
        if (takenNames.has(input.username) || held) return reply(409, { error: "username_taken" });
        roster.push({ username: input.username, name: input.name, role: "member" });
        return reply(200, { ok: true, username: input.username });
      }
      const del = url.match(/^\/internal\/t\/[^/]+\/participants\/([^/]+)$/);
      if (req.method === "DELETE" && del) {
        const username = decodeURIComponent(del[1]!);
        const status = await pool.query<{ status: string }>(
          `SELECT m.status FROM control_plane.trip_memberships m
             JOIN control_plane.site_invites i ON i.trip_id = m.trip_id AND i.redeemed_by = m.user_id
            WHERE m.trip_id = $1 AND i.runtime_username = $2 ORDER BY m.created_at DESC LIMIT 1`, [tripId, username]);
        dbAtSiteDelete.push({ username, membershipStatus: status.rows[0]?.status ?? null });
        const found = roster.find((p) => p.username === username);
        if (!found) return reply(404, { error: "user_not_found" });
        if (found.role === "organizer") return reply(409, { error: "cannot_remove_organizer" });
        roster = roster.filter((p) => p.username !== username);
        return reply(200, { ok: true, username });
      }
      return reply(404, { error: "x" });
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
    return sessionFromCookies(response.headers["set-cookie"] as string[]);
  }
  const sessionFromCookies = (setCookie: string[] | string | undefined): Sess => {
    const cookies = ([] as string[]).concat(setCookie ?? []);
    const pick = (name: string) => decodeURIComponent(cookies.find((c) => c.startsWith(`${name}=`))!.split(";")[0]!.slice(name.length + 1));
    return { cookie: `kit_session=${pick("kit_session")}; kit_csrf=${pick("kit_csrf")}`, csrf: pick("kit_csrf") };
  };
  const post = (session: Sess | null, url: string, payload?: unknown, headers: Record<string, string> = {}) => app.inject({
    method: "POST", url, payload: JSON.stringify(payload === undefined ? {} : payload),
    headers: { "content-type": "application/json", origin: ORIGIN, ...(session ? { cookie: session.cookie, "x-csrf-token": session.csrf } : {}), ...headers },
  });
  const get = (session: Sess | null, url: string) => app.inject({ method: "GET", url, headers: { ...(session ? { cookie: session.cookie } : {}), origin: ORIGIN } });
  const evidence = (label: string, r: { statusCode: number; body: string }) => console.log(`EVIDENCE ${label}: HTTP ${r.statusCode} body=${r.body.replace(/token=[A-Za-z0-9_-]+/g, "token=<redacted>")}`);
  const setSwitch = async (tripId: string, enabled: boolean) => {
    const result = await setFeatureSwitch(pool, { switch: "dashboard_v2", enabled, scope: "trip", trip: tripId, live: true, by: "test" });
    if (!result.ok) throw new Error(`could not set the switch: ${JSON.stringify(result)}`);
  };
  const tokenOf = (joinUrl: string) => joinUrl.split("#token=")[1]!;
  const redeem = (token: string, password = "correct horse battery") => app.inject({
    method: "POST", url: "/v1/site-invites/redeem", headers: { "content-type": "application/json", origin: ORIGIN },
    payload: JSON.stringify({ token, method: "password", password }),
  });

  /**
   * One trip: the owner (Dana, who is the site's organizer row), a co-organizer with the dashboard (Olive), a SECONDARY organizer (Sam, no
   * dashboard), a member who joined (Noa), a stranger with an account, and the trip site's list.
   */
  const fixture = async (opts: { switchOn?: boolean } = {}) => {
    const tripId = await mkTrip(pool, { title: "Alsace" });
    const ownerId = await mkUser(pool, "Dana Owner"); const ownerMembership = await mkMember(pool, tripId, ownerId, "owner");
    const coId = await mkUser(pool, "Olive Organizer"); const coMembership = await mkMember(pool, tripId, coId, "organizer");
    const secondaryId = await mkUser(pool, "Sam Secondary"); const secondaryMembership = await mkMember(pool, tripId, secondaryId, "organizer");
    await pool.query("UPDATE control_plane.trip_memberships SET dashboard_access = false WHERE id = $1", [secondaryMembership]);
    const secondaryRow = uid("tso");
    await pool.query(
      "INSERT INTO control_plane.trip_secondary_organizers(id,trip_id,user_id,telegram_subject_digest,telegram_first_name,telegram_username,added_by) VALUES ($1,$2,$3,$4,'Sami','sami_handle',$5)",
      [secondaryRow, tripId, secondaryId, digestTelegramId(`5550${Math.floor(Math.random() * 1e6)}`), ownerId]);
    const noaId = await mkUser(pool, "Noa Account"); await mkMember(pool, tripId, noaId, "member");
    await pool.query(
      `INSERT INTO control_plane.site_invites(id,trip_id,created_by,intended_display_name,runtime_username,token_digest,state,expires_at,redeemed_by,redeemed_at)
       VALUES ($1,$2,$3,'Noa','noa',$4,'redeemed',now() + interval '1 day',$5,now())`, [uid("invite"), tripId, ownerId, sha256(`invite-${hex()}`), noaId]);
    const strangerId = await mkUser(pool, "Stranger");
    const otherTrip = await mkTrip(pool, { title: "Elsewhere" });
    await mkMember(pool, otherTrip, strangerId, "owner");
    if (opts.switchOn !== false) await setSwitch(tripId, true);
    roster = [{ username: "dana", name: "Dana", role: "organizer" }, { username: "noa", name: "Noa", role: "member" }];
    takenNames.clear(); siteBroken = false; siteOld = false; rosterDown = false; seen.length = 0; dbAtSiteDelete.length = 0; provisioned.length = 0; removedEvents.length = 0;
    return {
      tripId, ownerId, coId, secondaryId, noaId, strangerId, ownerMembership, coMembership, secondaryMembership, secondaryRow,
      owner: await fullSession(ownerId), co: await fullSession(coId), secondary: await fullSession(secondaryId), member: await fullSession(noaId), stranger: await fullSession(strangerId),
    };
  };
  const PEOPLE = (tripId: string) => `/v1/trips/${tripId}/people`;
  const REMOVE = (tripId: string) => `/v1/trips/${tripId}/people/remove`;
  const invitesOf = async (tripId: string) => (await pool.query("SELECT id, runtime_username, state, role, age_group, intended_display_name, expires_at, created_by FROM control_plane.site_invites WHERE trip_id = $1 ORDER BY created_at, id", [tripId])).rows;
  const membershipStatus = async (userId: string, tripId: string) => (await pool.query("SELECT status, role, dashboard_access, runtime_access FROM control_plane.trip_memberships WHERE trip_id = $1 AND user_id = $2", [tripId, userId])).rows[0];

  // ── Add ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  test("AC-20: Add a person with a new name makes the traveller on the trip site and the invite in ONE request", async () => {
    const f = await fixture();
    const r = await post(f.owner, PEOPLE(f.tripId), { name: "Maya Levi", role: "traveller", age: "child" });
    evidence("owner adds a traveller", r);
    assert.equal(r.statusCode, 201);
    assert.equal(r.headers["cache-control"], "private, no-store");
    const body = r.json();
    assert.equal(body.person.role, "traveller");
    assert.equal(body.person.name, "Maya Levi");
    assert.match(body.person.username, /^maya-levi$/);
    assert.equal(body.invite.status, "unused");
    assert.match(body.joinUrl, new RegExp(`^${ORIGIN}/join#token=[A-Za-z0-9_-]{43}$`));
    // On the trip site: exactly one request, with the exchange key, carrying the username this side chose.
    const creates = seen.filter((s) => s.method === "POST");
    assert.equal(creates.length, 1);
    assert.deepEqual([creates[0]!.url, creates[0]!.key], [`/internal/t/${f.tripId}/participants/create`, EXCHANGE_KEY]);
    assert.deepEqual(JSON.parse(creates[0]!.body), { tripId: f.tripId, username: "maya-levi", name: "Maya Levi" });
    assert.ok(roster.some((p) => p.username === "maya-levi" && p.role === "member"));
    // And the invite, 7 days, a member's, with the age group; only its digest is stored.
    const invite = (await invitesOf(f.tripId)).find((row) => row.runtime_username === "maya-levi")!;
    assert.deepEqual([invite.state, invite.role, invite.age_group, invite.intended_display_name], ["unused", "member", "child", "Maya Levi"]);
    const days = (invite.expires_at.getTime() - Date.now()) / 86_400_000;
    assert.ok(days > 6.99 && days <= 7.001, `works 7 days, was ${days}`);
    const stored = await pool.query("SELECT token_digest FROM control_plane.site_invites WHERE id = $1", [invite.id]);
    assert.equal(stored.rows[0].token_digest, sha256(tokenOf(body.joinUrl)));
    assert.ok(!JSON.stringify(stored.rows).includes(tokenOf(body.joinUrl)), "the token itself is not stored");
  });

  test("AC-20: the link works once; a second redemption is refused with a SENTENCE, not a code", async () => {
    const f = await fixture();
    const link = (await post(f.owner, PEOPLE(f.tripId), { name: "Maya Levi", role: "traveller", age: "adult" })).json().joinUrl as string;
    const first = await redeem(tokenOf(link));
    evidence("first redemption", first);
    assert.equal(first.statusCode, 200);
    assert.deepEqual(provisioned, ["maya-levi"], "the traveller is bound on the site");
    const second = await redeem(tokenOf(link), "another password 1");
    evidence("second redemption", second);
    assert.equal(second.statusCode, 404);
    const body = second.json();
    assert.match(body.message, /already been used/);
    assert.match(body.message, /ask the organizer for a new one/i);
    assert.ok(/\s/.test(body.message) && !/^[A-Z_]+$/.test(body.message), "a sentence");
    assert.deepEqual(provisioned, ["maya-levi"], "nothing else was bound");
  });

  test("AC-21: a traveller link grants member and no more, whatever the request says; no route reads a role for it", async () => {
    const f = await fixture();
    const link = (await post(f.owner, PEOPLE(f.tripId), { name: "Maya Levi", role: "traveller", age: "adult", extra: "organizer", dashboard_access: true })).json().joinUrl as string;
    const r = await redeem(tokenOf(link));
    assert.equal(r.statusCode, 200);
    const user = (await pool.query("SELECT redeemed_by FROM control_plane.site_invites WHERE runtime_username = 'maya-levi' AND trip_id = $1", [f.tripId])).rows[0].redeemed_by as string;
    assert.deepEqual(await membershipStatus(user, f.tripId), { status: "active", role: "member", dashboard_access: false, runtime_access: true });
    // The older invite route (the one the dashboard's Members panel uses) cannot make an organizer link either.
    const old = await post(f.owner, `/v1/trips/${f.tripId}/site-invites`, { displayName: "Tal", runtimeUsername: "tal", role: "organizer" });
    assert.equal(old.statusCode, 201);
    assert.equal((await invitesOf(f.tripId)).find((row) => row.runtime_username === "tal")!.role, "member");
  });

  test("AC-21: an organizer link redeemed by a new person makes them an organizer of THIS trip only, with the secondary-organizer limits", async () => {
    const f = await fixture();
    const made = await post(f.owner, PEOPLE(f.tripId), { name: "Rina Cohen", role: "organizer", age: "adult" });
    evidence("owner adds an organizer", made);
    assert.equal(made.statusCode, 201);
    assert.equal(made.json().person.username, null, "no traveller is made for an organizer");
    assert.equal(seen.filter((s) => s.method === "POST").length, 0, "the trip site is not asked to make anyone");
    const inspect = await app.inject({ method: "POST", url: "/v1/site-invites/inspect", headers: { "content-type": "application/json", origin: ORIGIN }, payload: JSON.stringify({ token: tokenOf(made.json().joinUrl) }) });
    assert.equal(inspect.json().role, "organizer", "the join page can say what the link makes the person");
    assert.match(inspect.json().runtimeUsername, /^organizer-[0-9a-f]{12}$/, "a sign-in name made for the link, not a traveller");
    assert.ok(!roster.some((p) => p.username === inspect.json().runtimeUsername), "and nobody of that name on the trip site");
    const redeemed = await redeem(tokenOf(made.json().joinUrl));
    evidence("organizer link redeemed", redeemed);
    assert.equal(redeemed.statusCode, 200);
    assert.deepEqual(provisioned, [], "no traveller is bound on the site for an organizer");
    const invite = (await invitesOf(f.tripId)).find((row) => row.role === "organizer")!;
    assert.equal(invite.state, "redeemed");
    const userId = (await pool.query("SELECT redeemed_by FROM control_plane.site_invites WHERE id = $1", [invite.id])).rows[0].redeemed_by as string;
    assert.deepEqual(await membershipStatus(userId, f.tripId), { status: "active", role: "organizer", dashboard_access: false, runtime_access: true });
    const memberships = await pool.query("SELECT trip_id FROM control_plane.trip_memberships WHERE user_id = $1", [userId]);
    assert.deepEqual(memberships.rows.map((row) => row.trip_id), [f.tripId], "this trip only");
    // The limits: no dashboard of this trip, no way to add or remove anybody.
    const theirs = sessionFromCookies(redeemed.headers["set-cookie"] as string[]);
    assert.equal((await get(theirs, PEOPLE(f.tripId))).statusCode, 404);
    assert.equal((await post(theirs, PEOPLE(f.tripId), { name: "X", role: "traveller", age: "adult" })).statusCode, 404);
    assert.equal((await post(theirs, REMOVE(f.tripId), { kind: "traveller", username: "noa" })).statusCode, 404);
    // Opening the trip: the gateway is told the role is organizer, with NO traveller name and NO dashboard link (so the site makes its own hidden row).
    const launch = await post(theirs, `/v1/trips/${f.tripId}/launch`);
    assert.equal(launch.statusCode, 200);
    const consumed = await app.inject({ method: "POST", url: "/internal/runtime-launch/consume", headers: { "content-type": "application/json", "x-api-key": EXCHANGE_KEY }, payload: JSON.stringify({ token: launch.json().launchToken }) });
    assert.equal(consumed.statusCode, 200);
    assert.deepEqual([consumed.json().role, consumed.json().runtimeUsername, consumed.json().dashboardUrl], ["organizer", null, null]);
  });

  test("AC-21: an organizer link is worthless once its maker is no longer the trip's main organizer", async () => {
    const f = await fixture();
    const link = (await post(f.owner, PEOPLE(f.tripId), { name: "Rina Cohen", role: "organizer", age: "adult" })).json().joinUrl as string;
    await pool.query("UPDATE control_plane.trip_memberships SET status = 'revoked' WHERE id = $1", [f.ownerMembership]);
    const r = await redeem(tokenOf(link));
    assert.equal(r.statusCode, 404);
    assert.equal((await invitesOf(f.tripId)).find((row) => row.role === "organizer")!.state, "revoked");
    assert.equal((await pool.query("SELECT 1 FROM control_plane.trip_memberships WHERE trip_id = $1 AND role = 'organizer' AND dashboard_access = false AND user_id NOT IN ($2)", [f.tripId, f.secondaryId])).rowCount, 0);
  });

  test("AC-21: a person already on the trip is not promoted by an organizer link; they keep what they have", async () => {
    const f = await fixture();
    const link = (await post(f.owner, PEOPLE(f.tripId), { name: "Rina Cohen", role: "organizer", age: "adult" })).json().joinUrl as string;
    // Noa (a member) signs in and opens the link.
    const r = await app.inject({
      method: "POST", url: "/v1/site-invites/redeem",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie: f.member.cookie, "x-csrf-token": f.member.csrf },
      payload: JSON.stringify({ token: tokenOf(link), method: "google" }),
    });
    assert.ok([401, 409].includes(r.statusCode), `${r.statusCode} ${r.body}`);
    assert.equal((await membershipStatus(f.noaId, f.tripId)).role, "member");
  });

  test("who may Add: the owner either role, a co-organizer a traveller only; a secondary organizer, a member, a stranger, the agent key and a Telegram session none", async () => {
    const f = await fixture();
    const body = (role: string) => ({ name: "Maya Levi", role, age: "adult" });
    const rows: Array<[string, Sess | null, Record<string, string>, string, number]> = [
      ["owner, traveller", f.owner, {}, "traveller", 201],
      ["owner, organizer", f.owner, {}, "organizer", 201],
      ["co-organizer, traveller", f.co, {}, "traveller", 201],
      ["co-organizer, organizer", f.co, {}, "organizer", 404],
      ["secondary organizer, traveller", f.secondary, {}, "traveller", 404],
      ["secondary organizer, organizer", f.secondary, {}, "organizer", 404],
      ["member, traveller", f.member, {}, "traveller", 404],
      ["member, organizer", f.member, {}, "organizer", 404],
      ["stranger, traveller", f.stranger, {}, "traveller", 404],
      ["stranger, organizer", f.stranger, {}, "organizer", 404],
      ["no session", null, {}, "traveller", 401],
      ["the agent key", null, { "x-api-key": "test-hermes-key" }, "traveller", 401],
    ];
    const outcomes: string[] = [];
    for (const [label, session, headers, role, expected] of rows) {
      const before = (await invitesOf(f.tripId)).length;
      seen.length = 0;
      const r = await post(session, PEOPLE(f.tripId), body(role), headers);
      outcomes.push(`${label}: ${r.statusCode}`);
      assert.equal(r.statusCode, expected, `${label}: ${r.body}`);
      if (expected !== 201) {
        assert.equal((await invitesOf(f.tripId)).length, before, `${label}: nothing was written`);
        assert.equal(seen.length, 0, `${label}: the trip site was never asked`);
        assert.ok(!r.body.includes("joinUrl"), `${label}: no link`);
      }
    }
    console.log(`EVIDENCE who may Add: ${outcomes.join(" | ")}`);
    // A Telegram-minted session (a forwardee's phone) is refused before the handler.
    const telegram = await telegramSession(f.ownerId, f.tripId);
    const refused = await post(telegram, PEOPLE(f.tripId), body("traveller"));
    evidence("a Telegram-minted session", refused);
    assert.equal(refused.statusCode, 403);
    assert.equal((await post(telegram, REMOVE(f.tripId), { kind: "traveller", username: "noa" })).statusCode, 403);
  });

  test("Add is refused with ONE 404 when the dashboard_v2 switch is off, and takes no name that is empty, markup or not a name", async () => {
    const off = await fixture({ switchOn: false });
    const r = await post(off.owner, PEOPLE(off.tripId), { name: "Maya", role: "traveller", age: "adult" });
    assert.equal(r.statusCode, 404);
    assert.equal(seen.length, 0);
    const f = await fixture();
    for (const name of ["", "   ", "<b>x</b>", "x".repeat(81), 7, null, "a\u0000b"]) {
      assert.equal((await post(f.owner, PEOPLE(f.tripId), { name, role: "traveller", age: "adult" })).statusCode, 400, JSON.stringify(name));
    }
    for (const payload of [{ name: "Maya", role: "king", age: "adult" }, { name: "Maya", role: "traveller", age: "teen" }, { name: "Maya", role: "traveller" }]) {
      assert.equal((await post(f.owner, PEOPLE(f.tripId), payload)).statusCode, 400, JSON.stringify(payload));
    }
    assert.equal(seen.length, 0, "a bad request never reaches the trip site");
  });

  test("two people with the same name get different usernames; a Hebrew name gets a guest- username; a site that refuses is one fixed 502", async () => {
    const f = await fixture();
    const a = (await post(f.owner, PEOPLE(f.tripId), { name: "Maya Levi", role: "traveller", age: "adult" })).json();
    const b = (await post(f.owner, PEOPLE(f.tripId), { name: "Maya Levi", role: "traveller", age: "adult" })).json();
    assert.equal(a.person.username, "maya-levi");
    assert.match(b.person.username, /^maya-levi-[0-9a-f]{4}$/);
    const he = (await post(f.owner, PEOPLE(f.tripId), { name: "נועה ברק", role: "traveller", age: "adult" })).json();
    assert.match(he.person.username, /^guest-[0-9a-f]{4}$/);
    assert.equal(he.person.name, "נועה ברק");
    siteBroken = true;
    const broken = await post(f.owner, PEOPLE(f.tripId), { name: "Rafi", role: "traveller", age: "adult" });
    assert.equal(broken.statusCode, 502);
    assert.deepEqual(broken.json(), { error: "SITE_UNAVAILABLE" });
    assert.equal((await invitesOf(f.tripId)).filter((row) => row.intended_display_name === "Rafi").length, 0, "no invitation without a traveller");
  });

  test("Add: a name that comes out as a configured organizer's username takes the next candidate, not a 502", async () => {
    const f = await fixture();
    // The roster already holds "dana" as an ORGANIZER; the site answers 403 organizer_username for that name.
    const r = await post(f.owner, PEOPLE(f.tripId), { name: "Dana", role: "traveller", age: "adult" });
    assert.equal(r.statusCode, 201, JSON.stringify(r.json()));
    assert.match(r.json().person.username, /^dana-[0-9a-f]{4}$/);
    assert.deepEqual(roster.filter((p) => p.name === "Dana").map((p) => p.role).sort(), ["member", "organizer"]);
  });

  test("Add on a trip site from before this feature says so, loudly: nothing is invited, nothing is reported as done", async () => {
    const f = await fixture();
    siteOld = true;
    const r = await post(f.owner, PEOPLE(f.tripId), { name: "Rafi", role: "traveller", age: "adult" });
    evidence("add on an old site", r);
    assert.equal(r.statusCode, 502);
    assert.deepEqual(r.json(), { error: "SITE_NEEDS_RELEASE" });
    assert.equal((await invitesOf(f.tripId)).filter((row) => row.intended_display_name === "Rafi").length, 0);
  });

  // ── New link ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  test("AC-22: a new link revokes the previous UNUSED invite for that person, and the old one stops working", async () => {
    const f = await fixture();
    const first = (await post(f.owner, PEOPLE(f.tripId), { name: "Maya Levi", role: "traveller", age: "child" })).json();
    const second = await post(f.owner, `/v1/trips/${f.tripId}/people/${first.person.username}/link`);
    evidence("new link", second);
    assert.equal(second.statusCode, 201);
    const rows = (await invitesOf(f.tripId)).filter((row) => row.runtime_username === "maya-levi");
    assert.deepEqual(rows.map((row) => row.state), ["revoked", "unused"]);
    assert.equal(rows[1]!.age_group, "child", "the age group carries over");
    assert.equal(seen.filter((s) => s.method === "POST").length, 1, "no second traveller is made on the site");
    const oldLink = await redeem(tokenOf(first.joinUrl));
    assert.equal(oldLink.statusCode, 404);
    assert.match(oldLink.json().message, /replaced or cancelled/);
    assert.equal((await redeem(tokenOf(second.json().joinUrl))).statusCode, 200, "the new one works");
  });

  test("New link: not for someone who joined, not for the site's organizer, not for a name that is not on the trip, and only for the organizer side", async () => {
    const f = await fixture();
    const link = (name: string, session: Sess | null = f.owner) => post(session, `/v1/trips/${f.tripId}/people/${name}/link`);
    assert.deepEqual([(await link("noa")).statusCode, (await link("noa")).json().error], [409, "ALREADY_JOINED"]);
    assert.deepEqual([(await link("dana")).statusCode, (await link("dana")).json().error], [409, "NOT_A_TRAVELLER"]);
    assert.equal((await link("nobody")).statusCode, 404);
    for (const session of [f.member, f.secondary, f.stranger, null]) assert.ok([401, 404].includes((await link("noa", session)).statusCode));
  });

  // ── Remove ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  test("Remove: a traveller who never joined leaves the list and their unused link stops working", async () => {
    const f = await fixture();
    const added = (await post(f.owner, PEOPLE(f.tripId), { name: "Maya Levi", role: "traveller", age: "adult" })).json();
    seen.length = 0;
    const r = await post(f.owner, REMOVE(f.tripId), { kind: "traveller", username: added.person.username });
    evidence("remove a traveller who never joined", r);
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.json(), { status: "removed" });
    assert.ok(!roster.some((p) => p.username === "maya-levi"), "off the trip site's list");
    assert.equal((await invitesOf(f.tripId)).find((row) => row.runtime_username === "maya-levi")!.state, "revoked", "their invite is revoked");
    assert.equal((await redeem(tokenOf(added.joinUrl))).statusCode, 404, "the link no longer works");
    const list = (await get(f.owner, PEOPLE(f.tripId))).json();
    assert.ok(!list.people.some((p: { username: string }) => p.username === "maya-levi"), "the list updates");
    assert.equal(removedEvents.length, 1, "the chat-side hook is called once, after everything else");
  });

  test("Remove: a traveller who joined loses the trip: membership, password, invite, sessions, launch; the site is told LAST", async () => {
    const f = await fixture();
    const added = (await post(f.owner, PEOPLE(f.tripId), { name: "Maya Levi", role: "traveller", age: "adult" })).json();
    const redeemed = await redeem(tokenOf(added.joinUrl));
    assert.equal(redeemed.statusCode, 200);
    const theirs = sessionFromCookies(redeemed.headers["set-cookie"] as string[]);
    const userId = (await pool.query("SELECT redeemed_by FROM control_plane.site_invites WHERE runtime_username = 'maya-levi' AND trip_id = $1", [f.tripId])).rows[0].redeemed_by as string;
    assert.equal((await pool.query("SELECT 1 FROM control_plane.web_password_credentials WHERE user_id = $1 AND trip_id = $2", [userId, f.tripId])).rowCount, 1, "the redemption made their trip password");
    // Before: they can open the trip.
    const before = await post(theirs, `/v1/trips/${f.tripId}/launch`);
    assert.equal(before.statusCode, 200);
    const unusedGrant = before.json().launchToken as string;
    dbAtSiteDelete.length = 0; seen.length = 0;

    const r = await post(f.owner, REMOVE(f.tripId), { kind: "traveller", username: "maya-levi" });
    evidence("remove a traveller who joined", r);
    assert.equal(r.statusCode, 200);
    assert.equal((await membershipStatus(userId, f.tripId)).status, "revoked");
    assert.equal((await invitesOf(f.tripId)).find((row) => row.runtime_username === "maya-levi")!.state, "revoked");
    assert.equal((await pool.query("SELECT 1 FROM control_plane.web_password_credentials WHERE user_id = $1 AND trip_id = $2", [userId, f.tripId])).rowCount, 0, "the trip password is gone");
    assert.ok(!roster.some((p) => p.username === "maya-levi"));
    assert.deepEqual(dbAtSiteDelete, [{ username: "maya-levi", membershipStatus: "revoked" }], "when the site was told, the membership was already revoked");
    // After: they cannot open the trip, here or on the site; a grant they held is spent.
    const after = {
      launch: (await post(theirs, `/v1/trips/${f.tripId}/launch`)).statusCode,
      trip: (await get(theirs, `/v1/trips/${f.tripId}`)).statusCode,
      people: (await get(theirs, PEOPLE(f.tripId))).statusCode,
      oldGrant: (await app.inject({ method: "POST", url: "/internal/runtime-launch/consume", headers: { "content-type": "application/json", "x-api-key": EXCHANGE_KEY }, payload: JSON.stringify({ token: unusedGrant }) })).statusCode,
      session: (await app.inject({ method: "POST", url: "/internal/runtime-sessions/check", headers: { "content-type": "application/json", "x-api-key": EXCHANGE_KEY }, payload: JSON.stringify({ tripId: f.tripId, userId, sessionId: null, role: "member" }) })).statusCode,
    };
    console.log(`EVIDENCE after removal: ${JSON.stringify(after)}`);
    assert.ok(after.launch === 401 || after.launch === 404, "launch refused");
    assert.ok(after.trip === 401 || after.trip === 404, "the dashboard trip refused");
    assert.ok(after.people === 401 || after.people === 404);
    assert.equal(after.oldGrant, 401, "an unused launch grant is spent");
    assert.equal(after.session, 401, "the gateway's liveness check fails, so an open trip page ends");
    assert.equal(removedEvents.length, 1);
    assert.deepEqual(removedEvents[0], { tripId: f.tripId, kind: "traveller", username: "maya-levi", userId });
  });

  test("Remove keeps what the person published: nothing here deletes it (the trip site keeps their row; only access ends)", async () => {
    const f = await fixture();
    const photosBefore = (await pool.query("SELECT count(*)::int AS n FROM control_plane.trip_memberships WHERE trip_id = $1", [f.tripId])).rows[0].n as number;
    await post(f.owner, REMOVE(f.tripId), { kind: "traveller", username: "noa" });
    // The membership row is kept (revoked), not deleted: history and the removal's trail stay.
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.trip_memberships WHERE trip_id = $1", [f.tripId])).rows[0].n, photosBefore);
    // The only thing sent to the site is the one DELETE of the traveller; there is no content route in this path.
    assert.deepEqual(seen.filter((s) => s.method !== "GET").map((s) => `${s.method} ${s.url}`), [`DELETE /internal/t/${f.tripId}/participants/noa`]);
  });

  test("Remove refuses the owner: through the traveller row (the site's organizer) and through the owner's membership, by the owner and by a co-organizer", async () => {
    const f = await fixture();
    for (const [label, session] of [["owner", f.owner], ["co-organizer", f.co]] as const) {
      const row = await post(session, REMOVE(f.tripId), { kind: "traveller", username: "dana" });
      evidence(`${label} removes the owner's row`, row);
      assert.equal(row.statusCode, 409);
      assert.equal(row.json().error, "CANNOT_REMOVE_ORGANIZER");
      const membership = await post(session, REMOVE(f.tripId), { kind: "membership", id: f.ownerMembership });
      assert.equal(membership.statusCode, 409);
      assert.equal(membership.json().error, "OWNER_NOT_REMOVABLE");
    }
    assert.equal((await membershipStatus(f.ownerId, f.tripId)).status, "active");
    assert.ok(roster.some((p) => p.username === "dana"));
    assert.equal(seen.filter((s) => s.method === "DELETE").length, 0, "the site was never asked to remove the organizer");
    // A second owner is not removable either, not even by the first.
    const second = await mkUser(pool, "Second Owner"); const secondMembership = await mkMember(pool, f.tripId, second, "owner");
    const r = await post(f.owner, REMOVE(f.tripId), { kind: "membership", id: secondMembership });
    assert.equal(r.statusCode, 409);
    assert.equal((await membershipStatus(second, f.tripId)).status, "active");
  });

  test("Remove an organizer: a secondary organizer and one from an organizer link are the owner's alone; a co-organizer with the dashboard goes through removeMember", async () => {
    const f = await fixture();
    // The owner removes the secondary organizer: the existing path (binding revoked, membership ended).
    assert.equal((await post(f.co, REMOVE(f.tripId), { kind: "membership", id: f.secondaryMembership })).statusCode, 404, "a co-organizer may not");
    assert.equal((await membershipStatus(f.secondaryId, f.tripId)).status, "active");
    const ok = await post(f.owner, REMOVE(f.tripId), { kind: "membership", id: f.secondaryMembership });
    evidence("owner removes a secondary organizer", ok);
    assert.equal(ok.statusCode, 200);
    assert.equal((await membershipStatus(f.secondaryId, f.tripId)).status, "revoked");
    assert.equal((await pool.query("SELECT revoked_reason FROM control_plane.trip_secondary_organizers WHERE id = $1", [f.secondaryRow])).rows[0].revoked_reason, "removed_by_organizer");
    // An organizer who joined with an organizer link: the owner's.
    const link = (await post(f.owner, PEOPLE(f.tripId), { name: "Rina Cohen", role: "organizer", age: "adult" })).json().joinUrl as string;
    const redeemed = await redeem(tokenOf(link));
    const rina = (await pool.query("SELECT user_id, id FROM control_plane.trip_memberships WHERE trip_id = $1 AND role = 'organizer' AND dashboard_access = false AND status = 'active'", [f.tripId])).rows[0];
    assert.equal((await post(f.co, REMOVE(f.tripId), { kind: "membership", id: rina.id })).statusCode, 404);
    assert.equal((await post(f.owner, REMOVE(f.tripId), { kind: "membership", id: rina.id })).statusCode, 200);
    assert.equal((await membershipStatus(rina.user_id, f.tripId)).status, "revoked");
    const theirs = sessionFromCookies(redeemed.headers["set-cookie"] as string[]);
    assert.ok([401, 404].includes((await post(theirs, `/v1/trips/${f.tripId}/launch`)).statusCode), "they cannot open the trip");
    // A co-organizer with the dashboard: the owner removes them.
    assert.equal((await post(f.owner, REMOVE(f.tripId), { kind: "membership", id: f.coMembership })).statusCode, 200);
    assert.equal((await membershipStatus(f.coId, f.tripId)).status, "revoked");
    assert.equal(seen.filter((s) => s.method === "DELETE").length, 0, "no organizer is taken off the trip site's list from here");
  });

  test("the older member and invite routes keep the same owner-only rule: a co-organizer cannot end a secondary organizer or an organizer-link organizer through them", async () => {
    const f = await fixture();
    const link = (await post(f.owner, PEOPLE(f.tripId), { name: "Rina Cohen", role: "organizer", age: "adult" })).json().joinUrl as string;
    await redeem(tokenOf(link));
    const rina = (await pool.query("SELECT user_id, id FROM control_plane.trip_memberships WHERE trip_id = $1 AND role = 'organizer' AND dashboard_access = false AND status = 'active' AND user_id <> $2", [f.tripId, f.secondaryId])).rows[0];
    const rinaInvite = (await pool.query("SELECT id FROM control_plane.site_invites WHERE trip_id = $1 AND redeemed_by = $2", [f.tripId, rina.user_id])).rows[0].id;
    const del = (session: Sess, url: string) => app.inject({ method: "DELETE", url, headers: { origin: ORIGIN, cookie: session.cookie, "x-csrf-token": session.csrf } });
    for (const url of [`/v1/trips/${f.tripId}/members/${f.secondaryMembership}`, `/v1/trips/${f.tripId}/members/${rina.id}`, `/v1/trips/${f.tripId}/site-invites/${rinaInvite}`]) {
      const refused = await del(f.co, url);
      assert.deepEqual([refused.statusCode, refused.json().error], [409, "OWNER_ONLY"], url);
    }
    assert.equal((await membershipStatus(f.secondaryId, f.tripId)).status, "active");
    assert.equal((await membershipStatus(rina.user_id, f.tripId)).status, "active");
    assert.equal((await del(f.owner, `/v1/trips/${f.tripId}/members/${rina.id}`)).statusCode, 200, "the owner still may");
  });

  // ── Boundary review F1/F2/F5 of PR #947 ─────────────────────────────────────────────────────────────────────────────────────

  const redeemAs = (session: Sess, token: string) => app.inject({
    method: "POST", url: "/v1/site-invites/redeem", headers: { "content-type": "application/json", origin: ORIGIN, cookie: session.cookie },
    payload: JSON.stringify({ token, method: "password", password: "correct horse battery" }),
  });
  const rowOf = async (userId: string, tripId: string) => (await pool.query("SELECT status, role, dashboard_access, runtime_access FROM control_plane.trip_memberships WHERE trip_id = $1 AND user_id = $2", [tripId, userId])).rows[0];

  test("F1 (b): removing a person revokes every unused link they made, and a link whose maker lost standing is dead at redemption", async () => {
    const f = await fixture();
    const spare = (await post(f.co, PEOPLE(f.tripId), { name: "Spare Person", role: "traveller", age: "adult" })).json().joinUrl as string;
    const spareOrg = (await post(f.owner, PEOPLE(f.tripId), { name: "Spare Org", role: "organizer", age: "adult" })).json().joinUrl as string;
    assert.equal((await post(f.owner, REMOVE(f.tripId), { kind: "membership", id: f.coMembership })).statusCode, 200);
    const mine = (await invitesOf(f.tripId)).filter((row) => row.created_by === f.coId);
    assert.ok(mine.length > 0 && mine.every((row) => row.state === "revoked"), "every unused link the removed co-organizer made is revoked");
    const refused = await redeem(tokenOf(spare));
    assert.equal(refused.statusCode, 404, "and the spare link does not work");
    assert.match(refused.json().message, /no longer|new one|ask/i);
    // The second lock: a maker whose membership ended by any other road (the link row still says unused).
    const later = (await post(f.owner, PEOPLE(f.tripId), { name: "Later Person", role: "traveller", age: "adult" })).json().joinUrl as string;
    await pool.query("UPDATE control_plane.trip_memberships SET status = 'revoked' WHERE trip_id = $1 AND user_id = $2", [f.tripId, f.ownerId]);
    const dead = await redeem(tokenOf(later));
    assert.equal(dead.statusCode, 404);
    assert.equal((await invitesOf(f.tripId)).find((row) => row.intended_display_name === "Later Person")!.state, "revoked");
    assert.equal((await redeem(tokenOf(spareOrg))).statusCode, 404, "an organizer link of that maker is dead as well");
  });

  test("F1 (a): a removed co-organizer who redeems a traveller link comes back as a MEMBER with no dashboard, never as the organizer they were", async () => {
    const f = await fixture();
    const link = (await post(f.owner, PEOPLE(f.tripId), { name: "Spare Person", role: "traveller", age: "adult" })).json().joinUrl as string;
    assert.equal((await post(f.owner, REMOVE(f.tripId), { kind: "membership", id: f.coMembership })).statusCode, 200);
    assert.equal((await rowOf(f.coId, f.tripId)).status, "revoked");
    const signedBackIn = await fullSession(f.coId);
    const r = await redeemAs(signedBackIn, tokenOf(link));
    evidence("a removed co-organizer redeems a traveller link", r);
    assert.equal(r.statusCode, 200);
    assert.deepEqual(await rowOf(f.coId, f.tripId), { status: "active", role: "member", dashboard_access: false, runtime_access: true });
    assert.equal((await post(signedBackIn, PEOPLE(f.tripId), { name: "X Y", role: "traveller", age: "adult" })).statusCode, 404, "and they can add nobody");
  });

  test("F1 (a): a removed owner (the row ended by any road) redeems a co-organizer's link and comes back as a member only", async () => {
    const f = await fixture();
    const owner2 = await mkUser(pool, "Second Owner"); await mkMember(pool, f.tripId, owner2, "owner");
    const link = (await post(f.co, PEOPLE(f.tripId), { name: "Spare Person", role: "traveller", age: "adult" })).json().joinUrl as string;
    await pool.query("UPDATE control_plane.trip_memberships SET status = 'revoked' WHERE trip_id = $1 AND user_id = $2", [f.tripId, owner2]);
    const r = await redeemAs(await fullSession(owner2), tokenOf(link));
    assert.equal(r.statusCode, 200);
    assert.deepEqual(await rowOf(owner2, f.tripId), { status: "active", role: "member", dashboard_access: false, runtime_access: true });
  });

  test("F1 decision: an ACTIVE row is neither promoted nor demoted by a traveller link (a current organizer stays an organizer)", async () => {
    const f = await fixture();
    const link = (await post(f.owner, PEOPLE(f.tripId), { name: "Spare Person", role: "traveller", age: "adult" })).json().joinUrl as string;
    const r = await redeemAs(f.co, tokenOf(link));
    assert.equal(r.statusCode, 200);
    assert.deepEqual(await rowOf(f.coId, f.tripId), { status: "active", role: "organizer", dashboard_access: true, runtime_access: true });
    const link2 = (await post(f.owner, PEOPLE(f.tripId), { name: "Another Person", role: "traveller", age: "adult" })).json().joinUrl as string;
    assert.equal((await redeemAs(f.member, tokenOf(link2))).statusCode, 200);
    assert.deepEqual(await rowOf(f.noaId, f.tripId), { status: "active", role: "member", dashboard_access: false, runtime_access: true }, "a member stays a member");
  });

  test("F2: the older member route will not remove an owner either, another owner included: the same 409 as the People panel", async () => {
    const f = await fixture();
    const owner2 = await mkUser(pool, "Second Owner"); const owner2Membership = await mkMember(pool, f.tripId, owner2, "owner");
    const del = (session: Sess, url: string) => app.inject({ method: "DELETE", url, headers: { origin: ORIGIN, cookie: session.cookie, "x-csrf-token": session.csrf } });
    const r = await del(f.owner, `/v1/trips/${f.tripId}/members/${owner2Membership}`);
    evidence("owner removes the other owner through the older route", r);
    assert.deepEqual([r.statusCode, r.json().error], [409, "OWNER_NOT_REMOVABLE"]);
    assert.equal((await rowOf(owner2, f.tripId)).status, "active");
    assert.deepEqual([(await post(f.owner, REMOVE(f.tripId), { kind: "membership", id: owner2Membership })).statusCode], [409]);
    const byCo = await del(f.co, `/v1/trips/${f.tripId}/members/${owner2Membership}`);
    assert.deepEqual([byCo.statusCode, byCo.json().error], [409, "OWNER_ONLY"], "a co-organizer keeps the answer it had");
  });

  test("F5: removing a traveller by membership id (the accounts row, the older member route, the older invite route) takes them off the trip site, last", async () => {
    // The People panel's accounts row, by membership id.
    let f = await fixture();
    const noaMembership = (await pool.query("SELECT id FROM control_plane.trip_memberships WHERE trip_id = $1 AND user_id = $2", [f.tripId, f.noaId])).rows[0].id as string;
    let r = await post(f.owner, REMOVE(f.tripId), { kind: "membership", id: noaMembership });
    evidence("remove a traveller by membership id", r);
    assert.equal(r.statusCode, 200);
    assert.ok(!roster.some((p) => p.username === "noa"), "off the trip site's list");
    assert.deepEqual(dbAtSiteDelete.map((d) => [d.username, d.membershipStatus]), [["noa", "revoked"]], "the site was asked last: access here had already ended");
    assert.equal(removedEvents.length, 1);
    // The older member route.
    f = await fixture();
    const del = (session: Sess, url: string) => app.inject({ method: "DELETE", url, headers: { origin: ORIGIN, cookie: session.cookie, "x-csrf-token": session.csrf } });
    const m2 = (await pool.query("SELECT id FROM control_plane.trip_memberships WHERE trip_id = $1 AND user_id = $2", [f.tripId, f.noaId])).rows[0].id as string;
    r = await del(f.owner, `/v1/trips/${f.tripId}/members/${m2}`);
    assert.equal(r.statusCode, 200);
    assert.ok(!roster.some((p) => p.username === "noa"));
    // The older invite route (a redeemed invitation is a person).
    f = await fixture();
    const inviteId = (await pool.query("SELECT id FROM control_plane.site_invites WHERE trip_id = $1 AND runtime_username = 'noa'", [f.tripId])).rows[0].id as string;
    r = await del(f.owner, `/v1/trips/${f.tripId}/site-invites/${inviteId}`);
    assert.equal(r.statusCode, 200);
    assert.ok(!roster.some((p) => p.username === "noa"));
  });

  test("F5: when the trip site's list cannot be read, removing a traveller by membership id changes NOTHING and says so", async () => {
    const f = await fixture();
    rosterDown = true;
    const noaMembership = (await pool.query("SELECT id FROM control_plane.trip_memberships WHERE trip_id = $1 AND user_id = $2", [f.tripId, f.noaId])).rows[0].id as string;
    const r = await post(f.owner, REMOVE(f.tripId), { kind: "membership", id: noaMembership });
    assert.deepEqual([r.statusCode, r.json()], [502, { error: "SITE_ROSTER_UNAVAILABLE" }]);
    assert.equal((await rowOf(f.noaId, f.tripId)).status, "active", "their access here was not ended behind a site that still lists them");
    const del = await app.inject({ method: "DELETE", url: `/v1/trips/${f.tripId}/members/${noaMembership}`, headers: { origin: ORIGIN, cookie: f.owner.cookie, "x-csrf-token": f.owner.csrf } });
    assert.equal(del.statusCode, 502);
    assert.equal((await rowOf(f.noaId, f.tripId)).status, "active");
    rosterDown = false;
    assert.equal((await post(f.owner, REMOVE(f.tripId), { kind: "membership", id: noaMembership })).statusCode, 200, "and once the site answers, it is done");
  });

  test("N1: a removal and the person's own redemption take the invite and the membership in ONE order: no deadlock, whichever side holds the first lock", async () => {
    const f = await fixture();
    const link = (await post(f.co, PEOPLE(f.tripId), { name: "Spare Person", role: "traveller", age: "adult" })).json();
    const inviteId = link.invite.id as string;
    // A redemption in progress, by hand: it holds the invite row, and its NEXT step is to write the maker's/redeemer's membership.
    const redeeming = await pool.connect();
    try {
      await redeeming.query("BEGIN");
      await redeeming.query("SELECT id FROM control_plane.site_invites WHERE id = $1 FOR UPDATE", [inviteId]);
      const removal = post(f.owner, REMOVE(f.tripId), { kind: "membership", id: f.coMembership });
      let settled = false; void removal.then(() => { settled = true; });
      await new Promise((resolve) => setTimeout(resolve, 400));
      assert.equal(settled, false, "the removal waits for the invite the redemption holds");
      // The removal must not be holding any membership meanwhile: the redemption's next step takes it at once (in the old order this waited, the
      // removal waited for the invite, and Postgres broke the cycle with 40P01).
      await redeeming.query("SET LOCAL lock_timeout = '1500ms'");
      await redeeming.query("SELECT 1 FROM control_plane.trip_memberships WHERE trip_id = $1 AND user_id = $2 FOR UPDATE", [f.tripId, f.coId]);
      await redeeming.query("UPDATE control_plane.site_invites SET state = 'redeemed', redeemed_by = $2, redeemed_at = now() WHERE id = $1", [inviteId, f.coId]);
      await redeeming.query("COMMIT");
      const done = await removal;
      assert.equal(done.statusCode, 200, done.body);
      assert.equal((await rowOf(f.coId, f.tripId)).status, "revoked");
    } finally { await redeeming.query("ROLLBACK").catch(() => {}); redeeming.release(); }
  });

  test("N1: the removal racing the person's own redemption of a link they made, repeated, in both starting orders: never a 500, and they end up removed", async () => {
    for (let round = 0; round < 14; round += 1) {
      const f = await fixture();
      const link = (await post(f.co, PEOPLE(f.tripId), { name: `Spare ${round}`, role: "traveller", age: "adult" })).json().joinUrl as string;
      const redeemRequest = () => redeemAs(f.co, tokenOf(link));
      const removeRequest = () => post(f.owner, REMOVE(f.tripId), { kind: "membership", id: f.coMembership });
      const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      const [a, b] = round % 2 === 0
        ? await Promise.all([redeemRequest(), delay(round % 4).then(removeRequest)])
        : await Promise.all([removeRequest(), delay(round % 4).then(redeemRequest)]);
      const [redeemed, removed] = round % 2 === 0 ? [a, b] : [b, a];
      assert.equal(removed.statusCode, 200, `round ${round}: removal ${removed.statusCode} ${removed.body}`);
      assert.ok([200, 404, 409, 401].includes(redeemed.statusCode), `round ${round}: redemption ${redeemed.statusCode} ${redeemed.body}`);
      assert.equal((await rowOf(f.coId, f.tripId)).status, "revoked", `round ${round}: they end up removed, whoever won`);
    }
  });

  test("Remove an unused organizer link: it stops working", async () => {
    const f = await fixture();
    const made = (await post(f.owner, PEOPLE(f.tripId), { name: "Rina Cohen", role: "organizer", age: "adult" })).json();
    const r = await post(f.owner, REMOVE(f.tripId), { kind: "invite", id: made.invite.id });
    assert.equal(r.statusCode, 200);
    assert.equal((await redeem(tokenOf(made.joinUrl))).statusCode, 404);
    assert.equal((await post(f.owner, REMOVE(f.tripId), { kind: "invite", id: made.invite.id })).statusCode, 404, "a second time there is nothing to revoke");
  });

  test("who may Remove: the owner and a co-organizer; a secondary organizer, a member, a stranger, the agent key and a Telegram session cannot, and nothing changes", async () => {
    const f = await fixture();
    const outcomes: string[] = [];
    for (const [label, session, headers, expected] of [
      ["member", f.member, {}, 404], ["secondary organizer", f.secondary, {}, 404], ["stranger", f.stranger, {}, 404], ["no session", null, {}, 401], ["agent key", null, { "x-api-key": "test-hermes-key" }, 401],
    ] as Array<[string, Sess | null, Record<string, string>, number]>) {
      seen.length = 0;
      const r = await post(session, REMOVE(f.tripId), { kind: "traveller", username: "noa" }, headers);
      outcomes.push(`${label}: ${r.statusCode}`);
      assert.equal(r.statusCode, expected, label);
      assert.equal(seen.length, 0, `${label}: the trip site was never asked`);
      assert.equal((await membershipStatus(f.noaId, f.tripId)).status, "active", `${label}: nothing changed`);
    }
    console.log(`EVIDENCE who may Remove: ${outcomes.join(" | ")}`);
    assert.equal((await post(f.co, REMOVE(f.tripId), { kind: "traveller", username: "noa" })).statusCode, 200, "a co-organizer with the dashboard may, as today");
    assert.equal((await membershipStatus(f.noaId, f.tripId)).status, "revoked");
    // The switch off: one 404 too.
    const off = await fixture({ switchOn: false });
    assert.equal((await post(off.owner, REMOVE(off.tripId), { kind: "traveller", username: "noa" })).statusCode, 404);
    // Bad bodies are 400 for the organizer side, never a guess.
    const again = await fixture();
    for (const payload of [{}, { kind: "traveller" }, { kind: "traveller", username: "Bad Name" }, { kind: "membership", id: "x" }, { kind: "anything", id: "abcdefgh12" }, []]) {
      assert.equal((await post(again.owner, REMOVE(again.tripId), payload)).statusCode, 400, JSON.stringify(payload));
    }
  });

  test("Remove on a trip site from before this feature does NOT report success: the site still lists them, so the answer says it needs the release", async () => {
    const f = await fixture();
    siteOld = true;
    const r = await post(f.owner, REMOVE(f.tripId), { kind: "traveller", username: "noa" });
    evidence("remove on an old site", r);
    assert.equal(r.statusCode, 502);
    assert.deepEqual(r.json(), { error: "SITE_NEEDS_RELEASE" });
    assert.equal(removedEvents.length, 0, "no chat-side step for a removal that did not finish");
    assert.ok(roster.some((p) => p.username === "noa"), "the site still lists them, and the answer did not claim otherwise");
  });

  test("Remove reaches a login that is not on the trip's list (an account row), by its membership id; the owner's row is refused", async () => {
    const f = await fixture();
    const lior = await mkUser(pool, "Lior Login"); const liorMembership = await mkMember(pool, f.tripId, lior, "member");
    const view = (await app.inject({ method: "GET", url: `/v1/trips/${f.tripId}/people`, headers: { cookie: f.owner.cookie } })).json();
    const row = view.accounts.find((a: { name: string }) => a.name === "Lior Login");
    assert.deepEqual([row?.id, row?.removable], [liorMembership, true], "the list hands the owner a way to remove every non-owner row");
    const ownerRow = view.accounts.find((a: { name: string }) => a.name === "Dana Owner");
    if (ownerRow) assert.equal(ownerRow.removable, false);
    assert.equal((await post(f.member, REMOVE(f.tripId), { kind: "membership", id: liorMembership })).statusCode, 404, "a member may not");
    const r = await post(f.owner, REMOVE(f.tripId), { kind: "membership", id: liorMembership });
    evidence("owner removes a login that is not on the list", r);
    assert.equal(r.statusCode, 200);
    assert.equal((await membershipStatus(lior, f.tripId)).status, "revoked");
    assert.equal(seen.filter((s) => s.method === "DELETE").length, 0, "there was no traveller on the site to remove");
    assert.equal((await post(f.owner, REMOVE(f.tripId), { kind: "membership", id: f.ownerMembership })).statusCode, 409);
  });

  test("Remove when the trip site does not answer: access here is already gone, the answer says so, and sending it again finishes the job", async () => {
    const f = await fixture();
    siteBroken = true;
    const r = await post(f.owner, REMOVE(f.tripId), { kind: "traveller", username: "noa" });
    // The roster read itself works (GET); the DELETE is the step that fails.
    assert.equal(r.statusCode, 502);
    assert.deepEqual(r.json(), { error: "SITE_UNAVAILABLE" });
    assert.equal((await membershipStatus(f.noaId, f.tripId)).status, "revoked", "their access here ended first");
    assert.equal(removedEvents.length, 0, "the chat-side step waits for the site");
    siteBroken = false;
    const again = await post(f.owner, REMOVE(f.tripId), { kind: "traveller", username: "noa" });
    assert.equal(again.statusCode, 200);
    assert.ok(!roster.some((p) => p.username === "noa"));
    assert.equal(removedEvents.length, 1);
    // And once they are gone from both, there is nothing left to remove.
    assert.equal((await post(f.owner, REMOVE(f.tripId), { kind: "traveller", username: "noa" })).statusCode, 404);
  });

  test("a failing chat-side hook never undoes or fails the removal", async () => {
    const f = await fixture();
    const noisy = makeApp({ afterPersonRemoved: async () => { throw new Error("telegram is down"); } });
    try {
      const r = await noisy.inject({ method: "POST", url: REMOVE(f.tripId), payload: JSON.stringify({ kind: "traveller", username: "noa" }), headers: { "content-type": "application/json", origin: ORIGIN, cookie: f.owner.cookie, "x-csrf-token": f.owner.csrf } });
      assert.equal(r.statusCode, 200);
      assert.equal((await membershipStatus(f.noaId, f.tripId)).status, "revoked");
    } finally { await noisy.close(); }
  });

  // ── The list ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  test("the People list carries what Remove and New link need: `joined`, the removable organizers (ids are membership ids) and unused organizer links, per viewer", async () => {
    const f = await fixture();
    await post(f.owner, PEOPLE(f.tripId), { name: "Rina Cohen", role: "organizer", age: "adult" });
    const added = (await post(f.owner, PEOPLE(f.tripId), { name: "Maya Levi", role: "traveller", age: "adult" })).json();
    const asOwner = await get(f.owner, PEOPLE(f.tripId));
    evidence("People list, owner", asOwner);
    const body = asOwner.json();
    const by = Object.fromEntries((body.people as Array<{ username: string; joined: boolean }>).map((p) => [p.username, p]));
    assert.equal(by.noa!.joined, true);
    assert.equal(by[added.person.username]!.joined, false);
    assert.deepEqual(body.team.map((t: { name: string; kind: string; removable: boolean }) => [t.name, t.kind, t.removable]), [["Olive Organizer", "co_organizer", true], ["Sami", "secondary", true]]);
    assert.deepEqual(body.team.map((t: { id: string }) => t.id), [f.coMembership, f.secondaryMembership]);
    assert.ok(!body.team.some((t: { name: string }) => t.name.includes("Dana")), "the owner is never listed to be removed");
    assert.deepEqual(body.invites.map((i: { name: string; role: string; state: string }) => [i.name, i.role, i.state]), [["Rina Cohen", "organizer", "unused"]]);
    // A co-organizer sees the same people but may only remove a co-organizer (the others are the owner's).
    const asCo = (await get(f.co, PEOPLE(f.tripId))).json();
    assert.deepEqual(asCo.team.map((t: { name: string; removable: boolean }) => [t.name, t.removable]), [["Olive Organizer", true], ["Sami", false]]);
    // Nothing of an invitation's link or digest is in the list.
    assert.ok(!asOwner.body.includes("token") && !asOwner.body.includes("sha256:"));
  });
});
