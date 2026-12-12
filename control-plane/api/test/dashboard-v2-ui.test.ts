/**
 * The organizer dashboard's new look (docs/specs/sprint-9/x-dashboard-user-pages.md, S1, "Contracts -> Rollout (D9)").
 *   GET /v1/trips/:id  carries `ui: { dashboardV2 }` ONLY for an organizer-side viewer with dashboard access, read from the
 *                      trip switch `dashboard_v2`; a member's payload has no `ui` field at all; any failed read is `false`.
 *   GET /v1/me         carries `ui: { dashboardV2 }` from the control-plane config key `web.dashboard_v2` (default false).
 * Every response that matters to the boundary review is printed as an `EVIDENCE` line (status and body).
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { validateArchitectureProfile } from "../src/config.js";
import { setFeatureSwitch } from "../src/feature-switches.js";
import { findSwitch } from "../../../shared/feature-switches.js";
import { digestTelegramId } from "../src/identity.js";
import { sha256, type PortalDependencies } from "../src/portal.js";
import { TEST_BOT_TOKEN, launchFields, signedInitData } from "./support/mini-app-init-data.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { freshDatabase, mkMember, mkTrip, mkUser, uid } from "./support/whatsapp-fixture.js";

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

describe("dashboard_v2 ui flags", { skip: SKIP }, () => {
  let pool: pg.Pool;
  const makeApp = (extra: Partial<PortalDependencies> = {}, db?: pg.Pool) => buildApp(profile, {
    portal: {
      db: db ?? pool, runtimeAccounts: { participantExists: async () => true, provisionParticipant: async () => {} },
      publicOrigin: ORIGIN, runtimeOrigin: "http://runtime.example.test", runtimeExchangeKey: "exchange-key",
      runtimeUpstreamHostSuffixes: ["internal"], telegramBotUsername: "kinerary_bot", sessionTtlSeconds: 3600,
      enrollmentTtlSeconds: 3600, approvalTtlSeconds: 3600,
      telegramMiniApp: { botToken: TEST_BOT_TOKEN, maxAgeSeconds: 300, enabled: () => true },
      emailAuthLog: () => {},
      ...extra,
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
  const get = (session: Sess, url: string, a = app) => a.inject({ method: "GET", url, headers: { cookie: session.cookie, origin: ORIGIN } });
  // The WHOLE response body, never a projection of it: the boundary review reads what a caller is actually sent.
  const evidence = (label: string, r: { statusCode: number; body: string }) => console.log(`EVIDENCE ${label}: HTTP ${r.statusCode} body=${r.body}`);
  const setSwitch = async (tripId: string, enabled: boolean) => {
    const result = await setFeatureSwitch(pool, { switch: "dashboard_v2", enabled, scope: "trip", trip: tripId, live: true, by: "test" });
    if (!result.ok) throw new Error(`could not set the switch: ${JSON.stringify(result)}`);
  };
  const fixture = async () => {
    const tripId = await mkTrip(pool, { title: "Alsace" });
    const ownerId = await mkUser(pool, "Dana Owner"); await mkMember(pool, tripId, ownerId, "owner");
    const organizerId = await mkUser(pool, "Olive Organizer"); await mkMember(pool, tripId, organizerId, "organizer");
    const memberId = await mkUser(pool, "Noa Member"); await mkMember(pool, tripId, memberId, "member");
    return { tripId, ownerId, organizerId, memberId, owner: await fullSession(ownerId), organizer: await fullSession(organizerId), member: await fullSession(memberId) };
  };

  test("the switch is registered, not member-visible and runs on the control plane", () => {
    assert.deepEqual(findSwitch("dashboard_v2"), {
      name: "dashboard_v2", summary: "The organizer dashboard's new trip page layout (x-dashboard-user-pages)",
      surfaces: ["control_plane"], memberVisible: false,
    });
  });

  test("an owner's trip carries ui.dashboardV2 = false while the switch is off, true once it is on, and false again when it is off", async () => {
    const f = await fixture();
    const off = await get(f.owner, `/v1/trips/${f.tripId}`);
    evidence("owner, switch off, GET /v1/trips/:id", off);
    assert.equal(off.statusCode, 200);
    assert.deepEqual(off.json().ui, { dashboardV2: false, webChat: false });
    await setSwitch(f.tripId, true);
    const on = await get(f.owner, `/v1/trips/${f.tripId}`);
    evidence("owner, switch on, GET /v1/trips/:id", on);
    assert.deepEqual(on.json().ui, { dashboardV2: true, webChat: false });
    await setSwitch(f.tripId, false);
    assert.deepEqual((await get(f.owner, `/v1/trips/${f.tripId}`)).json().ui, { dashboardV2: false, webChat: false });
  });

  test("a second organizer (dashboard access) is told too; the switch is per trip, so another trip stays false", async () => {
    const f = await fixture();
    const other = await fixture();
    await setSwitch(f.tripId, true);
    assert.deepEqual((await get(f.organizer, `/v1/trips/${f.tripId}`)).json().ui, { dashboardV2: true, webChat: false });
    assert.deepEqual((await get(other.owner, `/v1/trips/${other.tripId}`)).json().ui, { dashboardV2: false, webChat: false });
  });

  test("a Telegram-minted (scoped) organizer session is told too: the layout is the same, only the locks differ", async () => {
    const f = await fixture();
    await setSwitch(f.tripId, true);
    const scoped = await telegramSession(f.ownerId, f.tripId);
    const r = await get(scoped, `/v1/trips/${f.tripId}`);
    evidence("scoped Telegram session, switch on, GET /v1/trips/:id", r);
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.json().ui, { dashboardV2: true, webChat: false });
  });

  test("a MEMBER's payload has no ui field: the member route answers 404, the member's list has no ui, even with the switch on", async () => {
    const f = await fixture();
    await setSwitch(f.tripId, true);
    const detail = await get(f.member, `/v1/trips/${f.tripId}`);
    evidence("member, switch on, GET /v1/trips/:id", detail);
    assert.equal(detail.statusCode, 404);
    assert.ok(!detail.body.includes("dashboardV2") && !detail.body.includes("\"ui\""));
    const list = await get(f.member, "/v1/trips");
    evidence("member, switch on, GET /v1/trips", list);
    assert.equal(list.statusCode, 200);
    assert.equal(list.json().trips.length, 1);
    assert.ok(!("ui" in list.json().trips[0]));
    assert.ok(!list.body.includes("dashboardV2") && !list.body.toLowerCase().includes("dashboard_v2"));
  });

  test("a role=member row that DOES have dashboard_access is still not told: the gate is organizer-side AND dashboard access", async () => {
    const f = await fixture();
    await setSwitch(f.tripId, true);
    await pool.query("UPDATE control_plane.trip_memberships SET dashboard_access = true WHERE trip_id = $1 AND user_id = $2", [f.tripId, f.memberId]);
    const r = await get(f.member, `/v1/trips/${f.tripId}`);
    evidence("role=member with dashboard_access, switch on, GET /v1/trips/:id", r);
    assert.equal(r.statusCode, 200, "the route still serves the page");
    assert.ok(!("ui" in r.json()), "but never names the switch to a member");
    // and the organizer's own list entry does not carry it either: the list is not a trip page
    const list = await get(f.owner, "/v1/trips");
    assert.ok(list.json().trips.every((trip: Record<string, unknown>) => !("ui" in trip)));
  });

  test("a failed switch read answers false, not an error (AC-R4: the old page)", async () => {
    const f = await fixture();
    await setSwitch(f.tripId, true);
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
    const lines: string[] = [];
    const flaky = makeApp({ emailAuthLog: (line: string) => lines.push(line) }, broken);
    try {
      const r = await get(f.owner, `/v1/trips/${f.tripId}`, flaky);
      evidence("owner, switch read throws, GET /v1/trips/:id", r);
      assert.equal(r.statusCode, 200);
      assert.deepEqual(r.json().ui, { dashboardV2: false, webChat: false });
      assert.ok(!r.body.includes("secret"));
    } finally { await flaky.close(); }
  });

  test("GET /v1/me carries ui.dashboardV2 from the config key: false by default, true when set, for full and scoped sessions", async () => {
    const f = await fixture();
    const byDefault = await get(f.owner, "/v1/me");
    evidence("GET /v1/me, web.dashboard_v2 unset", byDefault);
    assert.equal(byDefault.statusCode, 200);
    assert.deepEqual(byDefault.json().ui, { dashboardV2: false });
    const on = makeApp({ dashboardV2: true });
    try {
      const r = await get(f.owner, "/v1/me", on);
      evidence("GET /v1/me, web.dashboard_v2 true", r);
      assert.deepEqual(r.json().ui, { dashboardV2: true });
      const scoped = await telegramSession(f.ownerId, f.tripId);
      const s = await get(scoped, "/v1/me", on);
      assert.equal(s.json().scope, "telegram");
      assert.deepEqual(s.json().ui, { dashboardV2: true });
    } finally { await on.close(); }
    const off = makeApp({ dashboardV2: false });
    try { assert.deepEqual((await get(f.owner, "/v1/me", off)).json().ui, { dashboardV2: false }); } finally { await off.close(); }
  });

  test("the config key is an optional boolean that defaults to false, and refuses anything else", () => {
    const base = {
      version: 1, environment: "development", public_api: { bind_host: "127.0.0.1", port: 4310 },
      worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: 4311 },
      database: { connection_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
      adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "file" },
      test_resources: { enabled: false },
    };
    const web = {
      public_origin: "http://127.0.0.1:4173", runtime_origin: "http://127.0.0.1:4320", runtime_exchange_key_secret_ref: "env://RUNTIME_EXCHANGE_KEY",
      runtime_upstream_host_suffixes: ["localhost"], telegram_bot_username: "kinerary_bot",
    };
    assert.equal(validateArchitectureProfile({ ...base, web }).web?.dashboard_v2, false);
    assert.equal(validateArchitectureProfile({ ...base, web: { ...web, dashboard_v2: true } }).web?.dashboard_v2, true);
    assert.throws(() => validateArchitectureProfile({ ...base, web: { ...web, dashboard_v2: "yes" } }));
  });
});
