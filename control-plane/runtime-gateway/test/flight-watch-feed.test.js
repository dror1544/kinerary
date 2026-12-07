// The shared flight service through the gateway (docs/specs/sprint-9/x-flight-status-service.md): the control plane asks a trip
// which flights it wants looked up (GET .../flight-watch/wanted) and posts what the provider said (POST .../observations).
// The body sent to the site is built here from the path's trip id and a closed set of fields; the trip is read with ITS OWN key.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHmac } from "node:crypto";

const MASTER = "test-master-do-not-use-0001";
const TRIP = "trip_derivedderivedderived";
const EXCHANGE = "exchange-key";
const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`)));
const close = (server) => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); });
const derive = (tripId) => createHmac("sha256", MASTER).update(`kinerary-trip-exchange:v1:${tripId}`).digest("hex");

const seen = [];
let site, siteOrigin, controlPlane, gateway, gatewayOrigin;
before(async () => {
  site = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, key: req.headers["x-api-key"], tripId: req.headers["x-control-plane-trip-id"], body: raw ? JSON.parse(raw) : null });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.method === "GET" ? { flights: [] } : { ok: true, recorded: true }));
    });
  });
  siteOrigin = await listen(site);
  controlPlane = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    const m = req.url.match(/^\/internal\/runtime-routes\/([^/]+)$/);
    if (req.headers["x-api-key"] === EXCHANGE && m && decodeURIComponent(m[1]) === TRIP) return res.end(JSON.stringify({ routeRef: "route_abcdefgh", upstreamOrigin: siteOrigin, upstreamBasePath: "", tripKey: "derived" }));
    res.statusCode = 404; res.end("{}");
  });
  const cpOrigin = await listen(controlPlane);
  const env = { NODE_ENV: "test", CONTROL_PLANE_INTERNAL_ORIGIN: cpOrigin, RUNTIME_EXCHANGE_KEY: EXCHANGE, RUNTIME_COOKIE_SECRET: "cookie-secret-at-least-random",
    PORTAL_ORIGIN: "https://app.example.test", RUNTIME_ORIGIN: "https://runtime.example.test", RUNTIME_UPSTREAM_TIMEOUT_MS: "1000", RUNTIME_TRIP_KEY_MASTER: MASTER };
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  delete process.env.RUNTIME_LEGACY_TRIP_KEY;
  const mod = await import(`../server.js?flightfeed=${Math.random()}`);
  gateway = mod.createRuntimeGateway();
  gatewayOrigin = await listen(gateway);
});
after(async () => { await Promise.all([close(gateway), close(controlPlane), close(site)]); });

const wanted = (key = EXCHANGE) => fetch(`${gatewayOrigin}/internal/t/${TRIP}/flight-watch/wanted`, { headers: key === null ? {} : { "x-api-key": key } });
const post = (body, key = EXCHANGE) => fetch(`${gatewayOrigin}/internal/t/${TRIP}/flight-watch/observations`, { method: "POST", headers: { "content-type": "application/json", ...(key === null ? {} : { "x-api-key": key }) }, body: JSON.stringify(body) });
const good = { identifier: "LY8801", date_from: "2026-12-02", flights: [{ status: "Expected" }] };

test("wanted is read with the trip's own key and passed through", async () => {
  seen.length = 0;
  const r = await wanted();
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { flights: [] });
  assert.deepEqual(seen.map((s) => [s.method, s.url, s.key, s.tripId]), [["GET", "/api/internal/control-plane/flight-watch/wanted", derive(TRIP), TRIP]]);
});

test("observations: the body the site gets is built from the path's trip id and a closed set of fields", async () => {
  seen.length = 0;
  const r = await post({ ...good, tripId: "trip_someoneelseelse", evil: "x", flights: [{ status: "Expected" }] });
  assert.equal(r.status, 200);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].body, { tripId: TRIP, identifier: "LY8801", date_from: "2026-12-02", flights: [{ status: "Expected" }] });
  assert.equal(seen[0].key, derive(TRIP));
});

test("a wrong or absent caller key is 401 and nothing reaches the trip", async () => {
  seen.length = 0;
  for (const key of ["nope", derive(TRIP), null]) {
    assert.equal((await wanted(key)).status, 401);
    assert.equal((await post(good, key)).status, 401);
  }
  assert.deepEqual(seen, []);
});

test("a body that does not fit is 400 and nothing reaches the trip", async () => {
  seen.length = 0;
  for (const bad of [{ ...good, identifier: "ly8801" }, { ...good, date_from: "2026-12-2" }, { ...good, flights: "x" }, { ...good, flights: Array(11).fill({}) }, { ...good, flights: [[1]] }, { ...good, error: "bad code!" }, [], null]) {
    assert.equal((await post(bad)).status, 400, JSON.stringify(bad)?.slice(0, 40));
  }
  assert.deepEqual(seen, []);
});

test("an error code alone is forwarded as one", async () => {
  seen.length = 0;
  assert.equal((await post({ identifier: "LY8801", date_from: "2026-12-02", error: "BUDGET_SPENT" })).status, 200);
  assert.deepEqual(seen[0].body, { tripId: TRIP, identifier: "LY8801", date_from: "2026-12-02", flights: [], error: "BUDGET_SPENT" });
});

test("the wrong method is not a route", async () => {
  assert.notEqual((await fetch(`${gatewayOrigin}/internal/t/${TRIP}/flight-watch/observations`, { headers: { "x-api-key": EXCHANGE } })).status, 200);
});
