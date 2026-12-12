/**
 * The trip page's cover photo and address (docs/specs/sprint-9/x-dashboard-user-pages.md, S2: AC-6, AC-7).
 *
 *   GET /v1/trips/:id        gains `siteUrl` (https://<public_host> of the trip's READY route), beside `ui`, only for an
 *                            organizer-side viewer with dashboard access and only while the trip switch `dashboard_v2` is on.
 *   GET /v1/trips/:id/cover  the trip site's hero photo, read through the runtime gateway's internal channel with the exchange
 *                            key. The same audience as `ui`; 404 for everyone else, as the trip routes answer; 404 while the
 *                            switch is off (and then NO request goes to the gateway); 404 for any failure, with nothing the
 *                            gateway or the site said in the body.
 *
 * The gateway here is a real HTTP server on a loopback port that records every request, so "no fetch" is asserted as "the
 * gateway saw nothing", and what the portal sends it (the exchange key, the trip id, never the caller's cookie) is read off the
 * wire. Image bytes are built in memory (hard rule 3). Every response the boundary review needs is an EVIDENCE line.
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
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGPg62/7DwAD9QIjIm2vNAAAAABJRU5ErkJggg==", "base64");
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1)]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x24, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.alloc(32, 1)]);
const AVIF = Buffer.concat([Buffer.from([0, 0, 0, 0x1c]), Buffer.from("ftypavif"), Buffer.alloc(32, 1)]);
const UPSTREAM = "http://192.0.2.77:4100"; // a documentation address: the LAN origin that must never be shown

const profile = validateArchitectureProfile({
  version: 1, environment: "test", public_api: { bind_host: "127.0.0.1", port: 4310 },
  worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: 4311 },
  database: { connection_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
  adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" },
  test_resources: { enabled: false },
});

type Answer = { status: number; headers: Record<string, string>; body: Buffer | string };
type Seen = { method: string; url: string; key: string | undefined; cookie: string | undefined; authorization: string | undefined };

describe("dashboard_v2: the trip address and the cover photo", { skip: SKIP }, () => {
  let pool: pg.Pool;
  let gateway: http.Server;
  let gatewayOrigin = "";
  const seen: Seen[] = [];
  let answer: Answer = { status: 200, headers: {}, body: "" };
  const imageAnswer = (bytes: Buffer, type = "image/png", extra: Record<string, string> = {}): Answer => ({ status: 200, headers: { "content-type": type, "x-hero-focal-x": "0.25", "x-hero-focal-y": "0.75", ...extra }, body: bytes });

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
  // The WHOLE response, never a projection of it: the boundary review reads what a caller is actually sent. Image bodies are
  // printed as their length and type, never as bytes.
  const evidence = (label: string, r: { statusCode: number; body: string; headers: Record<string, unknown> }) => {
    const binary = String(r.headers["content-type"] ?? "").startsWith("image/");
    const headers = Object.fromEntries(Object.entries(r.headers).filter(([name]) => ["content-type", "content-length", "cache-control", "x-content-type-options", "x-cover-focal-x", "x-cover-focal-y"].includes(name)));
    console.log(`EVIDENCE ${label}: HTTP ${r.statusCode} headers=${JSON.stringify(headers)} body=${binary ? `<${r.body.length} bytes of ${r.headers["content-type"]}>` : r.body}`);
  };
  const setSwitch = async (tripId: string, enabled: boolean) => {
    const result = await setFeatureSwitch(pool, { switch: "dashboard_v2", enabled, scope: "trip", trip: tripId, live: true, by: "test" });
    if (!result.ok) throw new Error(`could not set the switch: ${JSON.stringify(result)}`);
  };
  const route = (tripId: string, opts: { state?: string; host?: string | null } = {}) => pool.query(
    "INSERT INTO control_plane.runtime_routes(trip_id, route_ref, state, public_host, upstream_url) VALUES ($1,$2,$3,$4,$5)",
    [tripId, uid("route"), opts.state ?? "ready", opts.host === undefined ? `alsace-${hex()}.example.test` : opts.host, UPSTREAM]);
  const fixture = async (opts: { switchOn?: boolean } = {}) => {
    const tripId = await mkTrip(pool, { title: "Alsace" });
    const ownerId = await mkUser(pool, "Dana Owner"); await mkMember(pool, tripId, ownerId, "owner");
    const organizerId = await mkUser(pool, "Olive Organizer"); await mkMember(pool, tripId, organizerId, "organizer");
    const memberId = await mkUser(pool, "Noa Member"); await mkMember(pool, tripId, memberId, "member");
    if (opts.switchOn !== false) await setSwitch(tripId, true);
    answer = imageAnswer(PNG);
    seen.length = 0;
    return { tripId, ownerId, organizerId, memberId, owner: await fullSession(ownerId), organizer: await fullSession(organizerId), member: await fullSession(memberId) };
  };

  // ── the address ────────────────────────────────────────────────────────────────────────────────────────────────

  describe("siteUrl", () => {
    test("AC-7: the owner is told https://<public_host>, never the upstream URL, with the switch on and a ready route", async () => {
      const f = await fixture();
      await route(f.tripId, { host: "alsace-family.example.test" });
      const r = await get(f.owner, `/v1/trips/${f.tripId}`);
      evidence("owner, switch on, ready route, GET /v1/trips/:id (siteUrl only)", { ...r, body: JSON.stringify({ siteUrl: r.json().siteUrl, ui: r.json().ui, runtimeReady: r.json().runtimeReady }) });
      assert.equal(r.statusCode, 200);
      assert.equal(r.json().siteUrl, "https://alsace-family.example.test");
      assert.ok(!r.body.includes("192.0.2.77") && !r.body.includes(UPSTREAM) && !r.body.includes("upstream"), "an internal upstream is never in the payload");
      assert.ok(!r.body.includes("/t/"), "nor the gateway path");
    });

    test("a second organizer and a Telegram-minted (scoped) organizer session are told too", async () => {
      const f = await fixture();
      await route(f.tripId, { host: "alsace-two.example.test" });
      assert.equal((await get(f.organizer, `/v1/trips/${f.tripId}`)).json().siteUrl, "https://alsace-two.example.test");
      const scoped = await telegramSession(f.ownerId, f.tripId);
      const r = await get(scoped, `/v1/trips/${f.tripId}`);
      evidence("scoped Telegram session, GET /v1/trips/:id (siteUrl only)", { ...r, body: JSON.stringify({ siteUrl: r.json().siteUrl }) });
      assert.equal(r.json().siteUrl, "https://alsace-two.example.test");
    });

    test("switch off: no siteUrl and no route lookup shapes the payload (the old page is unchanged)", async () => {
      const f = await fixture({ switchOn: false });
      await route(f.tripId, { host: "alsace-off.example.test" });
      const r = await get(f.owner, `/v1/trips/${f.tripId}`);
      assert.equal(r.statusCode, 200);
      assert.ok(!("siteUrl" in r.json()));
      assert.deepEqual(r.json().ui, { dashboardV2: false, webChat: false });
      assert.ok(!r.body.includes("alsace-off"));
    });

    test("no route, a route that is not ready, or a ready route with no public host: nothing is shown (no fallback to anything internal)", async () => {
      const none = await fixture();
      const none1 = await get(none.owner, `/v1/trips/${none.tripId}`);
      assert.ok(!("siteUrl" in none1.json()));
      const notReady = await fixture();
      await route(notReady.tripId, { state: "pending", host: "alsace-pending.example.test" });
      const notReady1 = await get(notReady.owner, `/v1/trips/${notReady.tripId}`);
      assert.ok(!("siteUrl" in notReady1.json()));
      assert.ok(!notReady1.body.includes("alsace-pending"));
      const noHost = await fixture();
      await route(noHost.tripId, { host: null });
      const noHost1 = await get(noHost.owner, `/v1/trips/${noHost.tripId}`);
      evidence("ready route with no public_host, GET /v1/trips/:id", { ...noHost1, body: JSON.stringify({ hasSiteUrl: "siteUrl" in noHost1.json(), runtimeReady: noHost1.json().runtimeReady }) });
      assert.ok(!("siteUrl" in noHost1.json()));
      assert.ok(!noHost1.body.includes("192.0.2.77"), "the LAN origin is never a substitute");
    });

    test("a recorded public_host that is an IP literal or a private-network name is never shown (boundary review of #747, finding 1)", async () => {
      for (const host of ["10.0.0.5", "192.168.0.60", "trip.lan", "x.local", "svc.internal", "box.home", "a.localhost", "5.4.3.2.in-addr.arpa"]) {
        const f = await fixture();
        await route(f.tripId, { host });
        const r = await get(f.owner, `/v1/trips/${f.tripId}`);
        assert.equal(r.statusCode, 200);
        assert.ok(!("siteUrl" in r.json()), `no siteUrl for public_host ${host}`);
        assert.ok(!r.body.includes(host), `${host} is not in the payload`);
      }
      const ok = await fixture();
      await route(ok.tripId, { host: "alsace.trips.example.test" });
      assert.equal((await get(ok.owner, `/v1/trips/${ok.tripId}`)).json().siteUrl, "https://alsace.trips.example.test");
    });

    test("a member's payload carries no siteUrl and no ui: the member route is a 404, even with the switch on and a route", async () => {
      const f = await fixture();
      await route(f.tripId, { host: "alsace-member.example.test" });
      const r = await get(f.member, `/v1/trips/${f.tripId}`);
      evidence("member, switch on, GET /v1/trips/:id", r);
      assert.equal(r.statusCode, 404);
      assert.ok(!r.body.includes("siteUrl") && !r.body.includes("alsace-member"));
      const list = await get(f.member, "/v1/trips");
      assert.ok(!list.body.includes("siteUrl") && !list.body.includes("alsace-member") && !list.body.includes("cover"));
    });

    test("a role=member row WITH dashboard_access is served the page but is not told the address", async () => {
      const f = await fixture();
      await route(f.tripId, { host: "alsace-sneaky.example.test" });
      await pool.query("UPDATE control_plane.trip_memberships SET dashboard_access = true WHERE trip_id = $1 AND user_id = $2", [f.tripId, f.memberId]);
      const r = await get(f.member, `/v1/trips/${f.tripId}`);
      evidence("role=member with dashboard_access, GET /v1/trips/:id", { ...r, body: JSON.stringify({ keys: Object.keys(r.json()).filter((key) => ["siteUrl", "ui", "cover"].includes(key)) }) });
      assert.equal(r.statusCode, 200);
      assert.ok(!("siteUrl" in r.json()) && !("ui" in r.json()) && !("cover" in r.json()));
      assert.ok(!r.body.includes("alsace-sneaky"));
    });

    test("the list entries never carry it: a trip in the list is not the trip page", async () => {
      const f = await fixture();
      await route(f.tripId, { host: "alsace-list.example.test" });
      const list = await get(f.owner, "/v1/trips");
      assert.ok(!list.body.includes("alsace-list") && !list.body.includes("siteUrl"));
    });
  });

  // ── the cover ──────────────────────────────────────────────────────────────────────────────────────────────────

  describe("GET /v1/trips/:id/cover", () => {
    test("the owner gets the image bytes with the gateway's type, private caching, nosniff and the focal point; the gateway is asked with the exchange key and nothing of the caller's", async () => {
      const f = await fixture();
      const r = await get(f.owner, `/v1/trips/${f.tripId}/cover`);
      evidence("owner, switch on, GET /v1/trips/:id/cover", r);
      assert.equal(r.statusCode, 200);
      assert.equal(r.headers["content-type"], "image/png");
      assert.equal(r.headers["cache-control"], "private, max-age=300");
      assert.equal(r.headers["x-content-type-options"], "nosniff");
      assert.equal(r.headers["x-cover-focal-x"], "0.25");
      assert.equal(r.headers["x-cover-focal-y"], "0.75");
      assert.deepEqual(r.rawPayload, PNG);
      assert.equal(seen.length, 1);
      assert.deepEqual([seen[0]!.method, seen[0]!.url, seen[0]!.key], ["GET", `/internal/t/${f.tripId}/hero`, EXCHANGE_KEY]);
      assert.equal(seen[0]!.cookie, undefined, "the caller's session cookie is never sent on");
      assert.equal(seen[0]!.authorization, undefined);
    });

    test("every allowed type is served as itself: jpeg, png, webp, avif", async () => {
      const f = await fixture();
      for (const [bytes, type] of [[JPEG, "image/jpeg"], [PNG, "image/png"], [WEBP, "image/webp"], [AVIF, "image/avif"]] as const) {
        answer = imageAnswer(bytes, type);
        const r = await get(f.owner, `/v1/trips/${f.tripId}/cover`);
        assert.equal(r.statusCode, 200, type);
        assert.equal(r.headers["content-type"], type);
        assert.deepEqual(r.rawPayload, bytes, type);
      }
    });

    test("a second organizer and a Telegram-minted (scoped) session are served", async () => {
      const f = await fixture();
      assert.equal((await get(f.organizer, `/v1/trips/${f.tripId}/cover`)).statusCode, 200);
      const scoped = await telegramSession(f.ownerId, f.tripId);
      const r = await get(scoped, `/v1/trips/${f.tripId}/cover`);
      evidence("scoped Telegram session, GET /v1/trips/:id/cover", r);
      assert.equal(r.statusCode, 200);
      assert.deepEqual(r.rawPayload, PNG);
    });

    test("a MEMBER is 404 with the same body as a trip that does not exist, and the gateway is never asked", async () => {
      const f = await fixture();
      const r = await get(f.member, `/v1/trips/${f.tripId}/cover`);
      const ghost = await get(f.member, "/v1/trips/trip_doesnotexist000/cover");
      evidence("member, switch on, GET /v1/trips/:id/cover", r);
      assert.equal(r.statusCode, 404);
      assert.equal(r.body, '{"error":"NOT_FOUND"}');
      assert.equal(r.body, ghost.body);
      assert.deepEqual(seen, []);
    });

    test("a role=member row WITH dashboard_access is 404, and the gateway is never asked", async () => {
      const f = await fixture();
      await pool.query("UPDATE control_plane.trip_memberships SET dashboard_access = true WHERE trip_id = $1 AND user_id = $2", [f.tripId, f.memberId]);
      const r = await get(f.member, `/v1/trips/${f.tripId}/cover`);
      evidence("role=member with dashboard_access, GET /v1/trips/:id/cover", r);
      assert.equal(r.statusCode, 404);
      assert.deepEqual(seen, []);
    });

    test("an organizer of ANOTHER trip is 404 and the gateway is never asked", async () => {
      const f = await fixture();
      const other = await fixture();
      seen.length = 0;
      const r = await get(other.owner, `/v1/trips/${f.tripId}/cover`);
      assert.equal(r.statusCode, 404);
      assert.deepEqual(seen, []);
    });

    test("no session is 401 and the gateway is never asked", async () => {
      const f = await fixture();
      const r = await get(null, `/v1/trips/${f.tripId}/cover`);
      evidence("no session, GET /v1/trips/:id/cover", r);
      assert.equal(r.statusCode, 401);
      assert.deepEqual(seen, []);
    });

    test("switch off is 404 (not a 200 with the old page's data), and the gateway is never asked", async () => {
      const f = await fixture({ switchOn: false });
      const r = await get(f.owner, `/v1/trips/${f.tripId}/cover`);
      evidence("owner, switch OFF, GET /v1/trips/:id/cover", r);
      assert.equal(r.statusCode, 404);
      assert.equal(r.body, '{"error":"NOT_FOUND"}');
      assert.deepEqual(seen, []);
      await setSwitch(f.tripId, true);
      assert.equal((await get(f.owner, `/v1/trips/${f.tripId}/cover`)).statusCode, 200);
    });

    test("a site that answers something that is not one of the four image types is 404, and its body is not passed on", async () => {
      const f = await fixture();
      for (const [type, body] of [["text/html", "<script>alert(1)</script>"], ["image/svg+xml", "<svg onload=alert(1)/>"], ["image/gif", "GIF89a"], ["application/json", '{"upstream":"http://192.0.2.77:4100"}'], ["", "bare"]] as const) {
        answer = { status: 200, headers: type ? { "content-type": type } : {}, body };
        const r = await get(f.owner, `/v1/trips/${f.tripId}/cover`);
        assert.equal(r.statusCode, 404, `type ${type || "(none)"}`);
        assert.equal(r.body, '{"error":"NOT_FOUND"}');
      }
      assert.ok(seen.length >= 5, "the gateway WAS asked each time (the refusal is the portal's own)");
    });

    test("an image type whose bytes are not that image (HTML under image/png) is 404", async () => {
      const f = await fixture();
      for (const [type, body] of [["image/png", "<html><script>alert(1)</script></html>"], ["image/jpeg", PNG], ["image/webp", JPEG], ["image/avif", PNG], ["image/png", ""]] as const) {
        answer = imageAnswer(typeof body === "string" ? Buffer.from(body) : body, type);
        const r = await get(f.owner, `/v1/trips/${f.tripId}/cover`);
        assert.equal(r.statusCode, 404, `${type} over ${typeof body === "string" ? body.slice(0, 12) : "other bytes"}`);
        assert.equal(r.body, '{"error":"NOT_FOUND"}');
      }
    });

    test("a body past 8 MB is 404, declared or not (a chunked body is cut at the cap, not buffered whole)", async () => {
      const f = await fixture();
      answer = imageAnswer(Buffer.concat([PNG, Buffer.alloc(8 * 1024 * 1024 + 1, 7)]));
      const r = await get(f.owner, `/v1/trips/${f.tripId}/cover`);
      evidence("owner, a 9 MB hero, GET /v1/trips/:id/cover", r);
      assert.equal(r.statusCode, 404);
      assert.equal(r.body, '{"error":"NOT_FOUND"}');
    });

    test("the gateway failing (500, 502, 404 'no hero', a redirect, a dead port) is 404 and the body says nothing of why", async () => {
      const f = await fixture();
      for (const status of [404, 500, 502, 503, 302, 401]) {
        answer = { status, headers: status === 302 ? { location: "http://192.0.2.77:4100/leak" } : { "content-type": "text/plain" }, body: "stack at /srv/trip/server.js:12 postgres://secret SECRETPATH 192.0.2.77" };
        const r = await get(f.owner, `/v1/trips/${f.tripId}/cover`);
        assert.equal(r.statusCode, 404, `gateway ${status}`);
        assert.equal(r.body, '{"error":"NOT_FOUND"}');
        assert.ok(!r.body.includes("SECRET") && !r.body.includes("192.0.2.77"));
      }
      const dead = makeApp({ runtimeOrigin: "http://127.0.0.1:9" });
      try {
        const r = await get(f.owner, `/v1/trips/${f.tripId}/cover`, dead);
        evidence("owner, the gateway is unreachable, GET /v1/trips/:id/cover", r);
        assert.equal(r.statusCode, 404);
        assert.equal(r.body, '{"error":"NOT_FOUND"}');
      } finally { await dead.close(); }
    });

    test("the focal point: numbers in 0..1 are passed on; anything else is dropped, and a header the gateway sets itself is never forwarded", async () => {
      const f = await fixture();
      answer = imageAnswer(PNG, "image/png", { "x-hero-focal-x": "evil", "x-hero-focal-y": "9", "x-secret": "internal", "set-cookie": "a=b" });
      const r = await get(f.owner, `/v1/trips/${f.tripId}/cover`);
      assert.equal(r.statusCode, 200);
      assert.equal(r.headers["x-cover-focal-x"], undefined);
      assert.equal(r.headers["x-cover-focal-y"], undefined);
      assert.equal(r.headers["x-secret"], undefined);
      assert.equal(r.headers["set-cookie"], undefined);
      answer = imageAnswer(PNG, "image/png", { "x-hero-focal-x": "0", "x-hero-focal-y": "1" });
      const edge = await get(f.owner, `/v1/trips/${f.tripId}/cover`);
      assert.deepEqual([edge.headers["x-cover-focal-x"], edge.headers["x-cover-focal-y"]], ["0", "1"]);
    });

    test("a failed switch read is a 404 (fail closed to the old page), with no gateway call", async () => {
      const f = await fixture();
      const broken = new Proxy(pool, {
        get(target, property, receiver) {
          if (property === "query") {
            return (text: unknown, ...rest: unknown[]) => {
              if (typeof text === "string" && text.includes("feature_enabled")) return Promise.reject(Object.assign(new Error("connection string leak postgres://secret"), { code: "57P01" }));
              return (target.query as (...args: unknown[]) => unknown)(text, ...rest);
            };
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as pg.Pool;
      const flaky = makeApp({ db: broken });
      try {
        const r = await get(f.owner, `/v1/trips/${f.tripId}/cover`, flaky);
        assert.equal(r.statusCode, 404);
        assert.ok(!r.body.includes("secret"));
        assert.deepEqual(seen, []);
      } finally { await flaky.close(); }
    });
  });
});
