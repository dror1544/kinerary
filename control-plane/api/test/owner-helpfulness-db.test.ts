/**
 * Owner dashboard F5: the helpfulness scorecard over the owner API (docs/specs/sprint-10/x-owner-f5-helpfulness.md, sections 3 to 6).
 *   AC-F5-1  no key, a wrong key, an organizer's session or token, the agent key and a wrong host are refused on both routes; a read key, an act key and an owner session read.
 *   AC-10    neither route's body holds a name, a phone number, a chat id, a platform user id or a user id, with all of them seeded on the trip.
 *   AC-24    two reads are byte-identical; each rate's two counts equal a direct count over the seeded rows; a multi-day total is the sum of its days.
 *   AC-F5-2  a day with no event is absent; a range with none says `recorded: false`.
 *   AC-F5-3  a range over 31 days, a malformed date and an unknown zone are 400 and no data query runs.
 *   AC-F5-4  an event at 23:30 UTC is the next day for Asia/Jerusalem and the same day for UTC; a day with a clock change is one day.
 * Events are written through `writeAssistantEvents` (so each one passes the contract); the ledger is read from rows seeded as the relay writes them.
 * Test key literals are built at run time: a source literal that looks like a key is refused by the host's push protection.
 * `HELPFULNESS_TRANSCRIPT=1` prints every request and its answer for the boundary review.
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { validateArchitectureProfile } from "../src/config.js";
import { writeAssistantEvents } from "../src/analytics/store.js";
import { tooManyEvents } from "../src/owner-helpfulness.js";
import type { AssistantEvent } from "../src/analytics/contract.js";
import { applyMigrations } from "../src/migrations.js";
import { createOwnerAccount } from "../src/owner-auth.js";
import { totpCode } from "../src/owner-totp.js";
import type { OwnerDependencies } from "../src/owner-routes.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const skip = !testDatabaseUrl();
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const HOST = "owner.example.test";
const ORIGIN = `https://${HOST}`;
const PASSWORD = "correct horse battery staple";
const suffix = randomBytes(4).toString("hex");
const id = (prefix: string) => `${prefix}_${suffix}${randomBytes(6).toString("hex")}`;
const profile = validateArchitectureProfile({
  version: 1, environment: "test", public_api: { bind_host: "127.0.0.1", port: 4310 },
  worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: 4311 },
  database: { connection_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
  adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" },
  test_resources: { enabled: false },
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type J = any;
let pool: pg.Pool;
const clock = 1_800_000_000_000; // 2027-01-15T08:00:00Z
const logLines: string[] = [];
const apps: Array<ReturnType<typeof buildApp>> = [];
/** Every query the API's own pool ran, in order: the spy for "no data query ran". */
const queries: string[] = [];
function appOnce() {
  const spy = new Proxy(pool, {
    get(target, prop, receiver) {
      if (prop === "query") return (text: unknown, ...rest: unknown[]) => { queries.push(typeof text === "string" ? text : String((text as { text?: string }).text)); return (target.query as J)(text, ...rest); };
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as pg.Pool;
  const owner: OwnerDependencies = { db: spy, origin: ORIGIN, host: HOST, secureCookies: true, sessionTtlSeconds: 3600, log: (line) => logLines.push(line), now: () => clock };
  const app = buildApp(profile, { owner, log: (line: string) => logLines.push(line) });
  apps.push(app);
  return app;
}
type App = ReturnType<typeof appOnce>;
const onHost = (extra: Record<string, string> = {}) => ({ host: HOST, "x-kinerary-owner-vhost": "1", ...extra });
const json = { "content-type": "application/json" };

interface Session { ownerId: string; cookies: string; csrf: string }
async function freshOwner(app: App, username: string): Promise<Session> {
  const created = await createOwnerAccount(pool, username, PASSWORD);
  assert.equal(created.ok, true);
  const enrolmentToken = (created as { enrolmentToken: string }).enrolmentToken;
  const start = await app.inject({ method: "POST", url: "/v1/owner/auth/enrol/start", headers: onHost(json), payload: { username, password: PASSWORD, enrolmentToken } });
  assert.equal(start.statusCode, 200, start.body);
  const confirm = await app.inject({
    method: "POST", url: "/v1/owner/auth/enrol/confirm", headers: onHost(json),
    payload: { username, password: PASSWORD, enrolmentToken, code: totpCode((start.json() as { secret: string }).secret, clock) },
  });
  assert.equal(confirm.statusCode, 200, confirm.body);
  const raw = confirm.headers["set-cookie"];
  const set = Object.fromEntries((Array.isArray(raw) ? raw : [String(raw)]).map((line) => {
    const pair = line.split(";")[0]!; const at = pair.indexOf("=");
    return [pair.slice(0, at), decodeURIComponent(pair.slice(at + 1))];
  }));
  const row = await pool.query<{ id: string }>("SELECT id FROM control_plane.owner_accounts WHERE username = $1", [username]);
  return {
    ownerId: row.rows[0]!.id,
    cookies: `kit_owner_session=${encodeURIComponent(set.kit_owner_session!)}; kit_owner_csrf=${encodeURIComponent(set.kit_owner_csrf!)}`, csrf: set.kit_owner_csrf!,
  };
}
const asSession = (s: Session, extra: Record<string, string> = {}) => onHost({ cookie: s.cookies, "x-csrf-token": s.csrf, origin: ORIGIN, ...json, ...extra });
async function ownerKey(app: App, s: Session, scope: "read" | "act"): Promise<string> {
  const made = await app.inject({ method: "POST", url: "/v1/owner/keys", headers: asSession(s), payload: { name: `k-${scope}`, scope } });
  assert.equal(made.statusCode, 201, made.body);
  return (made.json() as { secret: string }).secret;
}
const transcript: string[] = [];
async function get(app: App, url: string, headers: Record<string, string>) {
  const response = await app.inject({ method: "GET", url, headers });
  if (process.env.HELPFULNESS_TRANSCRIPT === "1") {
    const shown = Object.entries(headers).filter(([name]) => ["host", "x-kinerary-owner-vhost"].includes(name)).map(([name, value]) => `${name}: ${value}`);
    const credential = headers.authorization ? "authorization: Bearer <redacted owner key>"
      : headers["x-api-key"] ? "x-api-key: <the agent key>"
      : headers.cookie?.includes("kit_owner_session=") ? "cookie: <owner session>"
      : headers.cookie ? "cookie: <an organizer session, not an owner's>" : "no credential";
    transcript.push(`> GET ${url} [${[...shown, credential].join("; ")}]\n< ${response.statusCode} ${response.body.slice(0, 1500)}`);
  }
  return response;
}

// ── Seeding ───────────────────────────────────────────────────────────────────────────────

const TURN = () => randomUUID();
function ev(tripId: string, type: AssistantEvent["event_type"], at: string, over: Partial<AssistantEvent> = {}): AssistantEvent {
  return {
    event_id: randomUUID(), trip_id: tripId, occurred_at: at, source_service: "relay", event_type: type, turn_id: null, channel_type: "group",
    trigger_type: "mention", requester_role: "participant", outcome: "dispatched", response_latency_ms: null, message_length_bucket: "1_40",
    media_kind: "none", metadata: {}, tool_name: null, platform: null, ...over,
  };
}
const forwarded = (trip: string, at: string, turn: string) => ev(trip, "request_forwarded", at, { turn_id: turn });
const replied = (trip: string, at: string, turn: string, ms: number) => ev(trip, "reply_sent", at, { turn_id: turn, outcome: "reply_delivered", response_latency_ms: ms, channel_type: null, trigger_type: null, requester_role: null, media_kind: null });
const tool = (trip: string, at: string, outcome: "grounded_answer" | "failed_tool" | "missing_data", name: NonNullable<AssistantEvent["tool_name"]>) =>
  ev(trip, "tool_call_completed", at, { source_service: "hermes", outcome, tool_name: name, channel_type: null, trigger_type: null, requester_role: null, message_length_bucket: null, media_kind: null });
async function seed(events: AssistantEvent[]): Promise<void> {
  const result = await writeAssistantEvents(pool, events);
  assert.deepEqual(result.rejected, [], "every seeded event passes the contract");
  assert.equal(result.inserted, events.length, "every seeded event was stored");
}
interface Use { at: string; trip: string | null; service?: string; fallback?: boolean; calls?: number; user?: string | null }
async function used(row: Use): Promise<void> {
  await pool.query(
    `INSERT INTO control_plane.model_usage_events (id, occurred_at, trip_id, user_id, service, provider, model, outcome, used_fallback, calls)
     VALUES ($1, $2, $3, $4, $5, 'nobody', 'unpriced-model', 'ok', $6, $7)`,
    [`usg_${randomBytes(12).toString("hex")}`, row.at, row.trip, row.user ?? null, row.service ?? "relay.interpret", row.fallback ?? false, row.calls ?? 1],
  );
}
const count = async (sql: string, params: unknown[]): Promise<number> => Number((await pool.query<{ n: string }>(sql, params)).rows[0]!.n);

describe("owner dashboard F5: the helpfulness scorecard over the owner API", { skip: skip ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  let tripA: string; let tripB: string; let tripR: string; let tripE: string;
  const fleetUrl = (q = "from=2027-01-10&until=2027-01-12") => `/v1/owner/helpfulness?${q}`;
  const tripUrl = (trip: string, q = "from=2027-01-10&until=2027-01-12") => `/v1/owner/helpfulness/trips/${trip}?${q}`;
  const dataQueries = () => queries.filter((q) => /assistant_events|model_usage_events|control_plane\.trips|AT TIME ZONE/.test(q));

  /** Trip A: three UTC days (the 10th, 11th and a ledger-only 12th). Trip B: one event on the 11th. Trip R (retired): one unanswered turn on the 10th. */
  async function seedMain(): Promise<void> {
    const [t1, t2, t3] = [TURN(), TURN(), TURN()];
    await seed([
      forwarded(tripA, "2027-01-10T10:00:00Z", t1), replied(tripA, "2027-01-10T10:00:02Z", t1, 2000),
      forwarded(tripA, "2027-01-10T11:00:00Z", t2),
      ev(tripA, "reply_sent", "2027-01-10T11:00:05Z", { turn_id: t2, outcome: "failed_delivery", channel_type: null, trigger_type: null, requester_role: null, media_kind: null }),
      ev(tripA, "ignored_not_addressed", "2027-01-10T12:00:00Z", { trigger_type: "not_addressed", outcome: "ignored_not_addressed" }),
      forwarded(tripA, "2027-01-11T09:00:00Z", t3), replied(tripA, "2027-01-11T09:00:04Z", t3, 4000),
      ev(tripA, "request_to_relay", "2027-01-11T09:30:00Z", { turn_id: TURN(), channel_type: "organizer_dm", trigger_type: "dm", requester_role: "organizer" }),
      ev(tripA, "turn_lost", "2027-01-11T10:00:00Z", { outcome: "lost_gateway_unavailable" }),
      tool(tripA, "2027-01-11T11:00:00Z", "grounded_answer", "get_budget"), tool(tripA, "2027-01-11T11:01:00Z", "grounded_answer", "get_bookings"),
      tool(tripA, "2027-01-11T11:02:00Z", "missing_data", "get_bookings"), tool(tripA, "2027-01-11T11:03:00Z", "failed_tool", "get_budget"),
    ]);
    const t4 = TURN();
    await seed([forwarded(tripB, "2027-01-11T08:00:00Z", t4), replied(tripB, "2027-01-11T08:00:01Z", t4, 1000)]);
    await seed([forwarded(tripR, "2027-01-10T08:00:00Z", TURN())]);
    // The ledger: A has rows on the 10th and 11th (with the events) and on the 12th (without any). B and R have none.
    await used({ at: "2027-01-10T10:00:00Z", trip: tripA, fallback: false, calls: 3 });
    await used({ at: "2027-01-10T10:05:00Z", trip: tripA, fallback: true, calls: 1 });
    await used({ at: "2027-01-10T10:06:00Z", trip: tripA, service: "relay.extract", fallback: false, calls: 2 });
    await used({ at: "2027-01-11T10:00:00Z", trip: tripA, fallback: false, calls: 2 });
    await used({ at: "2027-01-11T10:30:00Z", trip: tripA, service: "relay.extract", fallback: true, calls: 1 });
    await used({ at: "2027-01-12T10:00:00Z", trip: tripA, fallback: true, calls: 1 });
    await used({ at: "2027-01-10T10:00:00Z", trip: null, fallback: true, calls: 9 });
  }

  before(async () => {
    pool = testPool();
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
      await applyMigrations(client, migrationsDir);
    } finally { client.release(); }
  });
  after(async () => {
    for (const app of apps) await app.close().catch(() => {});
    await pool.end();
    if (process.env.HELPFULNESS_TRANSCRIPT === "1") process.stderr.write(`\n===== TRANSCRIPT =====\n${transcript.join("\n\n")}\n===== END =====\n`);
  });
  beforeEach(async () => {
    await pool.query("DELETE FROM control_plane.owner_accounts");
    await pool.query("DELETE FROM control_plane.assistant_events");
    await pool.query("DELETE FROM control_plane.model_usage_events");
    await pool.query("DELETE FROM control_plane.telegram_chat_bindings");
    await pool.query("DELETE FROM control_plane.trip_memberships");
    await pool.query("DELETE FROM control_plane.user_identities");
    await pool.query("DELETE FROM control_plane.users WHERE id LIKE $1", [`user_${suffix}%`]);
    await pool.query("DELETE FROM control_plane.trips WHERE slug LIKE '%f5h-%'");
    tripA = id("trip"); tripB = id("trip"); tripR = id("trip"); tripE = id("trip");
    await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state, title) VALUES ($1, $2, 'active', 't')", [tripA, `f5h-a-${suffix}`]);
    await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state, title) VALUES ($1, $2, 'ready_private', 't')", [tripB, `f5h-b-${suffix}`]);
    await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state, title) VALUES ($1, $2, 'sealed', 't')", [tripR, `retired-f5h-${suffix}`]);
    await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state, title) VALUES ($1, $2, 'active', 't')", [tripE, `f5h-e-${suffix}`]);
    queries.length = 0;
  });

  // ── Who may read ──────────────────────────────────────────────────────────────────────────

  test("AC-F5-1: another host, no credential, a wrong key, an organizer's session or token and the agent key get nothing from either route; a read key, an act key and an owner session read", async () => {
    await seedMain();
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const readKey = await ownerKey(app, s, "read");
    const actKey = await ownerKey(app, s, "act");
    const wrongKey = `kok_${randomBytes(24).toString("hex")}`;
    for (const url of [fleetUrl(), tripUrl(tripA)]) {
      // An unknown path answers 404 and says which path it was, so "the same answer" is the same answer once that path is put back.
      const unknown = (await get(app, "/v1/owner/no-such-route", { host: "organizer.example.test" })).body.replace("/v1/owner/no-such-route", url);
      const elsewhere = await get(app, url, { host: "organizer.example.test" });
      assert.equal(elsewhere.statusCode, 404, url);
      assert.equal(elsewhere.body, unknown, `${url}: another host is told what an unknown path is told`);
      const noVhost = await get(app, url, { host: HOST, cookie: s.cookies });
      assert.equal(noVhost.statusCode, 404, `${url}: the owner host that did not come through the owner server block, with a valid session`);
      assert.equal(noVhost.body, unknown);
      const refused: Array<[string, Record<string, string>]> = [
        ["no credential", onHost()],
        ["a wrong owner key", onHost({ authorization: `Bearer ${wrongKey}` })],
        ["an organizer's session cookie", onHost({ cookie: "kit_session=an-organizer-session" })],
        ["an organizer's bearer token", onHost({ authorization: "Bearer an.organizer.jwt-token" })],
        ["the agent key", onHost({ "x-api-key": "the-agent-key" })],
        ["the agent key as a bearer", onHost({ authorization: "Bearer the-agent-key" })],
        ["a session cookie that is not one", onHost({ cookie: "kit_owner_session=not-a-session" })],
      ];
      for (const [who, headers] of refused) {
        const response = await get(app, url, headers);
        assert.equal(response.statusCode, 401, `${url}: ${who}`);
        assert.deepEqual(response.json(), { error: "AUTHENTICATION_REQUIRED" }, `${url}: ${who}`);
        assert.doesNotMatch(response.body, new RegExp(`f5h-|${tripA}`), `${url}: ${who} learns nothing about the data`);
      }
      for (const [who, headers] of [["a read key", onHost({ authorization: `Bearer ${readKey}` })], ["an act key", onHost({ authorization: `Bearer ${actKey}` })], ["an owner session", onHost({ cookie: s.cookies })]] as const) {
        const response = await get(app, url, headers);
        assert.equal(response.statusCode, 200, `${url}: ${who}: ${response.body}`);
        assert.equal(response.headers["cache-control"], "no-store");
      }
    }
    // The reads are audited, with the way in and nothing of the question.
    const audits = await pool.query<{ target_ref: string; evidence: J }>("SELECT target_ref, evidence FROM control_plane.audit_events WHERE action = 'owner.read.usage' ORDER BY occurred_at, id");
    assert.ok(audits.rows.length >= 6);
    for (const row of audits.rows) {
      assert.match(row.target_ref, /^helpfulness(:trip:trip_[A-Za-z0-9]+)?$/);
      assert.ok(["session", "key"].includes(row.evidence.via));
    }
  });

  // ── What is in the answer ─────────────────────────────────────────────────────────────────

  test("AC-10: with a person's name, phone, chat ids, platform user id and user id seeded on the trip, neither route's body holds any of them", async () => {
    const userId = id("user");
    const NAME = `PERSONMARK-Dana-${suffix}`; const GIVEN = `Marker${suffix}Given`; const PHONE = `+97255${Math.floor(Math.random() * 9e6) + 1e6}`; const LAST4 = "4417";
    const TG_CHAT = `-100${Math.floor(Math.random() * 1e9) + 1e9}`; const WA_CHAT = `wa_${randomBytes(16).toString("hex")}@p`; const PLATFORM_USER = `tg-user-${randomBytes(6).toString("hex")}`;
    await pool.query("INSERT INTO control_plane.users(id, status, display_name, given_name) VALUES ($1, 'active', $2, $3)", [userId, NAME, GIVEN]);
    await pool.query("INSERT INTO control_plane.user_identities(id, user_id, provider, provider_subject_digest, verified_at) VALUES ($1, $2, 'telegram', $3, now())", [id("uid"), userId, PLATFORM_USER]);
    await pool.query("INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1, $2, $3, 'owner', 'active')", [id("memb"), tripA, userId]);
    await pool.query("INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, hermes_profile) VALUES ($1, $2, $3, 'prof')", [id("tcb"), TG_CHAT, tripA]);
    await pool.query(
      "INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, hermes_profile, platform, transport_address, phone_last4, chat_title) VALUES ($1, $2, $3, 'prof', 'whatsapp', $4, $5, $6)",
      [id("tcb"), WA_CHAT, tripA, PHONE, LAST4, NAME],
    );
    await seedMain();
    await used({ at: "2027-01-10T13:00:00Z", trip: tripA, user: userId, fallback: true });
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const bodies = [(await get(app, fleetUrl(), asSession(s))).body, (await get(app, tripUrl(tripA), asSession(s))).body];
    for (const body of bodies) {
      assert.match(body, /"asked"/, "a real answer, not an empty one");
      for (const secret of [userId, NAME, GIVEN, PHONE, TG_CHAT, WA_CHAT, PLATFORM_USER, `user_${suffix}`, "PERSONMARK"]) {
        assert.ok(!body.includes(secret), `the body holds ${secret.replace(/./g, (c, i) => (i < 4 ? c : "*"))}`);
      }
      assert.doesNotMatch(body, /chat_id|transport_address|phone|display_name|given_name|"user_?id"|"text"|"message"/i);
    }
    // The shape is the spec's: the same closed key set on every card.
    const tripAnswer = JSON.parse(bodies[1]!) as J;
    assert.deepEqual(Object.keys(tripAnswer).sort(), ["caveats", "days", "from", "notMeasurable", "recorded", "timeZone", "total", "trip", "until"]);
    assert.deepEqual(Object.keys(tripAnswer.trip).sort(), ["retired", "slug", "state", "tripId"]);
  });

  test("AC-24: two reads are byte-identical, and every rate's two counts equal a direct count over the seeded rows", async () => {
    await seedMain();
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    for (const url of [fleetUrl(), tripUrl(tripA)]) {
      const first = await get(app, url, asSession(s));
      const second = await get(app, url, asSession(s));
      assert.equal(first.statusCode, 200);
      assert.equal(first.body, second.body, url);
    }
    const total = (await get(app, tripUrl(tripA), asSession(s))).json().total as J;
    const from = "2027-01-10T00:00:00Z"; const to = "2027-01-13T00:00:00Z";
    const events = (type: string, extra = "") => count(`SELECT count(*) AS n FROM control_plane.assistant_events WHERE trip_id = $1 AND event_type = $2 AND occurred_at >= $3 AND occurred_at < $4 ${extra}`, [tripA, type, from, to]);
    const forwarded = await events("request_forwarded");
    const replied = await count(
      `SELECT count(DISTINCT f.turn_id) AS n FROM control_plane.assistant_events f
        JOIN control_plane.assistant_events r ON r.turn_id = f.turn_id AND r.event_type = 'reply_sent' AND r.outcome = 'reply_delivered'
       WHERE f.trip_id = $1 AND f.event_type = 'request_forwarded' AND f.occurred_at >= $2 AND f.occurred_at < $3`, [tripA, from, to]);
    const toRelay = await events("request_to_relay"); const lost = await events("turn_lost", "AND trigger_type <> 'not_addressed'");
    const grounded = await events("tool_call_completed", "AND outcome = 'grounded_answer'"); const missing = await events("tool_call_completed", "AND outcome = 'missing_data'");
    const failed = await events("tool_call_completed", "AND outcome = 'failed_tool'");
    const groupWhere = (extra: string) => count(`SELECT count(*) AS n FROM control_plane.assistant_events WHERE trip_id = $1 AND channel_type = 'group' AND occurred_at >= $2 AND occurred_at < $3 AND (${extra})`, [tripA, from, to]);
    const groupAddressed = await groupWhere("event_type IN ('request_forwarded', 'request_to_relay') OR (event_type = 'turn_lost' AND trigger_type <> 'not_addressed')");
    const groupAll = groupAddressed + await groupWhere("event_type = 'ignored_not_addressed' OR (event_type = 'turn_lost' AND trigger_type = 'not_addressed')");
    const deliveredReplies = await events("reply_sent", "AND outcome = 'reply_delivered'"); const failedReplies = await events("reply_sent", "AND outcome = 'failed_delivery'");
    const ledgerCalls = await count("SELECT sum(calls) AS n FROM control_plane.model_usage_events WHERE trip_id = $1 AND occurred_at >= $2 AND occurred_at < $3", [tripA, from, to]);
    const ledgerFallback = await count("SELECT sum(calls) AS n FROM control_plane.model_usage_events WHERE trip_id = $1 AND used_fallback AND occurred_at >= $2 AND occurred_at < $3", [tripA, from, to]);

    assert.deepEqual([forwarded, replied, toRelay, lost], [3, 2, 1, 1], "the seed is what the test thinks it is");
    assert.equal(total.asked, forwarded + toRelay + lost);
    assert.deepEqual(total.replyDelivered, { value: replied / forwarded, numerator: replied, denominator: forwarded });
    assert.deepEqual(total.noReply, { value: (forwarded - replied) / forwarded, numerator: forwarded - replied, denominator: forwarded });
    assert.deepEqual(total.lostRate, { value: lost / (forwarded + toRelay + lost), numerator: lost, denominator: forwarded + toRelay + lost });
    assert.deepEqual(total.groupAddressed, { value: groupAddressed / groupAll, numerator: groupAddressed, denominator: groupAll });
    assert.deepEqual(total.toolGrounded, { value: grounded / (grounded + missing + failed), numerator: grounded, denominator: grounded + missing + failed });
    assert.deepEqual(total.toolMissing, { value: missing / (grounded + missing + failed), numerator: missing, denominator: grounded + missing + failed });
    assert.equal(total.toolFailed, failed);
    assert.equal(total.toolOutcomes, grounded + missing + failed);
    assert.equal(total.repliesDelivered, deliveredReplies);
    assert.equal(total.repliesRefused, failedReplies);
    assert.deepEqual(total.missingByTool, [{ tool: "get_bookings", count: 1 }]);
    assert.deepEqual(total.backupModel.overall, { value: ledgerFallback / ledgerCalls, numerator: ledgerFallback, denominator: ledgerCalls });
    // The two reply times are milliseconds over the number of replied turns: 2000 and 4000 pooled, nearest rank.
    assert.deepEqual(total.replyP50Ms, { value: 2000, numerator: 2000, denominator: replied });
    assert.deepEqual(total.replyP95Ms, { value: 4000, numerator: 4000, denominator: replied });
  });

  test("AC-24: a multi-day total is the sum of its days' counts (and not the mean of their rates)", async () => {
    await seedMain();
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const answer = (await get(app, tripUrl(tripA), asSession(s))).json() as J;
    assert.deepEqual(answer.days.map((d: J) => d.day), ["2027-01-11", "2027-01-10"], "newest first, recorded days only");
    const sum = (pick: (card: J) => number) => answer.days.reduce((n: number, d: J) => n + pick(d.card), 0);
    for (const key of ["asked", "forwarded", "toRelay", "lost", "silentWhenNamed", "repliesRefused", "repliesDelivered", "toolFailed", "toolOutcomes", "correctionsProposed", "documentReads", "proactiveLowered", "proactiveRaised"]) {
      assert.equal(answer.total[key], sum((c) => c[key]), key);
    }
    for (const key of ["replyDelivered", "noReply", "lostRate", "groupAddressed", "toolGrounded", "toolMissing", "judgeNoAnswer", "askedAgain"]) {
      assert.equal(answer.total[key].numerator, sum((c) => c[key].numerator), `${key} numerator`);
      assert.equal(answer.total[key].denominator, sum((c) => c[key].denominator), `${key} denominator`);
    }
    // Day one: 2 turns forwarded, 1 replied (0.5). Day two: 1 of 1 (1). Their mean is 0.75; the total is 2 of 3.
    assert.deepEqual(answer.days.map((d: J) => d.card.replyDelivered.value), [1, 0.5]);
    assert.deepEqual(answer.total.replyDelivered, { value: 2 / 3, numerator: 2, denominator: 3 });
    assert.deepEqual(answer.days[1].card.backupModel.overall, { value: 1 / 6, numerator: 1, denominator: 6 });
    assert.deepEqual(answer.days[0].card.backupModel.overall, { value: 1 / 3, numerator: 1, denominator: 3 });
    // The fleet row for the trip is the same total.
    const fleet = (await get(app, fleetUrl(), asSession(s))).json() as J;
    const row = fleet.trips.find((t: J) => t.tripId === tripA);
    assert.deepEqual(row.total, answer.total);
    assert.equal(row.days, 2);
  });

  test("AC-F5-2: a day with no event is absent, a trip with none is not listed, and a range with none says recorded:false", async () => {
    await seedMain();
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const fleet = (await get(app, fleetUrl(), asSession(s))).json() as J;
    assert.equal(fleet.recorded, true);
    assert.deepEqual(fleet.trips.map((t: J) => t.slug).sort(), [`f5h-a-${suffix}`, `f5h-b-${suffix}`, `retired-f5h-${suffix}`]);
    const noEvents = (await get(app, fleetUrl("from=2027-01-01&until=2027-01-05"), asSession(s))).json() as J;
    assert.equal(noEvents.recorded, false);
    assert.deepEqual(noEvents.trips, []);
    assert.deepEqual([noEvents.timeZone, noEvents.from, noEvents.until], ["UTC", "2027-01-01", "2027-01-05"]);
    assert.ok(noEvents.notMeasurable.length > 0 && noEvents.caveats.length > 0, "the plain words are there even when nothing is");
    // The 12th has ledger rows and no event: not a day card. The trip with no event at all has `recorded:false`, no days, and its ledger line still reads.
    const trip = (await get(app, tripUrl(tripA, "from=2027-01-12&until=2027-01-12"), asSession(s))).json() as J;
    assert.equal(trip.recorded, false);
    assert.deepEqual(trip.days, []);
    assert.equal(trip.total.asked, 0);
    assert.deepEqual(trip.total.replyDelivered, { value: null, numerator: 0, denominator: 0 });
    assert.deepEqual(trip.total.backupModel.overall, { value: 1, numerator: 1, denominator: 1 });
    const bare = (await get(app, tripUrl(tripE), asSession(s))).json() as J;
    assert.equal(bare.recorded, false);
    assert.deepEqual(bare.days, []);
    assert.equal(bare.total.backupModel.recorded, false);
  });

  test("the fleet list: most asked first, a retired trip marked, a ready_private trip's state shown, a trip without events left out", async () => {
    await seedMain();
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const fleet = (await get(app, fleetUrl(), asSession(s))).json() as J;
    const tied = [[tripB, "ready_private", false, 1, 1], [tripR, "sealed", true, 1, 1]].sort((x, y) => String(x[0]) < String(y[0]) ? -1 : 1);
    assert.deepEqual(fleet.trips.map((t: J) => [t.tripId, t.state, t.retired, t.total.asked, t.days]), [[tripA, "active", false, 5, 2], ...tied], "most asked first; a tie by trip id");
    assert.ok(!fleet.trips.some((t: J) => t.tripId === tripE));
    assert.deepEqual(fleet.trips.find((t: J) => t.tripId === tripR).total.backupModel, { recorded: false, overall: { value: null, numerator: 0, denominator: 0 }, byService: [] });
  });

  // ── The ledger line ───────────────────────────────────────────────────────────────────────

  test("the backup-model line: calls with used_fallback over calls, per service, summed over `calls`; a day with no ledger row is 'not recorded', not 0", async () => {
    await seedMain();
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const answer = (await get(app, tripUrl(tripA, "from=2027-01-10&until=2027-01-11"), asSession(s))).json() as J;
    const [eleventh, tenth] = answer.days;
    assert.deepEqual(tenth.card.backupModel, {
      recorded: true, overall: { value: 1 / 6, numerator: 1, denominator: 6 },
      byService: [{ service: "relay.extract", rate: { value: 0, numerator: 0, denominator: 2 } }, { service: "relay.interpret", rate: { value: 0.25, numerator: 1, denominator: 4 } }],
    });
    assert.deepEqual(eleventh.card.backupModel.byService, [
      { service: "relay.extract", rate: { value: 1, numerator: 1, denominator: 1 } }, { service: "relay.interpret", rate: { value: 0, numerator: 0, denominator: 2 } },
    ]);
    assert.equal(answer.total.backupModel.overall.denominator, 9, "the 12th is outside this range");
    // Trip B has events and no ledger row at all.
    const b = (await get(app, tripUrl(tripB), asSession(s))).json() as J;
    assert.deepEqual(b.days[0].card.backupModel, { recorded: false, overall: { value: null, numerator: 0, denominator: 0 }, byService: [] });
    assert.equal(b.days[0].card.asked, 1, "the events are read without the ledger");
    // A ledger row for a day with no event is in the trip's total, and is not a day card.
    const wide = (await get(app, tripUrl(tripA, "from=2027-01-10&until=2027-01-12"), asSession(s))).json() as J;
    assert.equal(wide.days.length, 2);
    assert.equal(wide.total.backupModel.overall.denominator, 10);
    assert.equal(wide.days.reduce((n: number, d: J) => n + d.card.backupModel.overall.denominator, 0), 9);
  });

  // ── Range and zone ────────────────────────────────────────────────────────────────────────

  test("AC-F5-3: a range over 31 days, a malformed date, a reversed range and an unknown zone are 400 with a reason word, and no data query runs", async () => {
    await seedMain();
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const cases: Array<[string, string, string]> = [
      ["from=2027-01-01&until=2027-02-01", "range_too_long", "32 days"],
      ["from=2020-01-01", "range_too_long", "years"],
      ["from=2027-1-1&until=2027-01-05", "bad_range", "malformed from"],
      ["until=2027-02-30", "bad_range", "an unreal day"],
      ["from=0000-01-01&until=0000-01-02", "bad_range", "a year Postgres has no date for"],
      ["from=2027-01-10&until=2027-01-09", "bad_range", "reversed"],
      ["from=2027-01-01&from=2027-01-02", "bad_range", "repeated"],
      ["from=2027-01-10T00:00:00Z&until=2027-01-12", "bad_range", "a timestamp"],
      ["tz=Nowhere%2FLand", "bad_time_zone", "unknown zone"],
      ["tz=Asia%2FJerusalem%27%3B%20DROP%20TABLE%20x%3B%20--", "bad_time_zone", "an injection"],
      ["tz=%2B02%3A00", "bad_time_zone", "an offset"],
      ["tz=UTC&tz=UTC", "bad_time_zone", "repeated zone"],
      ["tz=", "bad_time_zone", "empty zone"],
      ["tz=Nowhere%2FLand&from=nope", "bad_time_zone", "zone first"],
    ];
    for (const url of [(q: string) => `/v1/owner/helpfulness?${q}`, (q: string) => `/v1/owner/helpfulness/trips/${tripA}?${q}`, (q: string) => `/v1/owner/helpfulness/trips/${id("trip")}?${q}`]) {
      for (const [query, error, why] of cases) {
        const before = queries.length;
        const response = await get(app, url(query), asSession(s));
        assert.equal(response.statusCode, 400, `${why}: ${query}: ${response.body}`);
        assert.deepEqual(response.json(), { error }, why);
        const ran = queries.slice(before).filter((q) => /assistant_events|model_usage_events|control_plane\.trips|AT TIME ZONE/.test(q));
        assert.deepEqual(ran, [], `${why}: no query touched the data`);
      }
    }
    assert.equal((await get(app, fleetUrl("from=2027-01-01&until=2027-01-31"), asSession(s))).statusCode, 200, "exactly 31 days is allowed");
  });

  test("a zone the shape and Intl accept but Postgres does not is 400 bad_time_zone, never a 500 or the driver's words", async () => {
    const candidates = ["Asia/Calcutta", "Europe/Kiev", "US/Pacific", "America/Buenos_Aires", "Asia/Katmandu", "Africa/Asmera", "W-SU"];
    let divergent: string | null = null;
    for (const name of candidates) {
      try { await pool.query("SELECT now() AT TIME ZONE $1::text", [name]); } catch { divergent = name; break; }
    }
    if (!divergent) return; // this Postgres knows every legacy name: nothing to prove here
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    for (const url of [fleetUrl(`tz=${encodeURIComponent(divergent)}`), tripUrl(tripA, `tz=${encodeURIComponent(divergent)}`)]) {
      const response = await get(app, url, asSession(s));
      assert.equal(response.statusCode, 400, response.body);
      assert.deepEqual(response.json(), { error: "bad_time_zone" });
    }
  });

  test("AC-F5-4: an event at 23:30 UTC is the next day for Asia/Jerusalem and the same day for UTC", async () => {
    await seed([forwarded(tripE, "2027-01-10T23:30:00Z", TURN())]);
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const day = async (q: string) => ((await get(app, tripUrl(tripE, q), asSession(s))).json() as J).days.map((d: J) => d.day);
    assert.deepEqual(await day("from=2027-01-09&until=2027-01-12&tz=UTC"), ["2027-01-10"]);
    assert.deepEqual(await day("from=2027-01-09&until=2027-01-12&tz=Asia%2FJerusalem"), ["2027-01-11"]);
    assert.deepEqual(await day("from=2027-01-10&until=2027-01-10&tz=UTC"), ["2027-01-10"]);
    assert.deepEqual(await day("from=2027-01-10&until=2027-01-10&tz=Asia%2FJerusalem"), [], "the 10th in Jerusalem ended at 22:00 UTC");
    assert.deepEqual(await day("from=2027-01-11&until=2027-01-11&tz=Asia%2FJerusalem"), ["2027-01-11"]);
    assert.deepEqual(await day("from=2027-01-11&until=2027-01-11&tz=UTC"), []);
    const fleet = (await get(app, fleetUrl("from=2027-01-11&until=2027-01-11&tz=Asia%2FJerusalem"), asSession(s))).json() as J;
    assert.deepEqual([fleet.timeZone, fleet.trips.map((t: J) => t.tripId)], ["Asia/Jerusalem", [tripE]]);
    // The ledger is cut by the same zone: a call at the same instant is on the same local day.
    await used({ at: "2027-01-10T23:30:00Z", trip: tripE, fallback: true });
    const withLedger = (await get(app, tripUrl(tripE, "from=2027-01-09&until=2027-01-12&tz=Asia%2FJerusalem"), asSession(s))).json() as J;
    assert.deepEqual(withLedger.days[0].card.backupModel.overall, { value: 1, numerator: 1, denominator: 1 });
  });

  test("a day with a clock change is one day: 23 hours when the clocks go forward, 25 when they go back", async () => {
    // Berlin 2027: forward on 28 March (the day is 2027-03-27T23:00Z to 2027-03-28T22:00Z), back on 31 October (2027-10-30T22:00Z to 2027-10-31T23:00Z).
    await seed([
      forwarded(tripE, "2027-03-27T22:59:00Z", TURN()), forwarded(tripE, "2027-03-27T23:00:00Z", TURN()), forwarded(tripE, "2027-03-28T21:59:00Z", TURN()), forwarded(tripE, "2027-03-28T22:00:00Z", TURN()),
      forwarded(tripE, "2027-10-30T21:59:00Z", TURN()), forwarded(tripE, "2027-10-30T22:00:00Z", TURN()), forwarded(tripE, "2027-10-31T22:59:00Z", TURN()), forwarded(tripE, "2027-10-31T23:00:00Z", TURN()),
    ]);
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const asked = async (d: string) => ((await get(app, tripUrl(tripE, `from=${d}&until=${d}&tz=Europe%2FBerlin`), asSession(s))).json() as J).total.asked;
    assert.equal(await asked("2027-03-28"), 2, "23 hours: 23:00Z and 21:59Z the next day; not 22:59Z the day before nor 22:00Z");
    assert.equal(await asked("2027-03-27"), 1);
    assert.equal(await asked("2027-03-29"), 1);
    assert.equal(await asked("2027-10-31"), 2, "25 hours: 22:00Z to 22:59Z");
    assert.equal(await asked("2027-10-30"), 1);
    assert.equal(await asked("2027-11-01"), 1);
  });

  // ── Unknown trips and unexpected failures ─────────────────────────────────────────────────

  test("an unknown trip, a trip id that is not shaped like one and a path trick are 404 not_found, whatever the range", async () => {
    await seedMain();
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    for (const id of [`trip_${"z".repeat(12)}`, "trip_short", "nope", "trip_%27%3B--", `${tripA}x%00`]) {
      const before = queries.length;
      const response = await get(app, `/v1/owner/helpfulness/trips/${id}?from=2027-01-10&until=2027-01-12`, asSession(s));
      assert.equal(response.statusCode, 404, `${id}: ${response.body}`);
      assert.deepEqual(response.json(), { error: "not_found" }, id);
      assert.deepEqual(queries.slice(before).filter((q) => /assistant_events|model_usage_events/.test(q)), [], `${id}: no event or ledger read for a trip that is not there`);
    }
  });

  test("a database failure is a fixed 500 and none of the driver's words reach the body", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    await pool.query("ALTER TABLE control_plane.model_usage_events RENAME TO model_usage_events_away");
    try {
      for (const url of [fleetUrl(), tripUrl(tripA)]) {
        const response = await get(app, url, asSession(s));
        assert.equal(response.statusCode, 500);
        assert.deepEqual(response.json(), { error: "unavailable" });
        assert.doesNotMatch(response.body, /relation|model_usage_events|does not exist|42P01/i);
      }
      assert.ok(logLines.some((line) => line.includes("owner.helpfulness_failed") && line.includes("42P01")), "logged with the code, not the statement");
      assert.ok(!logLines.some((line) => line.includes("model_usage_events")), "no query text in the log");
    } finally {
      await pool.query("ALTER TABLE control_plane.model_usage_events_away RENAME TO model_usage_events");
    }
  });

  test("a failure while the credential is looked up is a fixed 503, for a caller nobody has authenticated", async () => {
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    const keyShaped = `kok_${"A".repeat(43)}`;
    for (const table of ["owner_api_keys", "owner_sessions"]) {
      await pool.query(`ALTER TABLE control_plane.${table} RENAME TO ${table}_away`);
      try {
        const headers = table === "owner_api_keys" ? onHost({ authorization: `Bearer ${keyShaped}` }) : asSession(s);
        for (const url of [fleetUrl(), tripUrl(tripA)]) {
          const response = await get(app, url, headers);
          assert.equal(response.statusCode, 503, `${table}: ${response.body}`);
          assert.deepEqual(response.json(), { error: "UNAVAILABLE" });
          assert.doesNotMatch(response.body, /relation|does not exist|42P01|owner_/i);
        }
      } finally {
        await pool.query(`ALTER TABLE control_plane.${table}_away RENAME TO ${table}`);
      }
    }
    assert.ok(logLines.some((line) => line.includes("owner.guard_failed") && line.includes("42P01")), "logged with the code only");
  });

  test("a window with more events than one read rolls up is refused, per trip and for the fleet", async () => {
    await seedMain();
    const window = { from: new Date("2027-01-01T00:00:00Z"), to: new Date("2027-02-01T00:00:00Z") };
    const all = Number((await pool.query("SELECT count(*)::int AS n FROM control_plane.assistant_events WHERE trip_id IS NOT NULL AND occurred_at >= $1 AND occurred_at < $2", [window.from, window.to])).rows[0].n);
    const ofA = Number((await pool.query("SELECT count(*)::int AS n FROM control_plane.assistant_events WHERE trip_id = $3 AND occurred_at >= $1 AND occurred_at < $2", [window.from, window.to, tripA])).rows[0].n);
    assert.ok(ofA > 1 && all >= ofA);
    assert.equal(await tooManyEvents(pool, window, null, all), false, "exactly the limit is served");
    assert.equal(await tooManyEvents(pool, window, null, all - 1), true);
    assert.equal(await tooManyEvents(pool, window, tripA, ofA), false);
    assert.equal(await tooManyEvents(pool, window, tripA, ofA - 1), true);
    assert.equal(await tooManyEvents(pool, window, null), false, "the real limit is far above a seeded trip");
  });

  test("what the page must say it cannot measure and the caveats come with every answer", async () => {
    await seedMain();
    const app = appOnce();
    const s = await freshOwner(app, "dror");
    for (const url of [fleetUrl(), tripUrl(tripA)]) {
      const answer = (await get(app, url, asSession(s))).json() as J;
      assert.deepEqual(answer.notMeasurable.map((n: J) => n.key), ["traveller_self_service_rate", "post_write_trust_rate", "person_corrected_assistant", "repeat_question", "reply_solved_it"]);
      assert.ok(answer.notMeasurable.every((n: J) => typeof n.reason === "string" && n.reason.length > 20));
      assert.equal(answer.caveats.length, 2);
      assert.match(answer.caveats[0], /relay was restarted/);
    }
  });
});
