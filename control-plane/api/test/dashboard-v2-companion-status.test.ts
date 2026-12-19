/**
 * Is the companion working? (docs/specs/sprint-9/x-dashboard-people-and-status.md, P1: AC-P1, AC-P2, AC-P3)
 *
 *   GET /v1/trips/:id/companion  -> { ...settings, status: { state, line, asOf, rows } }
 *
 * Two layers. The rule is a pure function (`computeCompanionStatus`), pinned here by a table: one fixture per cell of the spec's state
 * table, and the cells where two conditions overlap (a dormant gateway with a lost turn, a stopped gateway nobody confirmed). The route
 * is then driven against a real database with the rows the worker and the relay write, so the SQL reads what they actually write.
 * Every response that matters to the boundary review is an `EVIDENCE` line.
 *
 * AC-P2 is a grep: the database is seeded with a profile name, a reason code, a failure count and a chat id, and none may appear in the
 * body. The count is planted as 41 and the body is searched WITHOUT its `asOf` value, whose milliseconds could spell any number.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { agoPhrase, computeCompanionStatus, FRESH_MS, type StatusFacts } from "../src/companion-status.js";
import { validateArchitectureProfile } from "../src/config.js";
import { setFeatureSwitch } from "../src/feature-switches.js";
import { sha256, type PortalDependencies } from "../src/portal.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { freshDatabase, mkMember, mkTrip, mkUser, openBinding, uid, waGroupId } from "./support/whatsapp-fixture.js";

const MIN = 60_000;
const NOW = new Date("2026-12-04T12:00:00.000Z");
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * MIN);

/** A healthy, recently swept, answered-12-minutes-ago companion: each test overrides the one thing it is about. */
const healthy = (over: Partial<StatusFacts> = {}): StatusFacts => ({
  gateway: { desired: "running", observed: "running", lastAction: null, lastResult: null, lastActionAt: null },
  lastOkSweepAt: ago(3), reachability: "reachable", unreachableReason: null, routeState: "ready",
  openTelegramBindings: 1, openWhatsAppBindings: 0, eventsRecorded: true, lastReplyAt: ago(12), lastLostTurnAt: null,
  ...over,
});
const gw = (over: Partial<NonNullable<StatusFacts["gateway"]>>): NonNullable<StatusFacts["gateway"]> => ({ ...healthy().gateway!, ...over });
const status = (facts: StatusFacts) => computeCompanionStatus(facts, NOW);

