// The trip's hero photo through the gateway (docs/specs/sprint-9/x-dashboard-user-pages.md, S2).
//
//   GET /internal/t/<trip>/hero   the site's current hero, as image bytes
//
// Shaped like photo-settings: the caller proves itself with RUNTIME_EXCHANGE_KEY, the trip is reached with the key its route says it
// holds, a redirect is never followed, and a refused caller reaches no trip. What is different is the answer: it is bytes, so it is
// checked (an image type from the four the dashboard shows, a size cap, the focal point as numbers) and the gateway builds its own
// headers; nothing the trip sent is forwarded as it came. Image bytes are built in memory (hard rule 3).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHmac } from "node:crypto";

const MASTER = "test-master-do-not-use-0001";
const TRIP_OK = "trip_herookherookhero";
const TRIP_REDIRECT = "trip_heroredirect01";
const TRIP_HTML = "trip_herohtmlhtml01";
const TRIP_BIG = "trip_herobigbigbig01";
const TRIP_NONE = "trip_heronone0000001";
const TRIP_DOWN = "trip_herodown0000001";
const TRIP_LIES = "trip_herolieslies001";
const EXCHANGE = "exchange-key";
const LEGACY = "legacy-key-do-not-use";
const PORTAL = "https://app.example.test";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGPg62/7DwAD9QIjIm2vNAAAAABJRU5ErkJggg==", "base64");

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`)));
const close = (server) => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); });
const derive = (tripId) => createHmac("sha256", MASTER).update(`kinerary-trip-exchange:v1:${tripId}`).digest("hex");

function fakeTrip(id, behaviour) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, key: req.headers["x-api-key"], tripId: req.headers["x-control-plane-trip-id"] });
    if (req.headers["x-api-key"] !== derive(id)) { res.writeHead(401, { "content-type": "application/json" }); return res.end('{"error":"AUTHENTICATION_REQUIRED"}'); }
    if (behaviour === "redirect") { res.writeHead(302, { location: "http://127.0.0.1:9/elsewhere" }); return res.end(); }
    if (behaviour === "none") { res.writeHead(404, { "content-type": "application/json" }); return res.end('{"error":"NOT_FOUND"}'); }
    if (behaviour === "down") { res.writeHead(500, { "content-type": "text/plain" }); return res.end("stack trace at /srv/trip/server.js:12 SECRETPATH"); }
    if (behaviour === "html") { res.writeHead(200, { "content-type": "text/html" }); return res.end("<script>alert(1)</script>"); }
    if (behaviour === "big") { res.writeHead(200, { "content-type": "image/png", "x-hero-focal-x": "0.5", "x-hero-focal-y": "0.5" }); return res.end(Buffer.alloc(8 * 1024 * 1024 + 1, 1)); }
    if (behaviour === "lies") {
      // A trip that sets headers of its own: none of them may reach the caller; a focal point that is not a number is dropped.
      res.writeHead(200, { "content-type": "image/png", "set-cookie": "a=b", "x-secret": "internal-detail", "x-hero-focal-x": "evil", "x-hero-focal-y": "9" });
      return res.end(PNG);
    }
    res.writeHead(200, { "content-type": "image/png", "x-hero-focal-x": "0.25", "x-hero-focal-y": "0.75", "x-powered-by": "express" });
    res.end(PNG);
  });
  return { server, seen };
}

let controlPlane, controlPlaneOrigin;
const trips = {};
const gateways = [];

before(async () => {
  for (const [id, behaviour] of [[TRIP_OK, "ok"], [TRIP_REDIRECT, "redirect"], [TRIP_HTML, "html"], [TRIP_BIG, "big"], [TRIP_NONE, "none"], [TRIP_DOWN, "down"], [TRIP_LIES, "lies"]]) {
    const trip = fakeTrip(id, behaviour);
    trips[id] = { seen: trip.seen, server: trip.server, origin: await listen(trip.server) };
  }
  controlPlane = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.headers["x-api-key"] !== EXCHANGE) { res.statusCode = 401; return res.end("{}"); }
    const route = req.url.match(/^\/internal\/runtime-routes\/([^/]+)$/);
    const id = route && decodeURIComponent(route[1]);
    if (id && trips[id]) return res.end(JSON.stringify({ routeRef: "route_abcdefgh", upstreamOrigin: trips[id].origin, upstreamBasePath: "", tripKey: "derived" }));
    res.statusCode = 404; res.end("{}");
  });
  controlPlaneOrigin = await listen(controlPlane);
});
after(async () => { await Promise.all([...gateways.map(close), close(controlPlane), ...Object.values(trips).map((t) => close(t.server))]); });

async function startGateway() {
  const env = {
    NODE_ENV: "test", CONTROL_PLANE_INTERNAL_ORIGIN: controlPlaneOrigin, RUNTIME_EXCHANGE_KEY: EXCHANGE,
    RUNTIME_COOKIE_SECRET: "cookie-secret-at-least-random", PORTAL_ORIGIN: PORTAL, RUNTIME_ORIGIN: "https://runtime.example.test",
    RUNTIME_UPSTREAM_TIMEOUT_MS: "1000", RUNTIME_TRIP_KEY_MASTER: MASTER, RUNTIME_LEGACY_TRIP_KEY: LEGACY,
  };
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  const mod = await import(`../server.js?triphero=${Math.random()}`);
  const server = mod.createRuntimeGateway();
  const origin = await listen(server);
  gateways.push(server);
  return { origin };
}
const reset = () => { for (const t of Object.values(trips)) t.seen.length = 0; };
const hero = (gw, tripId, { key = EXCHANGE } = {}) => fetch(`${gw.origin}/internal/t/${tripId}/hero`, { headers: key === null ? {} : { "x-api-key": key } });

test("the hero is fetched with THAT trip's key and the trip id header, and its bytes come back whole with gateway-built headers", async () => {
  const gw = await startGateway();
  reset();
  const response = await hero(gw, TRIP_OK);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/png");
  assert.equal(response.headers.get("x-hero-focal-x"), "0.25");
  assert.equal(response.headers.get("x-hero-focal-y"), "0.75");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("x-powered-by"), null, "a header the trip chose is not forwarded");
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), PNG);
  const [seen] = trips[TRIP_OK].seen;
  assert.deepEqual([seen.method, seen.url, seen.key, seen.tripId], ["GET", "/api/internal/control-plane/hero", derive(TRIP_OK), TRIP_OK]);
  assert.notEqual(seen.key, EXCHANGE, "the control-plane key is never sent to a trip");
});

test("a wrong, absent or trip-held caller key is 401 and NO request reaches the trip", async () => {
  const gw = await startGateway();
  reset();
  for (const wrong of [derive(TRIP_OK), LEGACY, MASTER, "", "nope", null]) {
    const response = await hero(gw, TRIP_OK, { key: wrong });
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "AUTHENTICATION_REQUIRED" });
  }
  assert.deepEqual(trips[TRIP_OK].seen, []);
  assert.equal((await hero(gw, "not-a-trip")).status, 404);
});

test("a trip with no hero (or an older site without the route) is 404 and says nothing about the trip", async () => {
  const gw = await startGateway();
  const response = await hero(gw, TRIP_NONE);
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "NOT_FOUND" });
});

test("a trip error is 502 with no detail from the trip in the body", async () => {
  const gw = await startGateway();
  const response = await hero(gw, TRIP_DOWN);
  const text = await response.text();
  assert.equal(response.status, 502);
  assert.deepEqual(JSON.parse(text), { error: "UPSTREAM_ERROR" });
  assert.ok(!text.includes("SECRETPATH") && !text.includes("stack"));
});

test("a redirect from the trip is never followed: 502", async () => {
  const gw = await startGateway();
  const response = await hero(gw, TRIP_REDIRECT);
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: "UPSTREAM_REDIRECT" });
});

test("an answer that is not one of the four image types is 502 and its body is not passed on", async () => {
  const gw = await startGateway();
  const response = await hero(gw, TRIP_HTML);
  const text = await response.text();
  assert.equal(response.status, 502);
  assert.ok(!text.includes("alert"));
});

test("a body past 8 MB is 502, not truncated and not passed on", async () => {
  const gw = await startGateway();
  const response = await hero(gw, TRIP_BIG);
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: "UPSTREAM_BODY_TOO_LARGE" });
});

test("headers the trip chose are not forwarded, and a focal point that is not a number in 0..1 is dropped", async () => {
  const gw = await startGateway();
  const response = await hero(gw, TRIP_LIES);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(response.headers.get("x-secret"), null);
  assert.equal(response.headers.get("x-hero-focal-x"), null);
  assert.equal(response.headers.get("x-hero-focal-y"), null);
});
