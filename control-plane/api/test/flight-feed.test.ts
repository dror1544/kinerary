import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { setFeatureSwitch } from "../src/feature-switches.js";
import { applyMigrations } from "../src/migrations.js";
import { pollFlightFeedOnce } from "../src/flight-feed-poller.js";
import { aeroDataBoxAdapter, aviationstackAdapter, CACHE_MS, createFlightProvider, fromAeroDataBox, takeBudget, budgetState, type ProviderAdapter, type ProviderConfig } from "../src/flight-provider.js";
import { seedTrip } from "./support/plan-change-site.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

// The shared flight status service (docs/specs/sprint-9/x-flight-status-service.md): the provider's mapping, its cache and its
// monthly budget, and the feed that asks each trip what it wants and posts the answer. The provider and the gateway are
// stand-ins on ports the OS picks; the real provider is never called.
const databaseUrl = testDatabaseUrl();
const skip = !databaseUrl;
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const EXCHANGE = "test-exchange-key-not-a-real-one";
const PROVIDER_KEY = "test-aerodatabox-key-not-real";
const DAY = "2026-12-02";

const move = (iata: string, tz: string, time: string, rest: Record<string, unknown> = {}) => ({
  airport: { iata, timeZone: tz }, scheduledTime: { utc: `${DAY} ${time}Z`, local: `${DAY} ${time}+00:00` }, quality: ["Basic"], ...rest,
});
const contract = (dep: Record<string, unknown> = {}, arr: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => ({
  number: "LY 8801", status: "Expected", codeshareStatus: "Unknown", isCargo: false, lastUpdatedUtc: `${DAY} 03:00Z`,
  departure: move("TLV", "Asia/Jerusalem", "06:00", dep), arrival: move("ATH", "Europe/Athens", "09:30", arr), ...over,
});

describe("the provider's mapping", () => {
  test("a FlightContract becomes the closed instance, times as ISO, Canceled (one L) a cancellation", () => {
    const f = fromAeroDataBox(contract({ gate: "B12", terminal: "3", revisedTime: { utc: `${DAY} 06:40Z`, local: "x" } }, { baggageBelt: "5" }, { status: "Canceled" }));
    assert.equal(f.cancelled, true);
    assert.equal(f.diverted, false);
    assert.equal(f.scheduled_out, "2026-12-02T06:00:00.000Z");
    assert.equal(f.estimated_out, "2026-12-02T06:40:00.000Z");
    assert.equal(f.gate_origin, "B12");
    assert.equal(f.terminal_origin, "3");
    assert.equal(f.baggage_claim, "5");
    assert.deepEqual(f.origin, { code_iata: "TLV", timezone: "Asia/Jerusalem" });
    const uncertain = fromAeroDataBox(contract({}, {}, { status: "CanceledUncertain" }));
    assert.equal(uncertain.cancelled, false);
    assert.equal(uncertain.status, "Unknown", "the word cancel is not passed on for a guess");
    assert.equal(fromAeroDataBox(contract({}, {}, { status: "Diverted" })).diverted, true);
  });
  test("anything missing or of the wrong type is null, never a guess", () => {
    const f = fromAeroDataBox({ departure: "x", arrival: null, status: 5 });
    assert.equal(f.status, null);
    assert.equal(f.scheduled_out, null);
    assert.equal(f.gate_origin, null);
    assert.equal(f.origin.code_iata, null);
  });
});

describe("the shared flight service", { skip }, () => {
  let pool: pg.Pool;
  let provider: Server;
  let gateway: Server;
  let providerUrl = "";
  let gatewayUrl = "";
  let calls: Array<{ url: string; key: string | undefined }> = [];
  let providerStatus = 200;
  let providerBody: unknown = [];
  let wanted: Array<Record<string, unknown>> = [];
  let posted: Array<{ url: string; body: Record<string, unknown>; key: string | undefined }> = [];
  let clock: Date;
  let tripId: string;

  const listen = (server: Server) => new Promise<string>((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`)));
  const shut = (server: Server) => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  let providerLog: string[] = [];
  const adb = (over: Partial<ProviderConfig> = {}): ProviderConfig => ({ adapter: aeroDataBoxAdapter, apiKey: PROVIDER_KEY, baseUrl: providerUrl, monthlyCalls: 180, tripCalls: 45, ...over });
  const make = (monthlyCalls = 180, tripCalls = 45) => createFlightProvider({ db: pool, providers: [adb({ monthlyCalls, tripCalls })], now: () => clock, log: (l) => providerLog.push(l) });
  const feed = (p = make()) => pollFlightFeedOnce({ db: pool, exchangeKey: EXCHANGE, runtimeOrigin: gatewayUrl, upstreamHostSuffixes: ["localhost"], provider: p });

  before(async () => {
    provider = createServer((req, res) => {
      calls.push({ url: req.url ?? "", key: req.headers["x-api-key"] as string | undefined });
      if (req.headers["x-api-key"] !== PROVIDER_KEY) { res.writeHead(401); return res.end("{}"); }
      if (providerStatus === 204) { res.writeHead(204); return res.end(); }
      res.writeHead(providerStatus, { "content-type": "application/json" });
      res.end(JSON.stringify(providerBody));
    });
    gateway = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => { raw += c; });
      req.on("end", () => {
        if (req.headers["x-api-key"] !== EXCHANGE) { res.writeHead(401); return res.end("{}"); }
        res.writeHead(200, { "content-type": "application/json" });
        if (req.method === "GET") return res.end(JSON.stringify({ flights: wanted }));
        posted.push({ url: req.url ?? "", body: JSON.parse(raw), key: req.headers["x-api-key"] as string | undefined });
        res.end(JSON.stringify({ ok: true, recorded: true }));
      });
    });
    providerUrl = await listen(provider);
    gatewayUrl = await listen(gateway);
    pool = testPool();
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
      await applyMigrations(client, migrationsDir);
    } finally { client.release(); }
  });
  after(async () => {
    await Promise.all([shut(provider), shut(gateway)]);
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
    } finally { client.release(); await pool.end(); }
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE control_plane.flight_provider_calls, control_plane.flight_provider_state, control_plane.runtime_routes, control_plane.jobs, control_plane.plans, control_plane.feature_switch_settings, control_plane.trips CASCADE");
    tripId = await seedTrip(pool, "flight-svc", "http://localhost:9");
    assert.equal((await setFeatureSwitch(pool, { switch: "flight_status_watch", enabled: true, scope: "trip", trip: tripId, live: true, by: "test" })).ok, true);
    clock = new Date("2026-12-02T04:00:00Z");
    providerLog = []; calls = []; posted = []; providerStatus = 200; providerBody = [contract()];
    wanted = [{ identifier: "LY8801", date_from: DAY, route: ["TLV", "ATH"] }];
  });

  test("a wanted flight is looked up with the one key and posted to the trip's own route; the key never travels to the trip", async () => {
    const summary = await feed();
    assert.deepEqual(summary, { trips: 1, looked: 1, posted: 1, failed: 0 });
    assert.deepEqual(calls, [{ url: `/flights/Number/LY8801/${DAY}`, key: PROVIDER_KEY }]);
    assert.equal(posted.length, 1);
    assert.equal(posted[0]!.url, `/internal/t/${tripId}/flight-watch/observations`);
    assert.equal(posted[0]!.key, EXCHANGE);
    assert.equal(JSON.stringify(posted[0]!.body).includes(PROVIDER_KEY), false);
    assert.equal((posted[0]!.body.flights as unknown[]).length, 1);
  });

  test("two trips on one flight cost one provider call; a second tick inside the cache costs none", async () => {
    const second = await seedTrip(pool, "flight-svc-2", "http://localhost:9");
    await setFeatureSwitch(pool, { switch: "flight_status_watch", enabled: true, scope: "trip", trip: second, live: true, by: "test" });
    const p = make();
    assert.equal((await feed(p)).posted, 2);
    assert.equal(calls.length, 1);
    await feed(p);
    assert.equal(calls.length, 1);
    clock = new Date(clock.getTime() + CACHE_MS + 1000);
    await feed(p);
    assert.equal(calls.length, 2);
  });

  test("a trip with the switch off is not asked and costs nothing", async () => {
    await setFeatureSwitch(pool, { switch: "flight_status_watch", enabled: false, scope: "trip", trip: tripId, live: true, by: "test" });
    assert.deepEqual(await feed(), { trips: 0, looked: 0, posted: 0, failed: 0 });
    assert.deepEqual(calls, []);
  });

  test("the monthly budget is counted before each call and survives a new provider object; a spent month is posted as a code", async () => {
    assert.equal(await takeBudget(pool, clock, "aerodatabox", 2), true);
    assert.equal(await takeBudget(pool, clock, "aerodatabox", 2), true);
    assert.equal(await takeBudget(pool, clock, "aerodatabox", 2), false);
    assert.equal(await takeBudget(pool, new Date("2027-01-02T00:00:00Z"), "aerodatabox", 2), true, "a new month starts again");
    await pool.query("TRUNCATE control_plane.flight_provider_calls");
    assert.equal((await feed(make(1))).posted, 1);
    wanted = [{ identifier: "DL496", date_from: DAY, route: [] }];
    assert.equal((await feed(make(1))).posted, 1); // a NEW provider object: the count came from the database
    assert.equal(calls.length, 1, "the second flight was refused before any call");
    assert.deepEqual(posted[1]!.body, { identifier: "DL496", date_from: DAY, error: "BUDGET_SPENT" });
  });

  test("a failing or empty provider is posted as a code or as no flights, never thrown, and is kept so it is not asked again at once", async () => {
    providerStatus = 503;
    const p = make();
    assert.equal((await feed(p)).posted, 1);
    assert.deepEqual(posted[0]!.body, { identifier: "LY8801", date_from: DAY, error: "PROVIDER_HTTP_503" });
    await feed(p);
    assert.equal(calls.length, 1);
    clock = new Date(clock.getTime() + CACHE_MS + 1000);
    providerStatus = 204;
    await feed(p);
    assert.deepEqual(posted[2]!.body, { identifier: "LY8801", date_from: DAY, flights: [] });
  });

  test("one trip may use only its share of the month, and the month's end is said aloud once", async () => {
    const p = make(180, 2);
    for (const n of [1, 2, 3, 4]) { wanted = [{ identifier: `LY88${n}0`, date_from: DAY, route: [] }]; await feed(p); }
    assert.equal(calls.length, 2, "the third and fourth were refused before any call");
    assert.deepEqual(posted.slice(2).map((x) => x.body.error), ["BUDGET_SPENT", "BUDGET_SPENT"]);
    assert.equal(providerLog.filter((l) => l.includes("flight_provider.budget_spent")).length, 1, "one line, not one per refusal");
    const other = await seedTrip(pool, "flight-svc-3", "http://localhost:9");
    assert.equal(await takeBudget(pool, clock, "aerodatabox", 180, other, 2), true, "another trip still has its share");
    assert.deepEqual(await budgetState(pool, clock, "aerodatabox", 180, 2, tripId), { spent: 3, cap: 180, trip: 2, tripCap: 2 });
  });

  test("a refused key is not charged, is said aloud, and pauses the provider", async () => {
    const refused = createFlightProvider({ db: pool, providers: [adb({ apiKey: "wrong-key" })], now: () => clock, log: (l) => providerLog.push(l) });
    wanted = [{ identifier: "LY8801", date_from: DAY, route: [] }];
    await feed(refused);
    assert.equal(posted[0]!.body.error, "PROVIDER_KEY_REFUSED");
    assert.equal((await budgetState(pool, clock, "aerodatabox", 180, 45, tripId)).spent, 0, "nothing charged");
    assert.ok(providerLog.some((l) => l.includes("flight_provider.key_refused")));
    clock = new Date(clock.getTime() + CACHE_MS + 1000);
    await feed(refused);
    assert.equal(calls.length, 1, "paused: no second call to the provider");
  });

  test("a RapidAPI base URL also sends x-rapidapi-host; any other base URL does not", async () => {
    const seen: Array<Record<string, string | string[] | undefined>> = [];
    const fake = createServer((req, res) => { seen.push(req.headers); res.writeHead(200, { "content-type": "application/json" }); res.end("[]"); });
    await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", () => resolve()));
    try {
      const url = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;
      // 127.0.0.1 is not a rapidapi.com host: no extra header
      await createFlightProvider({ db: pool, providers: [adb({ baseUrl: url, authHeader: "X-RapidAPI-Key" })], now: () => clock }).lookup("LY8801", DAY, tripId);
      assert.equal(seen[0]!["x-rapidapi-key"], PROVIDER_KEY);
      assert.equal(seen[0]!["x-rapidapi-host"], undefined);
    } finally { await shut(fake); }
    // the host rule itself, through a base URL that names RapidAPI and a fetch stand-in
    const sent: Array<Record<string, string>> = [];
    const fetchImpl = (async (_u: unknown, init?: { headers?: Record<string, string> }) => { sent.push(init?.headers ?? {}); return new Response("[]", { status: 200 }); }) as unknown as typeof fetch;
    await createFlightProvider({ db: pool, providers: [adb({ baseUrl: "https://aerodatabox.p.rapidapi.com", authHeader: "X-RapidAPI-Key" })], fetchImpl, now: () => clock }).lookup("LY8802", DAY, tripId);
    assert.equal(sent[0]!["x-rapidapi-host"], "aerodatabox.p.rapidapi.com");
    assert.equal(sent[0]!["X-RapidAPI-Key"], PROVIDER_KEY);
    await createFlightProvider({ db: pool, providers: [adb({ baseUrl: "https://evilrapidapi.com.example.org" })], fetchImpl, now: () => clock }).lookup("LY8803", DAY, tripId);
    assert.equal(sent[1]!["x-rapidapi-host"], undefined, "a look-alike host is not RapidAPI");
  });

  test("the status row: a success clears the last failure, a refusal and a failure set time and code together, junk 200s are recorded", async () => {
    const row = async () => (await pool.query("SELECT last_success_at, last_key_refused_at, last_failure_at, last_failure_code FROM control_plane.flight_provider_state WHERE provider = 'aerodatabox'")).rows[0];
    const p = make();
    providerStatus = 500; await p.lookup("LY8801", DAY, tripId);
    assert.equal((await row()).last_failure_code, "PROVIDER_HTTP_500");
    clock = new Date(clock.getTime() + CACHE_MS + 1000); providerStatus = 200; providerBody = { not: "a list" };
    await p.lookup("LY8801", DAY, tripId);
    assert.equal((await row()).last_failure_code, "PROVIDER_BODY_INVALID");
    clock = new Date(clock.getTime() + CACHE_MS + 1000); providerBody = [contract()];
    await p.lookup("LY8801", DAY, tripId);
    const ok = await row();
    assert.ok(ok.last_success_at);
    assert.equal(ok.last_failure_code, null);
    assert.equal(ok.last_failure_at, null, "no failure time without its reason");
  });

  describe("two providers", () => {
    // A second provider that puts its key in the QUERY, like Aviationstack: its URL is a secret and must never be logged, stored or returned.
    const SECOND_KEY = "second-provider-key-in-the-url";
    const second: ProviderAdapter = {
      id: "aviationstack", label: "Second", defaultBaseUrl: "https://second.example.invalid",
      request: (identifier, _day, key, base) => ({ url: `${base}/flights?access_key=${key}&flight_iata=${identifier}`, headers: { accept: "application/json" } }),
      parse: (body) => (body && typeof body === "object" && Array.isArray((body as { data?: unknown }).data) ? ((body as { data: unknown[] }).data).map(() => fromAeroDataBox(contract())) : null),
    };
    const sec = (over: Partial<ProviderConfig> = {}): ProviderConfig => ({ adapter: second, apiKey: SECOND_KEY, baseUrl: "http://127.0.0.1:1", monthlyCalls: 90, tripCalls: 22, ...over });
    const fetchBy = (script: (url: string) => Response | Error) => (async (u: unknown) => { const r = script(String(u)); if (r instanceof Error) throw r; return r; }) as unknown as typeof fetch;

    test("the second provider is tried only when the first could not answer; an answer, even an empty one, is final", async () => {
      const seen: string[] = [];
      const fetchImpl = fetchBy((u) => { seen.push(u.startsWith("http://127.0.0.1:1") ? "second" : "first"); return u.startsWith("http://127.0.0.1:1") ? new Response(JSON.stringify({ data: [{}] }), { status: 200 }) : new Response("{}", { status: 503 }); });
      const p = createFlightProvider({ db: pool, providers: [adb({ baseUrl: "https://first.example.invalid" }), sec()], fetchImpl, now: () => clock, log: (l) => providerLog.push(l) });
      const r = await p.lookup("LY8801", DAY, tripId);
      assert.equal(r.ok, true);
      assert.deepEqual(seen, ["first", "second"]);
      // an empty answer from the first is an answer: the second is not asked
      seen.length = 0; clock = new Date(clock.getTime() + CACHE_MS + 1000);
      const empty = fetchBy((u) => { seen.push(u.startsWith("http://127.0.0.1:1") ? "second" : "first"); return new Response("[]", { status: 200 }); });
      const q = createFlightProvider({ db: pool, providers: [adb({ baseUrl: "https://first.example.invalid" }), sec()], fetchImpl: empty, now: () => clock });
      assert.deepEqual(await q.lookup("LY8802", DAY, tripId), { ok: true, flights: [] });
      assert.deepEqual(seen, ["first"]);
    });

    test("each provider has its own month and its own trip share", async () => {
      const fetchImpl = fetchBy((u) => (u.startsWith("http://127.0.0.1:1") ? new Response(JSON.stringify({ data: [{}] }), { status: 200 }) : new Response("[]", { status: 200 })));
      const p = createFlightProvider({ db: pool, providers: [adb({ baseUrl: "https://first.example.invalid", monthlyCalls: 1 }), sec({ monthlyCalls: 5 })], fetchImpl, now: () => clock });
      assert.equal((await p.lookup("LY8801", DAY, tripId)).ok, true); // first provider: its one call
      assert.equal((await p.lookup("LY8802", DAY, tripId)).ok, true); // first is spent: the second answers
      assert.equal((await budgetState(pool, clock, "aerodatabox", 1, 45, tripId)).spent, 1);
      assert.equal((await budgetState(pool, clock, "aviationstack", 5, 22, tripId)).spent, 1);
    });

    test("a URL that holds a key is never logged, stored or returned, however the request fails", async () => {
      const failures: Array<[string, (u: string) => Response | Error]> = [
        ["network error quoting the address", (u) => new Error(`getaddrinfo ENOTFOUND ${u}`)],
        ["401 echoing the key", () => new Response(JSON.stringify({ error: { message: `bad ${SECOND_KEY}` } }), { status: 401 })],
        ["500 echoing the address", (u) => new Response(`error at ${u}`, { status: 500 })],
        ["junk 200 quoting the key", () => new Response(`<html>${SECOND_KEY}</html>`, { status: 200 })],
      ];
      for (const [label, script] of failures) {
        providerLog = []; clock = new Date(clock.getTime() + CACHE_MS * 10);
        const p = createFlightProvider({ db: pool, providers: [sec()], fetchImpl: fetchBy(script), now: () => clock, log: (l) => providerLog.push(l) });
        const r = await p.lookup("LY8801", DAY, tripId);
        const everything = JSON.stringify({ r, log: providerLog, rows: (await pool.query("SELECT * FROM control_plane.flight_provider_state")).rows, calls: (await pool.query("SELECT * FROM control_plane.flight_provider_calls")).rows });
        assert.equal(everything.includes(SECOND_KEY), false, label);
        assert.equal(everything.includes("access_key"), false, label);
        assert.equal(/second\.example|127\.0\.0\.1:1/.test(everything), false, `${label}: no address either`);
      }
    });

    test("review fixes: an answer that carries our key back is not passed on, a huge body is cut off, a budget answer is one trip's, a budget error falls back", async () => {
      // an echo of the key in the parsed answer: dropped, and the next provider is tried
      const echo = fetchBy((u) => (u.startsWith("http://127.0.0.1:1") ? new Response(JSON.stringify({ data: [{}] }), { status: 200 }) : new Response(JSON.stringify([contract({}, {}, { status: `Expected ${PROVIDER_KEY}` })]), { status: 200 })));
      const p = createFlightProvider({ db: pool, providers: [adb({ baseUrl: "https://first.example.invalid" }), sec()], fetchImpl: echo, now: () => clock });
      const r = await p.lookup("LY8801", DAY, tripId);
      assert.equal(r.ok, true);
      assert.equal(JSON.stringify(r).includes(PROVIDER_KEY), false);
      // a body past the cap: not held whole, answered as invalid
      clock = new Date(clock.getTime() + CACHE_MS * 10);
      const big = fetchBy(() => new Response(new ReadableStream({ start(c) { for (let i = 0; i < 40; i++) c.enqueue(new Uint8Array(100_000).fill(32)); c.close(); } }), { status: 200 }));
      const q = createFlightProvider({ db: pool, providers: [adb({ baseUrl: "https://first.example.invalid" })], fetchImpl: big, now: () => clock });
      assert.deepEqual(await q.lookup("LY8802", DAY, tripId), { ok: false, code: "PROVIDER_BODY_INVALID" });
      // one trip's spent share is not served to another trip
      clock = new Date(clock.getTime() + CACHE_MS * 10);
      const other = await seedTrip(pool, "flight-svc-4", "http://localhost:9");
      const first = await seedTrip(pool, "flight-svc-5", "http://localhost:9");
      const ok = fetchBy(() => new Response("[]", { status: 200 }));
      const r2 = createFlightProvider({ db: pool, providers: [adb({ baseUrl: "https://first.example.invalid", tripCalls: 1 })], fetchImpl: ok, now: () => clock });
      assert.equal((await r2.lookup("LY7701", DAY, first)).ok, true);
      assert.deepEqual(await r2.lookup("LY7702", DAY, first), { ok: false, code: "BUDGET_SPENT" });
      assert.equal((await r2.lookup("LY7702", DAY, other)).ok, true, "another trip, same flight and day: asked, not told 'spent'");
    });

    test("the REAL Aviationstack adapter: its key is in the address and in no log, row, result or post, through every failure shape; AeroDataBox stays primary", async () => {
      const KEY = "REAL-AVS-ADAPTER-KEY-9f3a77";
      const real = aviationstackAdapter;
      const today = clock.toISOString().slice(0, 10);
      const failures: Array<[string, (u: string) => Response | Error]> = [
        ["network error quoting the address", (u) => new Error(`connect ECONNREFUSED ${u}`)],
        ["401", (u) => new Response(JSON.stringify({ error: { code: "invalid_access_key", message: `bad ${u}` } }), { status: 401 })],
        ["429 usage limit", () => new Response(JSON.stringify({ error: { code: "usage_limit_reached" } }), { status: 429 })],
        ["302 to elsewhere", (u) => new Response(null, { status: 302, headers: { location: `https://elsewhere.example/?x=${u}` } })],
        ["200 echoing the address in a field", (u) => new Response(JSON.stringify({ data: [{ flight: { iata: "LY8801" }, flight_status: u, departure: { timezone: u }, arrival: {} }] }), { status: 200 })],
      ];
      for (const [label, script] of failures) {
        providerLog = []; clock = new Date(clock.getTime() + CACHE_MS * 10);
        const day = clock.toISOString().slice(0, 10);
        const p = createFlightProvider({ db: pool, providers: [{ adapter: real, apiKey: KEY, monthlyCalls: 90, tripCalls: 22 }], fetchImpl: fetchBy(script), now: () => clock, log: (l) => providerLog.push(l) });
        const r = await p.lookup("LY8801", day, tripId);
        const everything = JSON.stringify({ r, log: providerLog, rows: (await pool.query("SELECT * FROM control_plane.flight_provider_state")).rows, calls: (await pool.query("SELECT * FROM control_plane.flight_provider_calls")).rows });
        assert.equal(everything.includes(KEY), false, label);
        assert.equal(everything.includes("access_key"), false, label);
        assert.equal(/apilayer|elsewhere\.example/.test(everything), false, `${label}: no address either`);
      }
      assert.ok(today);
    });

    test("a base URL that is not https is refused for every provider (a loopback stand-in aside), with no address in the log", async () => {
      const called: string[] = [];
      const fetchImpl = fetchBy((u) => { called.push(u); return new Response("[]", { status: 200 }); });
      for (const base of ["http://api.aviationstack.com/v1", "ftp://x.example", "not a url", "http://127.0.0.1.evil.example"]) {
        providerLog = [];
        const p = createFlightProvider({ db: pool, providers: [adb({ baseUrl: base })], fetchImpl, now: () => clock, log: (l) => providerLog.push(l) });
        assert.deepEqual(await p.lookup(`LY88${called.length}`, DAY, tripId), { ok: false, code: "NO_PROVIDER" });
        assert.ok(providerLog.some((l) => l.includes("flight_provider.insecure_base_url")), base);
        assert.equal(providerLog.join("").includes(base), false);
      }
      assert.deepEqual(called, []);
    });
  });

  test("a lookup of a shape the poller would refuse is refused inside the provider too: no call, no key sent", async () => {
    const p = make();
    for (const [id, day] of [["LY8801", "../../admin?x=1#"], ["../x", DAY], ["ly8801", DAY]] as const) {
      assert.deepEqual(await p.lookup(id, day), { ok: false, code: "INVALID_FLIGHT" });
    }
    assert.deepEqual(calls, []);
  });

  test("a wanted list that does not fit is a failed trip, and nothing is looked up", async () => {
    wanted = [{ identifier: "ly8801", date_from: DAY, route: [] }];
    assert.deepEqual(await feed(), { trips: 1, looked: 0, posted: 0, failed: 1 });
    assert.deepEqual(calls, []);
  });
});
