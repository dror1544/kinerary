/**
 * Where the header's photo is when none was uploaded (docs/specs/sprint-9/x-dashboard-user-pages.md, S2b: AC-6b).
 *
 *   GET /v1/trips/:id/cover-source   `{ url }`: the address of the photo the trip site itself shows as its hero, read through the
 *                                    runtime gateway's internal channel with the exchange key. The browser loads it; this process
 *                                    never does. EXACTLY the cover route's audience: an owner or organizer with dashboard access
 *                                    (full or Telegram-minted session), the switch on; everyone else is the cover route's 404 and
 *                                    the gateway is never asked.
 *
 * The gateway here is a real HTTP server on a loopback port that records every request, so "no fetch" is asserted as "the gateway
 * saw nothing" and "the control plane never fetches the photo" as "the only request it ever made was the address read". Every
 * response the boundary review needs is an EVIDENCE line.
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
const GOOD = "https://images.example.test/photo.jpg?w=2400&q=80&auto=format&fit=crop";

const profile = validateArchitectureProfile({
  version: 1, environment: "test", public_api: { bind_host: "127.0.0.1", port: 4310 },
  worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: 4311 },
  database: { connection_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
  adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" },
  test_resources: { enabled: false },
});

type Answer = { status: number; headers: Record<string, string>; body: string };
type Seen = { method: string; url: string; key: string | undefined; cookie: string | undefined; authorization: string | undefined };
const json = (body: unknown, extra: Record<string, string> = {}): Answer => ({ status: 200, headers: { "content-type": "application/json", ...extra }, body: JSON.stringify(body) });

// The SAME table as the trip site's test, the gateway's and the web's: each hop applies the rule on its own.
const BAD: Array<[string, unknown]> = [
  ["http", "http://images.example.test/a.jpg"],
  ["credentials", "https://user:pass@images.example.test/a.jpg"],
  ["a user name only", "https://user@images.example.test/a.jpg"],
  ["an explicit port", "https://images.example.test:8443/a.jpg"],
  ["the default port written out", "https://images.example.test:443/a.jpg"],
  ["an IPv4 literal", "https://203.0.113.9/a.jpg"],
  ["a loopback literal", "https://127.0.0.1/a.jpg"],
  ["an integer address", "https://2130706433/a.jpg"],
  ["a hex address", "https://0x7f.1/a.jpg"],
  ["an IPv6 literal", "https://[::1]/a.jpg"],
  ["a .lan name", "https://nas.lan/a.jpg"],
  ["a .local name", "https://printer.local/a.jpg"],
  ["an .internal name", "https://photos.internal/a.jpg"],
  ["a name with no dot", "https://intranet/a.jpg"],
  ["a percent-encoded host", "https://images.exampl%65.test/a.jpg"],
  ["a trailing-dot host", "https://images.example.test./a.jpg"],
  ["data:", "data:image/png;base64,iVBORw0KGgo="],
  ["javascript:", "javascript:alert(1)"],
  ["a protocol-relative address", "//images.example.test/a.jpg"],
  ["a site-relative path", "/media/hero.jpg"],
  ["a relative path", "hero.jpg"],
  ["over 2048 characters", `https://images.example.test/${"a".repeat(2048)}.jpg`],
  ["a tab inside", "https://images.exam\tple.test/a.jpg"],
  ["a newline inside", "https://images.example.test/a\n.jpg"],
  ["a NUL inside", "https://images.example.test/a\u0000.jpg"],
  ["a space inside", "https://images.example.test/a b.jpg"],
  ["a backslash", "https://images.example.test\\@evil.test/a.jpg"],
  ["a file: address", "file:///etc/passwd"],
  ["an upper-case host (not the parsed form)", "https://Images.Example.TEST/a.jpg"],
  ["no path (not the parsed form)", "https://images.example.test"],
  ["a surrounding blank", " https://images.example.test/a.jpg"],
  ["not a string", 42],
  ["null", null],
];

describe("dashboard_v2: the cover's source address", { skip: SKIP }, () => {
  let pool: pg.Pool;
  let gateway: http.Server;
  let gatewayOrigin = "";
  const seen: Seen[] = [];
  let answer: Answer = json({ url: GOOD });

  const makeApp = (extra: Partial<PortalDependencies> = {}) => buildApp(profile, {
    portal: {
      db: pool, runtimeAccounts: { participantExists: async () => true, provisionParticipant: async () => {} },
      publicOrigin: ORIGIN, runtimeOrigin: gatewayOrigin, runtimeExchangeKey: EXCHANGE_KEY,
      runtimeUpstreamHostSuffixes: ["internal"], telegramBotUsername: "kinerary_bot", sessionTtlSeconds: 3600,
      enrollmentTtlSeconds: 3600, approvalTtlSeconds: 3600,
      telegramMiniApp: { botToken: TEST_BOT_TOKEN, maxAgeSeconds: 300, enabled: () => true },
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
  const get = (session: Sess | null, url: string, a = app) => a.inject({ method: "GET", url, headers: { ...(session ? { cookie: session.cookie } : {}), origin: ORIGIN } });
  const evidence = (label: string, r: { statusCode: number; body: string; headers: Record<string, unknown> }) => {
    const headers = Object.fromEntries(Object.entries(r.headers).filter(([name]) => ["content-type", "content-length", "cache-control"].includes(name)));
    console.log(`EVIDENCE ${label}: HTTP ${r.statusCode} headers=${JSON.stringify(headers)} body=${r.body}`);
  };
  const setSwitch = async (tripId: string, enabled: boolean) => {
    const result = await setFeatureSwitch(pool, { switch: "dashboard_v2", enabled, scope: "trip", trip: tripId, live: true, by: "test" });
    if (!result.ok) throw new Error(`could not set the switch: ${JSON.stringify(result)}`);
  };
  const fixture = async (opts: { switchOn?: boolean } = {}) => {
    const tripId = await mkTrip(pool, { title: "Alsace" });
    const ownerId = await mkUser(pool, "Dana Owner"); await mkMember(pool, tripId, ownerId, "owner");
    const organizerId = await mkUser(pool, "Olive Organizer"); await mkMember(pool, tripId, organizerId, "organizer");
    const secondaryId = await mkUser(pool, "Sam Secondary"); await mkMember(pool, tripId, secondaryId, "organizer");
    await pool.query("UPDATE control_plane.trip_memberships SET dashboard_access = false WHERE trip_id = $1 AND user_id = $2", [tripId, secondaryId]);
    const memberId = await mkUser(pool, "Noa Member"); await mkMember(pool, tripId, memberId, "member");
    if (opts.switchOn !== false) await setSwitch(tripId, true);
    answer = json({ url: GOOD });
    seen.length = 0;
    return {
      tripId, ownerId, organizerId, memberId,
      owner: await fullSession(ownerId), organizer: await fullSession(organizerId), secondary: await fullSession(secondaryId), member: await fullSession(memberId),
    };
  };
  const PATH = (tripId: string) => `/v1/trips/${tripId}/cover-source`;

  test("the owner gets { url } and nothing else; the gateway is asked once, for the address, with the exchange key and nothing of the caller's", async () => {
    const f = await fixture();
    const r = await get(f.owner, PATH(f.tripId));
    evidence("owner, switch on, GET /v1/trips/:id/cover-source", r);
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.json(), { url: GOOD });
    assert.equal(r.headers["cache-control"], "private, no-store");
    assert.equal(seen.length, 1, "the only request this process makes is the address read: it never fetches the photo");
    assert.deepEqual([seen[0]!.method, seen[0]!.url, seen[0]!.key], ["GET", `/internal/t/${f.tripId}/hero-source`, EXCHANGE_KEY]);
    assert.equal(seen[0]!.cookie, undefined, "the caller's session cookie is never sent on");
    assert.equal(seen[0]!.authorization, undefined);
  });

  test("a second organizer with dashboard access and a Telegram-minted (scoped) session are served", async () => {
    const f = await fixture();
    assert.equal((await get(f.organizer, PATH(f.tripId))).statusCode, 200);
    const scoped = await telegramSession(f.ownerId, f.tripId);
    const r = await get(scoped, PATH(f.tripId));
    evidence("scoped Telegram session, GET /v1/trips/:id/cover-source", r);
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.json(), { url: GOOD });
  });

  test("a MEMBER is 404 with the same body as a trip that does not exist, and the gateway is never asked", async () => {
    const f = await fixture();
    const r = await get(f.member, PATH(f.tripId));
    const ghost = await get(f.member, PATH("trip_doesnotexist000"));
    evidence("member, switch on, GET /v1/trips/:id/cover-source", r);
    assert.equal(r.statusCode, 404);
    assert.equal(r.body, '{"error":"NOT_FOUND"}');
    assert.equal(r.body, ghost.body);
    assert.deepEqual(seen, []);
  });

  test("a role=member row WITH dashboard_access is 404, and the gateway is never asked", async () => {
    const f = await fixture();
    await pool.query("UPDATE control_plane.trip_memberships SET dashboard_access = true WHERE trip_id = $1 AND user_id = $2", [f.tripId, f.memberId]);
    const r = await get(f.member, PATH(f.tripId));
    evidence("role=member with dashboard_access, GET /v1/trips/:id/cover-source", r);
    assert.equal(r.statusCode, 404);
    assert.deepEqual(seen, []);
  });

  test("a secondary organizer (organizer, dashboard_access=false) is 404, and the gateway is never asked", async () => {
    const f = await fixture();
    const r = await get(f.secondary, PATH(f.tripId));
    evidence("organizer with dashboard_access=false, GET /v1/trips/:id/cover-source", r);
    assert.equal(r.statusCode, 404);
    assert.equal(r.body, '{"error":"NOT_FOUND"}');
    assert.deepEqual(seen, []);
  });

  test("an organizer of ANOTHER trip is 404 and the gateway is never asked", async () => {
    const f = await fixture();
    const other = await fixture();
    seen.length = 0;
    const r = await get(other.owner, PATH(f.tripId));
    assert.equal(r.statusCode, 404);
    assert.deepEqual(seen, []);
  });

  test("no session is 401 and the gateway is never asked", async () => {
    const f = await fixture();
    const r = await get(null, PATH(f.tripId));
    evidence("no session, GET /v1/trips/:id/cover-source", r);
    assert.equal(r.statusCode, 401);
    assert.deepEqual(seen, []);
  });

  test("switch off is 404, and the gateway is never asked", async () => {
    const f = await fixture({ switchOn: false });
    const r = await get(f.owner, PATH(f.tripId));
    evidence("owner, switch OFF, GET /v1/trips/:id/cover-source", r);
    assert.equal(r.statusCode, 404);
    assert.equal(r.body, '{"error":"NOT_FOUND"}');
    assert.deepEqual(seen, []);
    await setSwitch(f.tripId, true);
    assert.equal((await get(f.owner, PATH(f.tripId))).statusCode, 200);
  });

  test("every bad address the gateway could return is 404 and is never repeated: the portal applies the rule itself", async () => {
    const f = await fixture();
    for (const [label, bad] of BAD) {
      answer = json({ url: bad });
      const r = await get(f.owner, PATH(f.tripId));
      assert.equal(r.statusCode, 404, label);
      assert.equal(r.body, '{"error":"NOT_FOUND"}', label);
    }
    answer = json({ url: "http://192.0.2.77:4100/leak" });
    evidence("owner, the gateway returns a LAN address, GET /v1/trips/:id/cover-source", await get(f.owner, PATH(f.tripId)));
    assert.ok(seen.length >= BAD.length, "the gateway WAS asked each time (the refusal is the portal's own)");
  });

  test("the gateway failing (404, 500, 502, a redirect, not JSON, a body past 4 KB, a dead port) is 404 and says nothing of why", async () => {
    const f = await fixture();
    for (const status of [404, 500, 502, 503, 302, 401]) {
      answer = { status, headers: status === 302 ? { location: "http://192.0.2.77:4100/leak" } : { "content-type": "text/plain" }, body: "stack at /srv/trip/server.js:12 postgres://secret SECRETPATH 192.0.2.77" };
      const r = await get(f.owner, PATH(f.tripId));
      assert.equal(r.statusCode, 404, `gateway ${status}`);
      assert.equal(r.body, '{"error":"NOT_FOUND"}');
      assert.ok(!r.body.includes("SECRET") && !r.body.includes("192.0.2.77"));
    }
    for (const [label, body, type] of [
      ["html", "<script>alert(1)</script>", "text/html"], ["json under a wrong type", JSON.stringify({ url: GOOD }), "text/plain"], ["not json", "nope", "application/json"],
      ["no url", "{}", "application/json"], ["a body past 4 KB", JSON.stringify({ url: GOOD, pad: "x".repeat(5000) }), "application/json"],
    ] as const) {
      answer = { status: 200, headers: { "content-type": type }, body };
      const r = await get(f.owner, PATH(f.tripId));
      assert.equal(r.statusCode, 404, label);
      assert.ok(!r.body.includes("example.test"), label);
    }
    const dead = makeApp({ runtimeOrigin: "http://127.0.0.1:9" });
    try {
      const r = await get(f.owner, PATH(f.tripId), dead);
      evidence("owner, the gateway is unreachable, GET /v1/trips/:id/cover-source", r);
      assert.equal(r.statusCode, 404);
      assert.equal(r.body, '{"error":"NOT_FOUND"}');
    } finally { await dead.close(); }
  });

  test("nothing the gateway sends beyond the address reaches the caller: no other field, no header", async () => {
    const f = await fixture();
    answer = json({ url: GOOD, secret: "internal-detail", upstream: "http://192.0.2.77:4100" }, { "x-secret": "internal", "set-cookie": "a=b", "x-powered-by": "express" });
    const r = await get(f.owner, PATH(f.tripId));
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.json(), { url: GOOD });
    assert.ok(!r.body.includes("internal-detail") && !r.body.includes("192.0.2.77"));
    for (const name of ["x-secret", "set-cookie", "x-powered-by"]) assert.equal(r.headers[name], undefined, name);
  });

  test("the cover route's own behaviour is unchanged: with a source and no hero it is still 404 (the page asks for the source only after that)", async () => {
    const f = await fixture();
    answer = { status: 404, headers: { "content-type": "application/json" }, body: '{"error":"NOT_FOUND"}' };
    const r = await get(f.owner, `/v1/trips/${f.tripId}/cover`);
    assert.equal(r.statusCode, 404);
    assert.deepEqual(seen.map((s) => s.url), [`/internal/t/${f.tripId}/hero`]);
  });
});
