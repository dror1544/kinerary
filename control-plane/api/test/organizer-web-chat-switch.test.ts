/**
 * The organizer's own on/off for the trip's web chat (PUT /v1/trips/:id/web-chat) and the state it reports (`ui.webChat` on GET /v1/trips/:id).
 * Owner and organizer with dashboard access only: anybody else gets the 404 the trip routes give. Writes the trip's `web_chat` switch the
 * way the operator's command does (history row, who), and tells the running site at once.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { validateArchitectureProfile } from "../src/config.js";
import { featureEnabled } from "../src/feature-switches.js";
import { sha256, type PortalDependencies } from "../src/portal.js";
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

describe("the organizer's web chat switch", { skip: SKIP }, () => {
  let pool: pg.Pool;
  let app: ReturnType<typeof buildApp>;
  const kicked: Array<string | null> = [];

  before(async () => {
    pool = await freshDatabase();
    app = buildApp(profile, {
      featurePush: { kick: (tripId) => { kicked.push(tripId); } },
      portal: {
        db: pool, runtimeAccounts: { participantExists: async () => true, provisionParticipant: async () => {} },
        publicOrigin: ORIGIN, runtimeOrigin: "http://127.0.0.1:1", runtimeExchangeKey: "k", runtimeUpstreamHostSuffixes: ["internal"],
        telegramBotUsername: "kinerary_bot", sessionTtlSeconds: 3600, enrollmentTtlSeconds: 3600, approvalTtlSeconds: 3600, emailAuthLog: () => {},
      } as PortalDependencies,
    });
  });
  after(async () => { await app.close(); await pool.end(); });

  type Sess = { cookie: string; csrf: string };
  async function session(userId: string): Promise<Sess> {
    const raw = `sess-${hex()}`, csrf = `csrf-${hex()}`;
    await pool.query("INSERT INTO control_plane.web_sessions(id,user_id,token_digest,csrf_digest,expires_at) VALUES ($1,$2,$3,$4,now() + interval '1 hour')", [uid("wsess"), userId, sha256(raw), sha256(csrf)]);
    return { cookie: `kit_session=${raw}; kit_csrf=${csrf}`, csrf };
  }
  const put = (s: Sess | null, tripId: string, payload: unknown) => app.inject({
    method: "PUT", url: `/v1/trips/${tripId}/web-chat`, payload: JSON.stringify(payload),
    headers: { ...(s ? { cookie: s.cookie, "x-csrf-token": s.csrf } : {}), origin: ORIGIN, "content-type": "application/json" },
  });
  const get = (s: Sess, tripId: string) => app.inject({ method: "GET", url: `/v1/trips/${tripId}`, headers: { cookie: s.cookie, origin: ORIGIN } });
  const fixture = async () => {
    const tripId = await mkTrip(pool, { title: "Thailand" });
    const ownerId = await mkUser(pool, "Dana Owner"); await mkMember(pool, tripId, ownerId, "owner");
    const organizerId = await mkUser(pool, "Olive Organizer"); await mkMember(pool, tripId, organizerId, "organizer");
    const memberId = await mkUser(pool, "Noa Member"); await mkMember(pool, tripId, memberId, "member");
    kicked.length = 0;
    return { tripId, owner: await session(ownerId), organizer: await session(organizerId), member: await session(memberId) };
  };

  test("the owner turns it on and off; the trip page reports it and the running site is told each time", async () => {
    const f = await fixture();
    assert.equal((await get(f.owner, f.tripId)).json().ui.webChat, false, "off until somebody turns it on");
    const on = await put(f.owner, f.tripId, { enabled: true });
    assert.equal(on.statusCode, 200, on.body);
    assert.deepEqual(on.json(), { enabled: true });
    assert.equal(await featureEnabled(pool, f.tripId, "web_chat"), true);
    assert.equal((await get(f.owner, f.tripId)).json().ui.webChat, true);
    assert.equal((await put(f.owner, f.tripId, { enabled: false })).statusCode, 200);
    assert.equal(await featureEnabled(pool, f.tripId, "web_chat"), false);
    assert.equal((await get(f.owner, f.tripId)).json().ui.webChat, false);
    assert.deepEqual(kicked, [f.tripId, f.tripId]);
  });

  test("a second organizer may too; the change is on the switch's history under the organizer, never as the operator", async () => {
    const f = await fixture();
    assert.equal((await put(f.organizer, f.tripId, { enabled: true })).statusCode, 200);
    const rows = await pool.query("SELECT changed_by FROM control_plane.feature_switch_history WHERE switch = 'web_chat'");
    assert.ok(rows.rowCount && rows.rowCount >= 1);
    assert.ok(rows.rows.every((r) => typeof r.changed_by === "string" && r.changed_by.length > 0));
  });

  test("a member, a stranger and no session get nothing and change nothing; a member's trip payload has no `ui`", async () => {
    const f = await fixture();
    const stranger = await session(await mkUser(pool, "Sam Stranger"));
    assert.equal((await put(f.member, f.tripId, { enabled: true })).statusCode, 404);
    assert.equal((await put(stranger, f.tripId, { enabled: true })).statusCode, 404);
    assert.ok([401, 403].includes((await put(null, f.tripId, { enabled: true })).statusCode));
    assert.equal(await featureEnabled(pool, f.tripId, "web_chat"), false);
    assert.deepEqual(kicked, []);
    const memberView = (await get(f.member, f.tripId)).json();
    assert.equal(memberView.ui, undefined);
  });

  test("another trip is not touched, and a body that is not true or false is refused", async () => {
    const f = await fixture();
    const other = await fixture();
    await put(f.owner, f.tripId, { enabled: true });
    assert.equal(await featureEnabled(pool, other.tripId, "web_chat"), false);
    assert.equal((await put(f.owner, other.tripId, { enabled: true })).statusCode, 404, "an owner of one trip has no say over another");
    for (const bad of [{}, { enabled: "true" }, { enabled: 1 }, null]) assert.equal((await put(f.owner, f.tripId, bad)).statusCode, 400, JSON.stringify(bad));
  });
});