describe("computeCompanionStatus: the spec's table, one fixture per state (AC-P1, AC-P3)", () => {
  test("online: running, swept 3 min ago, connector reachable, a reply 12 minutes ago", () => {
    const s = status(healthy());
    assert.equal(s.state, "online");
    assert.equal(s.line, "Online · answered 12 min ago");
    assert.equal(s.asOf, ago(3).toISOString());
    assert.deepEqual(s.rows.map((r) => [r.key, r.mark]), [["awake", "ok"], ["chats", "ok"], ["trip", "ok"]]);
  });
  test("online with no reply yet reads 'hasn't been asked yet'", () => {
    const s = status(healthy({ lastReplyAt: null }));
    assert.equal(s.state, "online");
    assert.equal(s.line, "Online · hasn't been asked yet");
  });
  test("resting: stopped on purpose and confirmed by the host; never offline, with or without a lost turn (the turn that wakes it)", () => {
    const dormant = gw({ desired: "stopped", observed: "stopped", lastAction: "stop", lastResult: "ok", lastActionAt: ago(60) });
    for (const lastLostTurnAt of [null, ago(5)]) {
      const s = status(healthy({ gateway: dormant, lastLostTurnAt, lastReplyAt: null }));
      assert.equal(s.state, "resting");
      assert.equal(s.line, "Resting · wakes when someone writes");
      assert.equal(s.rows[0]!.mark, "ok");
      assert.equal(s.rows[0]!.todo, null);
    }
    assert.equal(status(healthy({ gateway: { ...dormant, observed: "absent" } })).state, "resting");
  });
  test("starting: a start the host accepted in the last 15 minutes, running or not yet seen up", () => {
    const started = { lastAction: "start" as const, lastResult: "ok" as const, lastActionAt: ago(4) };
    assert.equal(status(healthy({ gateway: gw(started) })).state, "starting");
    assert.equal(status(healthy({ gateway: gw({ ...started, observed: "stopped" }) })).state, "starting");
    assert.equal(status(healthy({ gateway: gw(started) })).line, "Starting up");
    // ... and 20 minutes later it is simply online (running) or broken (still stopped).
    const late = { ...started, lastActionAt: ago(20) };
    assert.equal(status(healthy({ gateway: gw(late) })).state, "online");
    assert.equal(status(healthy({ gateway: gw({ ...late, observed: "stopped" }) })).state, "offline");
  });
  test("chat: no open binding, or the connector says the organizer's chat is not set up", () => {
    const none = status(healthy({ openTelegramBindings: 0 }));
    assert.equal(none.state, "chat");
    assert.equal(none.line, "Waiting for the chat app");
    assert.equal(none.rows[1]!.mark, "warn");
    assert.match(none.rows[1]!.todo ?? "", /Telegram/);
    for (const reason of ["ORGANIZER_UNRESOLVED", "ASSISTANT_UNCONFIGURED", "NO_ORGANIZER_CHAT", "BINDING_REFUSED", "BINDING_FAILED"]) {
      assert.equal(status(healthy({ reachability: "unreachable", unreachableReason: reason })).state, "chat", reason);
    }
  });
  test("trip: the connector says the site cannot be read, or the route is not ready", () => {
    const bridge = status(healthy({ reachability: "unreachable", unreachableReason: "TRIP_MCP_BRIDGE_FAILED" }));
    assert.equal(bridge.state, "trip");
    assert.equal(bridge.line, "Can't read the trip site");
    assert.equal(bridge.rows[2]!.mark, "warn");
    assert.ok(bridge.rows[2]!.todo);
    assert.equal(status(healthy({ routeState: "pending" })).state, "trip");
    assert.equal(status(healthy({ routeState: "suspended" })).state, "trip");
  });
  test("offline: a duplicated or missing-but-wanted gateway, or a turn lost after the last reply with no start since", () => {
    assert.equal(status(healthy({ gateway: gw({ observed: "duplicate" }) })).state, "offline");
    assert.equal(status(healthy({ gateway: gw({ observed: "absent" }) })).state, "offline");
    const lost = status(healthy({ lastLostTurnAt: ago(2) }));
    assert.equal(lost.state, "offline");
    assert.equal(lost.line, "Not answering · we're looking into it");
    assert.equal(lost.rows[0]!.mark, "warn");
    assert.ok(lost.rows[0]!.todo);
    // A start since the lost turn, a reply since it, or a lost turn more than a day old, clears it.
    const restarted = { lastAction: "start" as const, lastResult: "ok" as const, lastActionAt: ago(1) };
    assert.equal(status(healthy({ lastLostTurnAt: ago(8), gateway: gw(restarted) })).state, "starting");
    assert.equal(status(healthy({ lastLostTurnAt: ago(20), lastReplyAt: ago(12) })).state, "online");
    assert.equal(status(healthy({ lastLostTurnAt: new Date(NOW.getTime() - 25 * 60 * MIN) , lastReplyAt: null })).state, "online");
  });
  test("unknown: no gateway row, no ok sweep or a stale one, nothing observed yet, a stopped gateway nobody confirmed, or events not recorded", () => {
    for (const [label, facts] of [
      ["no gateway row", healthy({ gateway: null })],
      ["no sweep ever", healthy({ lastOkSweepAt: null })],
      ["stale sweep", healthy({ lastOkSweepAt: new Date(NOW.getTime() - FRESH_MS - MIN) })],
      ["never observed", healthy({ gateway: gw({ observed: null }) })],
      ["stopped by decision, host not asked to confirm (observe mode)", healthy({ gateway: gw({ desired: "stopped", observed: "stopped" }) })],
      ["the fleet records no events", healthy({ eventsRecorded: false })],
    ] as const) {
      const s = status(facts);
      assert.equal(s.state, "unknown", label);
      assert.equal(s.line, "Status unavailable", label);
    }
    assert.equal(status(healthy({ lastOkSweepAt: null })).asOf, null);
    // A stale sweep is not an "as of": the panel would print an old time as when the companion was last checked.
    assert.equal(status(healthy({ lastOkSweepAt: new Date(NOW.getTime() - FRESH_MS - MIN) })).asOf, null);
    assert.equal(status(healthy({ lastOkSweepAt: ago(3) })).asOf, ago(3).toISOString());
  });
  test("an unknown or missing probe result is a dash, never a tick; a WhatsApp chat is never claimed connected", () => {
    const s = status(healthy({ reachability: "unknown", openTelegramBindings: 0, openWhatsAppBindings: 2 }));
    assert.equal(s.rows[2]!.mark, "unknown");
    assert.equal(s.rows[1]!.mark, "unknown");
    assert.equal(s.rows[1]!.line, "WhatsApp set up · connection unknown");
    assert.equal(status(healthy({ reachability: "unreachable", unreachableReason: "SOMETHING_NEW" })).rows[2]!.mark, "unknown");
    assert.equal(status(healthy({ openWhatsAppBindings: 1 })).rows[1]!.line, "Telegram linked · WhatsApp: unknown");
  });
  test("agoPhrase", () => {
    assert.deepEqual([0, 0.5, 1, 59, 60, 180, 24 * 60, 48 * 60 + 5].map((m) => agoPhrase(ago(m), NOW)),
      ["just now", "just now", "1 min ago", "59 min ago", "1 h ago", "3 h ago", "1 day ago", "2 days ago"]);
  });
});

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

