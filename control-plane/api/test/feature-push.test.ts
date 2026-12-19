/**
 * The control plane's half of "the dashboard's feature switch is the ONE control" (docs/specs/sprint-9/567-feature-switches.md, S3;
 * owner's decision 2026-12-09): it PUSHES each trip's resolved site switches through the runtime gateway, when a switch changes (the
 * dashboard route kicks it) and on a schedule, from the first tick after the API starts, so a site that restarted or was down converges.
 *
 * Over a real Postgres (a `cptest_*` database: this suite drops the control_plane schema) and a stand-in gateway that records every
 * request. Both writers of a switch resolve through `control_plane.feature_enabled`, so the pushed value is the one `feature show` and
 * the dashboard report. Own database: point CONTROL_PLANE_TEST_DATABASE_URL at your own `cptest_<name>`.
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { buildApp } from "../src/app.js";
import { validateArchitectureProfile } from "../src/config.js";
import { setFeatureSwitch } from "../src/feature-switches.js";
import { createFeaturePusher, resolveSiteSwitches, siteSwitchNames, type FeaturePusherDeps } from "../src/feature-push.js";
import { applyMigrations } from "../src/migrations.js";
import { FEATURE_SWITCHES } from "../../../shared/feature-switches.js";
import { seedTrip } from "./support/plan-change-site.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const DB_URL = testDatabaseUrl();
const SKIP = !DB_URL;
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const EXCHANGE = "test-exchange-key-not-a-real-one";
const ADMIN = "admin-key-for-feature-push-tests";

const profile = validateArchitectureProfile({
  version: 1,
  environment: "test",
  public_api: { bind_host: "127.0.0.1", port: 4310 },
  worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: 4311 },
  database: { connection_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
  adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" },
  test_resources: { enabled: true, label_key: "kinerary.test_run_id", allowed_name_prefix: "kinerary-test-local" },
});

interface Recorded { url: string; apiKey: string | undefined; body: { tripId?: string; switches?: Record<string, boolean> } & Record<string, unknown> }
interface StandIn {
  origin: string;
  requests: Recorded[];
  /** Statuses (and bodies) the next requests are answered with, in order; with none queued: 200 {ok, changed}. */
  answers: Array<{ status: number; body?: unknown }>;
  close(): Promise<void>;
}

async function startGateway(): Promise<StandIn> {
  const gw: StandIn = {
    origin: "", requests: [], answers: [],
    close: async () => { await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }); },
  };
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const send = (status: number, payload: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(payload)); };
    const apiKey = req.headers["x-api-key"] as string | undefined;
    let body: Recorded["body"] = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { /* recorded as empty */ }
    gw.requests.push({ url: req.url ?? "", apiKey, body });
    if (apiKey !== EXCHANGE) return send(401, { error: "AUTHENTICATION_REQUIRED" });
    if (req.method !== "POST" || !/^\/internal\/t\/[^/]+\/features$/.test(req.url ?? "")) return send(404, { error: "NOT_FOUND" });
    const next = gw.answers.shift();
    if (next) return send(next.status, next.body ?? { error: "UPSTREAM_ERROR" });
    return send(200, { ok: true, changed: Object.keys(body.switches ?? {}).length });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  gw.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return gw;
}