// Values planted in the database that the answer must never carry (AC-P2).
const PLANTED_PROFILE = "gw-plantedprofile-zq";
const PLANTED_CHAT = "-1009876543210";
const PLANTED_FAILURES = 41;

describe("GET /v1/trips/:id/companion: status, read from the rows the worker and the relay write", { skip: SKIP }, () => {
  let pool: pg.Pool;
  const makeApp = () => buildApp(profile, {
    portal: {
      db: pool, runtimeAccounts: { participantExists: async () => true, provisionParticipant: async () => {} },
      publicOrigin: ORIGIN, runtimeOrigin: "http://runtime.example.test", runtimeExchangeKey: "exchange-key",
      runtimeUpstreamHostSuffixes: ["internal"], telegramBotUsername: "kinerary_bot", sessionTtlSeconds: 3600,
      enrollmentTtlSeconds: 3600, approvalTtlSeconds: 3600, emailAuthLog: () => {},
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
  const asked = new WeakMap<object, string>();
  const get = async (session: Sess | null, url: string) => {
    const r = await app.inject({ method: "GET", url, headers: { ...(session ? { cookie: session.cookie } : {}), origin: ORIGIN } });
    asked.set(r, `GET ${url}${session ? "" : " (no session)"}`);
    return r;
  };
  const evidence = (label: string, r: { statusCode: number; headers: Record<string, unknown>; body: string }) =>
    console.log(`EVIDENCE ${label}: REQUEST ${asked.get(r) ?? "?"} -> HTTP ${r.statusCode} cache-control=${String(r.headers["cache-control"])} body=${r.body}`);

  /** A trip with the switch on, an owner, a secondary organizer without dashboard access, a member; a bound Telegram group and a sweep 3 minutes old. */
  async function fixture(opts: { sweep?: boolean; binding?: boolean; gateway?: boolean } = {}) {
    const profileName = `gw-${hex().slice(0, 8)}`;
    const tripId = await mkTrip(pool, { title: "Alsace", profile: profileName });
    const ownerId = await mkUser(pool, "Dana Owner"); await mkMember(pool, tripId, ownerId, "owner");
    const secondaryId = await mkUser(pool, "Sec Organizer"); await mkMember(pool, tripId, secondaryId, "organizer");
    await pool.query("UPDATE control_plane.trip_memberships SET dashboard_access = false WHERE trip_id = $1 AND user_id = $2", [tripId, secondaryId]);
    const memberId = await mkUser(pool, "Noa Member"); await mkMember(pool, tripId, memberId, "member");
    const set = await setFeatureSwitch(pool, { switch: "dashboard_v2", enabled: true, scope: "trip", trip: tripId, live: true, by: "test" });
    assert.ok(set.ok);
    if (opts.binding !== false) await openBinding(pool, { tripId, chatId: `-100${Math.floor(1e9 + Math.random() * 8e9)}`, profile: profileName });
    await pool.query("UPDATE control_plane.trips SET reachability = 'reachable', unreachable_reason = NULL WHERE id = $1", [tripId]);
    await pool.query("INSERT INTO control_plane.runtime_routes(trip_id, route_ref, state) VALUES ($1,$2,'ready')", [tripId, `route_${hex()}`]);
    if (opts.gateway !== false) await gateway(profileName, tripId, {});
    if (opts.sweep !== false) await sweep(3);
    return { tripId, profileName, owner: await fullSession(ownerId), secondary: await fullSession(secondaryId), member: await fullSession(memberId) };
  }
  async function gateway(profileName: string, tripId: string, over: { desired?: string; observed?: string | null; action?: string | null; result?: string | null; actionAgo?: number; failures?: number }) {
    const action = over.action === undefined ? null : over.action;
    await pool.query(
      `INSERT INTO control_plane.companion_gateways
         (hermes_profile, trip_id, kind, desired, reason, observed, observed_count, last_action, last_action_at, last_result, failures, justified_by)
       VALUES ($1,$2,'companion',$3,'CURRENT_TRIP',$4,1,$5,$6,$7,$8,ARRAY[$2]::text[])
       ON CONFLICT (hermes_profile) DO UPDATE SET desired = EXCLUDED.desired, observed = EXCLUDED.observed, last_action = EXCLUDED.last_action,
         last_action_at = EXCLUDED.last_action_at, last_result = EXCLUDED.last_result, failures = EXCLUDED.failures`,
      [profileName, tripId, over.desired ?? "running", over.observed === undefined ? "running" : over.observed, action,
        action ? new Date(Date.now() - (over.actionAgo ?? 60) * MIN) : null, over.result === undefined ? null : over.result, over.failures ?? 0]);
  }
  async function sweep(minutesAgo: number, result = "ok") {
    await pool.query("DELETE FROM control_plane.companion_gateway_events WHERE event = 'SWEEP'");
    await pool.query("INSERT INTO control_plane.companion_gateway_events(event, occurred_at, mode, result, profiles, actions) VALUES ('SWEEP', $1, 'observe', $2, 3, 0)",
      [new Date(Date.now() - minutesAgo * MIN), result]);
  }
  /** One assistant event of the shapes the status reads. A reply needs only a length bucket; a lost turn the five request fields. */
  async function event(tripId: string | null, kind: "reply" | "lost", minutesAgo: number) {
    const at = new Date(Date.now() - minutesAgo * MIN);
    if (kind === "reply") {
      await pool.query(
        "INSERT INTO control_plane.assistant_events(event_id, trip_id, occurred_at, source_service, event_type, outcome, message_length_bucket) VALUES ($1,$2,$3,'relay','reply_sent','reply_delivered','1_40')",
        [crypto.randomUUID(), tripId, at]);
    } else {
      await pool.query(
        `INSERT INTO control_plane.assistant_events(event_id, trip_id, occurred_at, source_service, event_type, outcome, channel_type, trigger_type, requester_role, message_length_bucket, media_kind)
         VALUES ($1,$2,$3,'relay','turn_lost','lost_gateway_unavailable','group','mention','participant','1_40','none')`,
        [crypto.randomUUID(), tripId, at]);
    }
  }
  const body = async (session: Sess, tripId: string) => {
    const r = await get(session, `/v1/trips/${tripId}/companion`);
    assert.equal(r.statusCode, 200, r.body);
    return { r, json: JSON.parse(r.body) as { status: { state: string; line: string; asOf: string | null; rows: Array<{ key: string; mark: string; line: string; todo: string | null }> } } };
  };

  test("AC-P1: running, swept 3 min ago, reachable connector, a reply 12 minutes ago -> online, 'answered 12 min ago'", async () => {
    const f = await fixture();
    await event(f.tripId, "reply", 12);
    const { r, json } = await body(f.owner, f.tripId);
    evidence("owner, online", r);
    assert.equal(json.status.state, "online");
    assert.equal(json.status.line, "Online · answered 12 min ago");
    assert.deepEqual(json.status.rows.map((row) => [row.key, row.mark]), [["awake", "ok"], ["chats", "ok"], ["trip", "ok"]]);
    assert.ok(json.status.asOf && Math.abs(Date.now() - Date.parse(json.status.asOf) - 3 * MIN) < 30_000);
    assert.equal(r.headers["cache-control"], "private, no-store");
  });

  test("AC-P1: each other state, from the rows that produce it", async () => {
    // resting
    let f = await fixture();
    await gateway(f.profileName, f.tripId, { desired: "stopped", observed: "stopped", action: "stop", result: "ok" });
    await event(f.tripId, "lost", 5);
    let res = await body(f.owner, f.tripId);
    assert.equal(res.json.status.state, "resting");
    // starting
    f = await fixture();
    await gateway(f.profileName, f.tripId, { action: "start", result: "ok", actionAgo: 4 });
    assert.equal((await body(f.owner, f.tripId)).json.status.state, "starting");
    // chat: no open binding
    f = await fixture({ binding: false });
    await event(f.tripId, "reply", 12);
    // The gateway row is found through the trip it is named for, with no chat bound.
    res = await body(f.owner, f.tripId);
    assert.equal(res.json.status.state, "chat");
    assert.equal(res.json.status.line, "Waiting for the chat app");
    // trip: the connector's bridge failure
    f = await fixture();
    await pool.query("UPDATE control_plane.trips SET reachability = 'unreachable', unreachable_reason = 'TRIP_MCP_BRIDGE_FAILED' WHERE id = $1", [f.tripId]);
    res = await body(f.owner, f.tripId);
    evidence("owner, trip site unreachable", res.r);
    assert.equal(res.json.status.state, "trip");
    assert.equal(res.json.status.rows[2]!.mark, "warn");
    // trip: route not ready
    f = await fixture();
    await pool.query("UPDATE control_plane.runtime_routes SET state = 'suspended' WHERE trip_id = $1", [f.tripId]);
    assert.equal((await body(f.owner, f.tripId)).json.status.state, "trip");
    // offline: duplicate
    f = await fixture();
    await gateway(f.profileName, f.tripId, { observed: "duplicate" });
    assert.equal((await body(f.owner, f.tripId)).json.status.state, "offline");
    // offline: a turn lost after the last reply, with no start since
    f = await fixture();
    await event(f.tripId, "reply", 30);
    await event(f.tripId, "lost", 10);
    res = await body(f.owner, f.tripId);
    evidence("owner, a turn lost after the last reply", res.r);
    assert.equal(res.json.status.state, "offline");
    // ... and a reply after the lost turn clears it
    await event(f.tripId, "reply", 2);
    assert.equal((await body(f.owner, f.tripId)).json.status.state, "online");
  });

  test("AC-P1: no gateway row, or a stale or failed sweep, is unknown; so is a fleet that records no events", async () => {
    let f = await fixture({ gateway: false });
    await event(f.tripId, "reply", 12);
    let res = await body(f.owner, f.tripId);
    evidence("owner, no gateway row", res.r);
    assert.equal(res.json.status.state, "unknown");
    f = await fixture();
    await event(f.tripId, "reply", 12);
    await sweep(40);
    assert.equal((await body(f.owner, f.tripId)).json.status.state, "unknown");
    await sweep(2, "host_unreachable");
    res = await body(f.owner, f.tripId);
    assert.equal(res.json.status.state, "unknown");
    assert.equal(res.json.status.asOf, null);
    await sweep(40);
    assert.equal((await body(f.owner, f.tripId)).json.status.asOf, null, "a stale sweep is not an as-of");
    // No assistant event anywhere in a week: the recorder is presumed off, so "online" is not claimed.
    await sweep(3);
    await pool.query("DELETE FROM control_plane.assistant_events");
    res = await body(f.owner, f.tripId);
    assert.equal(res.json.status.state, "unknown");
    assert.equal(res.json.status.rows[0]!.mark, "ok", "the gateway row is still read: the unknown is about the turns");
  });

  test("a gateway that one profile serves for two trips is found through the bound profile; a gateway for another trip is not this trip's", async () => {
    const f = await fixture({ gateway: false });
    const other = await mkTrip(pool, { title: "Elsewhere" });
    await gateway(f.profileName, other, {}); // named for another trip, but it is the profile this trip's chat is bound to
    await event(f.tripId, "reply", 12);
    assert.equal((await body(f.owner, f.tripId)).json.status.state, "online");
    const stranger = await fixture({ gateway: false, binding: false });
    await gateway(`gw-${hex().slice(0, 8)}`, other, {});
    assert.equal((await body(stranger.owner, stranger.tripId)).json.status.state, "unknown");
  });

  test("a row whose trip was deleted (trip_id NULL, still justified by this trip) never outranks the trip's own row", async () => {
    const f = await fixture();
    await event(f.tripId, "reply", 12);
    const orphan = `gw-${hex().slice(0, 8)}`;
    await gateway(orphan, f.tripId, { observed: "duplicate" });
    await pool.query("UPDATE control_plane.companion_gateways SET trip_id = NULL, updated_at = now() + interval '1 minute' WHERE hermes_profile = $1", [orphan]);
    assert.equal((await body(f.owner, f.tripId)).json.status.state, "online");
  });

  test("a failed status read does not take the settings down: the name and level still answer, the status reads unavailable, on GET and PUT", async () => {
    const f = await fixture();
    await pool.query("ALTER TABLE control_plane.companion_gateway_events RENAME TO companion_gateway_events_away");
    try {
      const r = await get(f.owner, `/v1/trips/${f.tripId}/companion`);
      evidence("owner, the status read fails", r);
      assert.equal(r.statusCode, 200, r.body);
      const json = JSON.parse(r.body) as { level: number; status: { state: string; asOf: string | null; rows: Array<{ mark: string }> } };
      assert.equal(json.level, 3);
      assert.equal(json.status.state, "unknown");
      assert.equal(json.status.asOf, null);
      assert.deepEqual(json.status.rows.map((row) => row.mark), ["unknown", "unknown", "unknown"]);
      const put = await app.inject({ method: "PUT", url: `/v1/trips/${f.tripId}/companion`, headers: { cookie: f.owner.cookie, "x-csrf-token": f.owner.csrf, origin: ORIGIN, "content-type": "application/json" }, payload: JSON.stringify({ renamePolicy: "everyone" }) });
      assert.equal(put.statusCode, 200, put.body);
    } finally {
      await pool.query("ALTER TABLE control_plane.companion_gateway_events_away RENAME TO companion_gateway_events");
    }
  });

  test("AC-P2: nothing the database holds about the process reaches the body (profile, reason codes, failure count, chat id)", async () => {
    const f = await fixture({ binding: false });
    await pool.query("UPDATE control_plane.companion_gateways SET hermes_profile = $2 WHERE hermes_profile = $1", [f.profileName, PLANTED_PROFILE]);
    await pool.query("UPDATE control_plane.trips SET hermes_profile = $2 WHERE id = $1", [f.tripId, PLANTED_PROFILE]);
    await openBinding(pool, { tripId: f.tripId, chatId: PLANTED_CHAT, profile: PLANTED_PROFILE });
    await gateway(PLANTED_PROFILE, f.tripId, { desired: "running", observed: "running", action: "start", result: "failed", actionAgo: 90, failures: PLANTED_FAILURES });
    await event(f.tripId, "reply", 12);
    const grep = async (label: string) => {
      const { r, json } = await body(f.owner, f.tripId);
      const text = r.body.replace(json.status.asOf ?? "", "");
      for (const needle of [PLANTED_PROFILE, "gw-plantedprofile", PLANTED_CHAT, "1009876543210", String(PLANTED_FAILURES), "failures", "CURRENT_TRIP", "ORGANIZER_UNRESOLVED", "TRIP_MCP_BRIDGE_FAILED", "NO_ORGANIZER_CHAT", "hermes", "reason", "docker", "localhost", "127.0.0.1"]) {
        assert.ok(!text.includes(needle), `${label}: the body carries ${needle}: ${text}`);
      }
      return r;
    };
    await grep("online");
    await pool.query("UPDATE control_plane.trips SET reachability = 'unreachable', unreachable_reason = 'ORGANIZER_UNRESOLVED' WHERE id = $1", [f.tripId]);
    await grep("chat state with a reason code behind it");
    await pool.query("UPDATE control_plane.trips SET reachability = 'unreachable', unreachable_reason = 'TRIP_MCP_BRIDGE_FAILED' WHERE id = $1", [f.tripId]);
    await grep("trip state with a reason code behind it");
    await pool.query("UPDATE control_plane.companion_gateways SET observed = 'duplicate'");
    evidence("owner, offline with a planted profile, reason and failure count in the database", await grep("offline"));
  });

  test("AC-P3: a dormant gateway is resting, never offline, even with the connector unreachable and a lost turn", async () => {
    const f = await fixture();
    await gateway(f.profileName, f.tripId, { desired: "stopped", observed: "absent", action: "stop", result: "ok" });
    await pool.query("UPDATE control_plane.trips SET reachability = 'unreachable', unreachable_reason = 'TRIP_MCP_BRIDGE_FAILED' WHERE id = $1", [f.tripId]);
    await event(f.tripId, "lost", 1);
    const { r, json } = await body(f.owner, f.tripId);
    evidence("owner, dormant", r);
    assert.equal(json.status.state, "resting");
  });

  test("WhatsApp is never claimed connected: a trip with only WhatsApp chats shows a dash on the chats row", async () => {
    const f = await fixture({ binding: false });
    await openBinding(pool, { tripId: f.tripId, chatId: waGroupId(), platform: "whatsapp", profile: f.profileName });
    await event(f.tripId, "reply", 12);
    const { json } = await body(f.owner, f.tripId);
    assert.equal(json.status.rows[1]!.mark, "unknown");
    assert.match(json.status.rows[1]!.line, /connection unknown/);
  });

  test("the same viewers as before: an owner reads; a secondary organizer, a member and no session do not, and read nothing of the status", async () => {
    const f = await fixture();
    const secondary = await get(f.secondary, `/v1/trips/${f.tripId}/companion`);
    const member = await get(f.member, `/v1/trips/${f.tripId}/companion`);
    const nobody = await get(null, `/v1/trips/${f.tripId}/companion`);
    evidence("secondary organizer", secondary); evidence("member", member); evidence("no session", nobody);
    assert.equal(secondary.statusCode, 404); assert.deepEqual(JSON.parse(secondary.body), { error: "NOT_FOUND" });
    assert.equal(member.statusCode, 404); assert.deepEqual(JSON.parse(member.body), { error: "NOT_FOUND" });
    assert.equal(nobody.statusCode, 401);
  });

  test("a PUT answers with the status too: the web replaces what it holds with the answer", async () => {
    const f = await fixture();
    await event(f.tripId, "reply", 12);
    const csrf = f.owner.csrf;
    const r = await app.inject({ method: "PUT", url: `/v1/trips/${f.tripId}/companion`, headers: { cookie: f.owner.cookie, "x-csrf-token": csrf, origin: ORIGIN, "content-type": "application/json" }, payload: JSON.stringify({ renamePolicy: "everyone" }) });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal((JSON.parse(r.body) as { status: { state: string } }).status.state, "online");
  });
});