describe("the feature-switch push to running sites", { skip: SKIP }, () => {
  let pool: pg.Pool;
  let gateway: StandIn;
  let logs: string[];
  let clock: number;
  let slug = 0;

  const deps = (over: Partial<FeaturePusherDeps> = {}): FeaturePusherDeps => ({
    db: pool, exchangeKey: EXCHANGE, runtimeOrigin: gateway.origin, upstreamHostSuffixes: ["localhost"],
    log: (line) => logs.push(line), now: () => clock, ...over,
  });
  const set = async (name: string, enabled: boolean, scope: "trip" | "all_trips" | "new_trips", trip?: string) => {
    const result = await setFeatureSwitch(pool, { switch: name, enabled, scope, trip, live: true, by: "test" });
    assert.equal(result.ok, true, JSON.stringify(result));
  };
  const trip = async () => seedTrip(pool, `push-trip-${++slug}`, "http://localhost:1");
  const posts = (tripId?: string) => gateway.requests.filter((r) => r.url.endsWith("/features") && (!tripId || r.url === `/internal/t/${tripId}/features`));

  before(async () => {
    pool = testPool();
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
      await applyMigrations(client, migrationsDir);
    } finally { client.release(); }
    gateway = await startGateway();
  });
  after(async () => {
    await gateway?.close();
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
    } finally { client.release(); await pool.end(); }
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE control_plane.runtime_routes, control_plane.jobs, control_plane.plans, control_plane.feature_switch_settings, control_plane.trips CASCADE");
    gateway.requests.length = 0; gateway.answers.length = 0;
    logs = []; clock = Date.parse("2026-12-09T10:00:00Z");
  });

  test("the set it pushes is exactly the registry's site-surface switches: a relay-only or control-plane-only switch is not in it", () => {
    const expected = FEATURE_SWITCHES.filter((entry) => (entry.surfaces as readonly string[]).includes("site")).map((entry) => entry.name).sort();
    assert.ok(expected.includes("web_chat"), "web_chat is a site switch");
    assert.deepEqual([...siteSwitchNames()].sort(), expected);
    const notSite = FEATURE_SWITCHES.filter((entry) => !(entry.surfaces as readonly string[]).includes("site")).map((entry) => entry.name);
    assert.ok(notSite.length > 0, "the registry has switches the site never reads");
    for (const name of notSite) assert.ok(!siteSwitchNames().includes(name), name);
  });

  test("a tick pushes the RESOLVED value of every site switch to a ready trip, through the gateway, with the control-plane key and nothing else", async () => {
    const tripId = await trip();
    await set("web_chat", true, "trip", tripId);
    const summary = await createFeaturePusher(deps()).tick();
    assert.deepEqual(summary, { trips: 1, pushed: 1, failed: 0, unavailable: 0 });
    assert.equal(posts().length, 1);
    const sent = posts()[0]!;
    assert.equal(sent.url, `/internal/t/${tripId}/features`);
    assert.equal(sent.apiKey, EXCHANGE);
    assert.deepEqual(Object.keys(sent.body).sort(), ["switches"], "the body is the map; the gateway adds the trip id from the path");
    assert.deepEqual(Object.keys(sent.body.switches!).sort(), [...siteSwitchNames()].sort());
    assert.equal(sent.body.switches!.web_chat, true);
    for (const [name, value] of Object.entries(sent.body.switches!)) {
      assert.equal(typeof value, "boolean", name);
      if (name !== "web_chat") assert.equal(value, false, `${name} was never set: the resolved answer is off, and it is pushed as an explicit off`);
    }
  });

  test("the pushed value follows the resolution order: the trip's own setting, then every trip, then future trips", async () => {
    const before = await trip();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await set("web_chat", true, "all_trips");
    await set("web_chat_dictation", true, "new_trips");
    const after = await trip();
    await set("web_chat", false, "trip", before);
    assert.deepEqual(await resolveSiteSwitches(pool, before).then((r) => [r.web_chat, r.web_chat_dictation]), [false, false], "the trip's own off beats every trip; created before future trips");
    assert.deepEqual(await resolveSiteSwitches(pool, after).then((r) => [r.web_chat, r.web_chat_dictation]), [true, true]);
    await createFeaturePusher(deps()).tick();
    assert.equal(posts(before)[0]!.body.switches!.web_chat, false);
    assert.equal(posts(after)[0]!.body.switches!.web_chat, true);
    assert.equal(posts(after)[0]!.body.switches!.web_chat_dictation, true);
  });

  test("a RETIRED trip keeps a ready route but is never pushed to: no request, no failure line (34 retired trips logged feature_push.failed every tick)", async () => {
    const live = await trip();
    const retired = await trip();
    await pool.query("UPDATE control_plane.trips SET slug = 'retired-' || slug WHERE id = $1", [retired]);
    const summary = await createFeaturePusher(deps()).tick();
    assert.deepEqual(summary, { trips: 1, pushed: 1, failed: 0, unavailable: 0 });
    assert.equal(posts(retired).length, 0);
    assert.equal(posts(live).length, 1);
    assert.equal(logs.some((l) => l.includes("feature_push.failed")), false);
    assert.equal((await createFeaturePusher(deps()).tick(retired)).trips, 0, "asked for by id, a retired trip is still not pushed to");
  });

  test("a trip with no ready route is not pushed to, and an unreadable resolution pushes NOTHING (never an explicit off)", async () => {
    const tripId = await trip();
    await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state) VALUES ('trip_noroute01', 'no-route', 'draft')");
    await createFeaturePusher(deps()).tick();
    assert.deepEqual(posts().map((r) => r.url), [`/internal/t/${tripId}/features`]);
    gateway.requests.length = 0; logs.length = 0;
    const failing = createFeaturePusher(deps({ resolve: async () => { throw Object.assign(new Error("connection string leaked here"), { code: "57P01" }); } }));
    const summary = await failing.tick();
    assert.equal(summary.failed, 1);
    assert.equal(posts().length, 0, "uncertain reads send no message: an off would turn a live feature off");
    const line = logs.find((l) => l.includes("feature_push.read_failed"))!;
    assert.ok(line, logs.join("\n"));
    assert.ok(!line.includes("connection string"), "the driver's message never reaches a log");
    assert.match(line, /57P01/);
  });

  test("every tick sends every trip's whole map, so a site whose store was reset or rebuilt converges within ONE tick; a steady fleet logs nothing", async () => {
    const a = await trip();
    const b = await trip();
    const pusher = createFeaturePusher(deps());
    assert.equal((await pusher.tick()).pushed, 2);
    const firstLogs = logs.length;
    gateway.requests.length = 0;
    await set("web_chat", true, "trip", a);
    // The site's store was wiped (restored backup, fresh trip.db): nothing on this side changed, and the next tick still sends it.
    assert.deepEqual(await pusher.tick(), { trips: 2, pushed: 2, failed: 0, unavailable: 0 });
    assert.deepEqual(posts().map((r) => r.url).sort(), [`/internal/t/${a}/features`, `/internal/t/${b}/features`].sort());
    gateway.requests.length = 0; logs.length = 0;
    assert.equal((await pusher.tick()).pushed, 2, "the same values again, no waiting for an interval: the push is idempotent");
    assert.equal(posts(a).length, 1);
    assert.equal(posts(b).length, 1);
    assert.deepEqual(logs, [], "an unchanged fleet is not a log line");
    assert.ok(firstLogs > 0, "the first pass that changed something was counted");
  });

  test("a fresh pusher (the API restarted) pushes every trip on its first tick", async () => {
    await trip(); await trip();
    await createFeaturePusher(deps()).tick();
    gateway.requests.length = 0;
    assert.equal((await createFeaturePusher(deps()).tick()).pushed, 2);
  });

  test("a failed push is a counted fixed-word line, is retried on the next tick, and the value is sent once the site answers", async () => {
    const tripId = await trip();
    await set("web_chat", true, "trip", tripId);
    const pusher = createFeaturePusher(deps());
    gateway.answers.push({ status: 502, body: { error: "UPSTREAM_ERROR" } });
    assert.deepEqual(await pusher.tick(), { trips: 1, pushed: 0, failed: 1, unavailable: 0 });
    gateway.answers.push({ status: 503, body: { error: "RUNTIME_UNAVAILABLE" } });
    assert.equal((await pusher.tick()).failed, 1, "retried on the next tick, not parked");
    assert.equal(posts().length, 2);
    assert.deepEqual(await pusher.tick(), { trips: 1, pushed: 1, failed: 0, unavailable: 0 });
    assert.equal(posts().length, 3);
    const failures = logs.filter((l) => l.includes("feature_push.failed"));
    assert.equal(failures.length, 2, "one line per failure that is new or changed, not one per retry of the same code");
    for (const line of failures) {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      assert.match(String(parsed.safe_error_code), /^[A-Z0-9_]{3,40}$/);
      assert.ok(!line.includes("web_chat"), "no switch name in a log line");
    }
    assert.ok(logs.some((l) => l.includes("feature_push.tick") && /"failed":1/.test(l)), "a counted summary line");
  });

  test("an older site (the gateway answers 404) is counted as unavailable, logged once, and not asked again until the re-push interval", async () => {
    const tripId = await trip();
    const pusher = createFeaturePusher(deps({ repushMs: 10 * 60_000 }));
    gateway.answers.push({ status: 404, body: { error: "NOT_FOUND" } });
    assert.deepEqual(await pusher.tick(), { trips: 1, pushed: 0, failed: 0, unavailable: 1 });
    assert.equal(posts(tripId).length, 1);
    assert.deepEqual(await pusher.tick(), { trips: 1, pushed: 0, failed: 0, unavailable: 1 }, "still unavailable, but not a request per minute");
    assert.equal(posts(tripId).length, 1);
    assert.equal(logs.filter((l) => l.includes("feature_push.unavailable")).length, 1);
    clock += 10 * 60_000 + 1;
    assert.equal((await pusher.tick()).pushed, 1, "after the interval it is asked again, and the rolled-out site answers");
  });

  test("a trip whose site answers TRIP_MISMATCH or has no identity is a counted failure with its own fixed word, never a crash", async () => {
    await trip();
    const pusher = createFeaturePusher(deps());
    gateway.answers.push({ status: 403, body: { error: "TRIP_MISMATCH" } });
    assert.equal((await pusher.tick()).failed, 1);
    gateway.answers.push({ status: 503, body: { error: "RUNTIME_IDENTITY_NOT_CONFIGURED" } });
    assert.equal((await pusher.tick()).failed, 1);
    const codes = logs.filter((l) => l.includes("feature_push.failed")).map((l) => (JSON.parse(l) as { safe_error_code: string }).safe_error_code);
    assert.deepEqual(codes, ["SITE_TRIP_MISMATCH", "SITE_NO_IDENTITY"]);
  });

  test("registry skew: a site that refuses the whole map (400, a name it does not know) still gets the switches it does know, one at a time; nothing is retried every tick", async () => {
    const tripId = await trip();
    await set("web_chat", true, "trip", tripId);
    const known = new Set(["web_chat", "web_chat_dictation"]);
    const pusher = createFeaturePusher(deps({
      fetchImpl: (async (url: string, init: { body: string }) => {
        const switches = (JSON.parse(init.body) as { switches: Record<string, boolean> }).switches;
        const bad = Object.keys(switches).some((name) => !known.has(name));
        gateway.requests.push({ url: new URL(url).pathname, apiKey: EXCHANGE, body: { switches } });
        return new Response(JSON.stringify(bad ? { error: "INVALID_REQUEST" } : { ok: true, changed: 1 }), { status: bad ? 400 : 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch,
    }));
    assert.deepEqual(await pusher.tick(), { trips: 1, pushed: 1, failed: 0, unavailable: 0 });
    const landed = posts(tripId).filter((r) => Object.keys(r.body.switches!).length === 1 && known.has(Object.keys(r.body.switches!)[0]!));
    assert.deepEqual(landed.map((r) => r.body.switches), [{ web_chat: true }, { web_chat_dictation: false }], "the known switches landed, with their resolved values");
    const requestsAfterFirst = posts().length;
    assert.equal((await pusher.tick()).pushed, 1, "answered again on the next pass");
    assert.equal(posts().length, requestsAfterFirst + 1, "one request: only the names the site accepted, not a request per switch");
    assert.deepEqual(Object.keys(posts().at(-1)!.body.switches!).sort(), ["web_chat", "web_chat_dictation"]);
    const line = logs.find((l) => l.includes("feature_push.partial"))!;
    assert.ok(line && !line.includes("web_chat"), "a count line with no switch name");
  });

  test("kick: a trip's change is pushed without waiting for the schedule, coalesced, and a kick while a push is running is not lost", async () => {
    const a = await trip();
    const b = await trip();
    const pusher = createFeaturePusher(deps());
    await pusher.tick();
    gateway.requests.length = 0;
    await set("web_chat", true, "trip", a);
    pusher.kick(a);
    pusher.kick(a);
    await pusher.idle();
    assert.deepEqual(posts().map((r) => r.url), [`/internal/t/${a}/features`], "only the trip that changed, once");
    gateway.requests.length = 0;
    await set("web_chat", true, "all_trips");
    pusher.kick(null);
    await pusher.idle();
    assert.deepEqual(posts().map((r) => r.url).sort(), [`/internal/t/${a}/features`, `/internal/t/${b}/features`].sort(), "every trip is sent its whole map");
  });

  test("the start loop ticks at once and then on its interval, and the stop function ends it", async () => {
    await trip();
    const pusher = createFeaturePusher(deps());
    const stop = pusher.start(25);
    try {
      await pusher.idle();
      assert.equal(posts().length, 1, "the first tick does not wait for the interval");
      await new Promise((resolve) => setTimeout(resolve, 120));
      await pusher.idle();
    } finally { stop(); }
    const settled = gateway.requests.length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(gateway.requests.length, settled, "stopped");
  });

  test("the admin route kicks the push after a committed change, never awaits it, and survives a kick that throws; a refused set kicks nothing", async () => {
    const tripId = await trip();
    const kicked: Array<string | null> = [];
    const app = buildApp(profile, { admin: { db: pool, apiKey: ADMIN }, featurePush: { kick: (id) => { kicked.push(id); } } });
    try {
      const post = (payload: unknown) => app.inject({ method: "POST", url: "/v1/admin/feature-switches", headers: { "x-api-key": ADMIN }, payload: payload as object });
      const ok = await post({ switch: "web_chat", enabled: true, scope: "trip", trip: tripId, live: true });
      assert.equal(ok.statusCode, 200);
      assert.deepEqual(kicked, [tripId]);
      const all = await post({ switch: "web_chat", enabled: true, scope: "all_trips", live: true });
      assert.equal(all.statusCode, 200);
      assert.deepEqual(kicked, [tripId, null], "an every-trip or future-trips change kicks them all");
      const unknown = await post({ switch: "not_a_switch", enabled: true, scope: "all_trips", live: true });
      assert.equal(unknown.statusCode, 422);
      const noLive = await post({ switch: "web_chat", enabled: false, scope: "all_trips" });
      assert.equal(noLive.statusCode, 409);
      assert.deepEqual(kicked, [tripId, null], "a refused set pushes nothing");
    } finally { await app.close(); }
    const throwing = buildApp(profile, { admin: { db: pool, apiKey: ADMIN }, featurePush: { kick: () => { throw new Error("push machinery down"); } } });
    try {
      const res = await throwing.inject({ method: "POST", url: "/v1/admin/feature-switches", headers: { "x-api-key": ADMIN }, payload: { switch: "web_chat", enabled: false, scope: "trip", trip: tripId, live: true } });
      assert.equal(res.statusCode, 200, "the dashboard write is never blocked by the push");
    } finally { await throwing.close(); }
  });
});
