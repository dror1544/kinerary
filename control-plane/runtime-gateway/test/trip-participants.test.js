// The trip's own traveller list through the gateway (docs/specs/sprint-9/x-dashboard-people-and-status.md, P2, AC-P7).
//
//   GET /internal/t/<trip>/participants   { "participants": [ { username, name, role, family, telegramLinked, lastLoginAt } ] } or 404
//
// Shaped like hero-source: the caller proves itself with RUNTIME_EXCHANGE_KEY, the trip is reached with the key its route says it holds,
// a redirect is never followed, a refused caller reaches no trip, the body is capped, and the gateway builds its OWN JSON from a closed
// list of six fields, one validated value at a time: nothing the trip sent as another field, header or status text is forwarded. The same
// path with POST is the existing binding route and is unchanged (gateway.test.js).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHmac } from "node:crypto";

const MASTER = "test-master-do-not-use-0001";
const TRIP = "trip_participantstrip1";
const EXCHANGE = "exchange-key";
const LEGACY = "legacy-key-do-not-use";
const PORTAL = "https://app.example.test";
const SUFFIX = "trips.example.test";

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`)));
const close = (server) => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); });
const derive = (tripId) => createHmac("sha256", MASTER).update(`kinerary-trip-exchange:v1:${tripId}`).digest("hex");

const ROW = { username: "dana", name: "Dana Levi", role: "organizer", family: "family-a", telegramLinked: true, lastLoginAt: "2026-12-04T09:30:00.123Z" };
const ROW2 = { username: "noa", name: "Noa", role: "member", family: null, telegramLinked: false, lastLoginAt: null };
const GOOD = { participants: [ROW, ROW2] };

let answer;
const seen = [];
let tripServer, tripOrigin, controlPlane, controlPlaneOrigin, gateway, gatewayOrigin;

const trip = (body, status = 200, headers = { "content-type": "application/json" }) => { answer = { status, headers, body: typeof body === "string" ? body : JSON.stringify(body) }; seen.length = 0; };

before(async () => {
  trip(GOOD);
  tripServer = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, key: req.headers["x-api-key"], tripId: req.headers["x-control-plane-trip-id"], cookie: req.headers.cookie });
    if (req.headers["x-api-key"] !== derive(TRIP)) { res.writeHead(401, { "content-type": "application/json" }); return res.end('{"error":"AUTHENTICATION_REQUIRED"}'); }
    res.writeHead(answer.status, answer.headers);
    res.end(answer.body);
  });
  tripOrigin = await listen(tripServer);
  controlPlane = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.headers["x-api-key"] !== EXCHANGE) { res.statusCode = 401; return res.end("{}"); }
    const route = req.url.match(/^\/internal\/runtime-routes\/([^/]+)$/);
    if (route && decodeURIComponent(route[1]) === TRIP) return res.end(JSON.stringify({ routeRef: "route_abcdefgh", upstreamOrigin: tripOrigin, upstreamBasePath: "", tripKey: "derived" }));
    const byHost = req.url.match(/^\/internal\/runtime-routes\/by-host\/([^/]+)$/);
    if (byHost && decodeURIComponent(byHost[1]) === `alpha.${SUFFIX}`) return res.end(JSON.stringify({ tripId: TRIP, routeRef: "route_abcdefgh", upstreamOrigin: tripOrigin }));
    res.statusCode = 404; res.end("{}");
  });
  controlPlaneOrigin = await listen(controlPlane);
  const env = {
    NODE_ENV: "test", CONTROL_PLANE_INTERNAL_ORIGIN: controlPlaneOrigin, RUNTIME_EXCHANGE_KEY: EXCHANGE,
    RUNTIME_COOKIE_SECRET: "cookie-secret-at-least-random", PORTAL_ORIGIN: PORTAL, RUNTIME_ORIGIN: "https://runtime.example.test",
    RUNTIME_UPSTREAM_TIMEOUT_MS: "1000", RUNTIME_TRIP_KEY_MASTER: MASTER, RUNTIME_LEGACY_TRIP_KEY: LEGACY, TRIP_HOST_SUFFIX: SUFFIX,
  };
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  const mod = await import(`../server.js?tripparticipants=${Math.random()}`);
  gateway = mod.createRuntimeGateway();
  gatewayOrigin = await listen(gateway);
});
after(async () => { await Promise.all([close(gateway), close(controlPlane), close(tripServer)]); });

const ask = (tripId = TRIP, key = EXCHANGE) => fetch(`${gatewayOrigin}/internal/t/${tripId}/participants`, { headers: key === null ? {} : { "x-api-key": key } });

test("the list is fetched from THAT trip with its key and the trip id header, and comes back as the gateway's own JSON", async () => {
  trip({ ...GOOD, secret: "internal-detail" }, 200, { "content-type": "application/json", "x-powered-by": "express", "set-cookie": "a=b", "x-secret": "internal-detail" });
  const response = await ask();
  const text = await response.text();
  console.log(`EVIDENCE gateway participants, good answer: HTTP ${response.status} body=${text}`);
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(text), GOOD, "the six fields of each person and nothing else");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-powered-by"), null);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(response.headers.get("x-secret"), null);
  assert.equal(seen.length, 1);
  assert.deepEqual([seen[0].method, seen[0].url, seen[0].key, seen[0].tripId], ["GET", "/api/internal/control-plane/participants", derive(TRIP), TRIP]);
  assert.notEqual(seen[0].key, EXCHANGE, "the control-plane key is never sent to a trip");
});

test("a field a trip adds to a person is dropped, not passed on", async () => {
  trip({ participants: [{ ...ROW, telegram_id: "7700112233", pin: "4242", age: 9, needs: ["x"] }] });
  const response = await ask();
  const text = await response.text();
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(text), { participants: [ROW] });
  for (const planted of ["7700112233", "4242", "needs"]) assert.ok(!text.includes(planted), planted);
});

test("a wrong, absent or trip-held caller key is 401 and NO request reaches the trip; a malformed trip id is 404", async () => {
  trip(GOOD);
  for (const wrong of [derive(TRIP), LEGACY, MASTER, "", "nope", null]) {
    const response = await ask(TRIP, wrong);
    const text = await response.text();
    assert.equal(response.status, 401);
    assert.deepEqual(JSON.parse(text), { error: "AUTHENTICATION_REQUIRED" });
  }
  assert.deepEqual(seen, []);
  assert.equal((await ask("not-a-trip")).status, 404);
  assert.deepEqual(seen, []);
});

test("an older site without the route is 404 and says nothing about the trip", async () => {
  trip('{"error":"NOT_FOUND","detail":"SECRETPATH"}', 404);
  const response = await ask();
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "NOT_FOUND" });
});

test("a trip error is 502 with no detail from the trip in the body, and a redirect is never followed", async () => {
  trip("stack trace at /srv/trip/server.js:12 SECRETPATH", 500, { "content-type": "text/plain" });
  const down = await ask();
  const text = await down.text();
  assert.equal(down.status, 502);
  assert.deepEqual(JSON.parse(text), { error: "UPSTREAM_ERROR" });
  assert.ok(!text.includes("SECRETPATH"));
  trip("", 302, { location: "http://127.0.0.1:9/elsewhere" });
  const redirect = await ask();
  assert.equal(redirect.status, 502);
  assert.deepEqual(await redirect.json(), { error: "UPSTREAM_REDIRECT" });
  assert.equal(seen.length, 1, "the redirect target was never requested");
});

test("an answer that is not the closed shape is 502, never repaired and never partly passed on", async () => {
  const rows = (...r) => ({ participants: r });
  for (const [label, body, headers] of [
    ["html", "<script>alert(1)</script>", { "content-type": "text/html" }],
    ["json under a wrong type", JSON.stringify(GOOD), { "content-type": "text/plain" }],
    ["not json", "nope", { "content-type": "application/json" }],
    ["no participants", "{}", { "content-type": "application/json" }],
    ["participants not a list", JSON.stringify({ participants: { a: 1 } }), { "content-type": "application/json" }],
    ["a person that is not an object", JSON.stringify(rows("dana")), { "content-type": "application/json" }],
    ["a bad username", JSON.stringify(rows({ ...ROW, username: "Dana Levi" })), { "content-type": "application/json" }],
    ["a role that is neither", JSON.stringify(rows({ ...ROW, role: "owner" })), { "content-type": "application/json" }],
    ["a name that is not a string", JSON.stringify(rows({ ...ROW, name: 7 })), { "content-type": "application/json" }],
    ["an empty name", JSON.stringify(rows({ ...ROW, name: "" })), { "content-type": "application/json" }],
    ["a name past 120 characters", JSON.stringify(rows({ ...ROW, name: "n".repeat(121) })), { "content-type": "application/json" }],
    ["a family that is a number", JSON.stringify(rows({ ...ROW, family: 3 })), { "content-type": "application/json" }],
    ["telegramLinked as a string", JSON.stringify(rows({ ...ROW, telegramLinked: "yes" })), { "content-type": "application/json" }],
    ["a login time that is not an ISO time", JSON.stringify(rows({ ...ROW, lastLoginAt: "yesterday" })), { "content-type": "application/json" }],
    ["a missing field", JSON.stringify(rows({ username: "dana", name: "Dana", role: "member", family: null, telegramLinked: false })), { "content-type": "application/json" }],
    ["the same username twice", JSON.stringify(rows(ROW, ROW)), { "content-type": "application/json" }],
    ["more than 500 people", JSON.stringify({ participants: Array.from({ length: 501 }, (_, i) => ({ ...ROW, username: `p${i}` })) }), { "content-type": "application/json" }],
    ["a body past the cap", JSON.stringify({ participants: [], pad: "x".repeat(300_000) }), { "content-type": "application/json" }],
  ]) {
    trip(body, 200, headers);
    const response = await ask();
    const text = await response.text();
    assert.equal(response.status, 502, label);
    assert.deepEqual(JSON.parse(text), { error: "UPSTREAM_ERROR" }, label);
    assert.ok(!text.includes("Dana"), label);
  }
});

test("an empty roster is a valid answer (200, an empty list), not an error", async () => {
  trip({ participants: [] });
  const response = await ask();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { participants: [] });
});

test("only GET reads the list: no other verb (PUT, DELETE) reaches the trip", async () => {
  trip(GOOD);
  const put = await fetch(`${gatewayOrigin}/internal/t/${TRIP}/participants`, { method: "PUT", headers: { "x-api-key": EXCHANGE } });
  assert.equal(put.status, 404);
  assert.deepEqual(seen, []);
});

// x-telegram-identity-link G3: `nameEn` is kept only when the site sent the key (a string or null), and is how the control plane knows the
// site has the self-link routes. An old site omits it; a malformed one makes the whole answer a 502, like any other field.
test("nameEn: a string or null is kept as sent, an absent key stays absent, a malformed one is a 502", async () => {
  trip({ participants: [{ ...ROW, nameEn: "Dana" }, { ...ROW2, nameEn: null }] });
  const kept = await (await ask()).json();
  assert.deepEqual(kept.participants.map((p) => p.nameEn), ["Dana", null]);
  trip({ participants: [ROW, ROW2] });
  const absent = await (await ask()).json();
  assert.ok(absent.participants.every((p) => !("nameEn" in p)), "an older site's rows stay without the key");
  for (const bad of [7, "", "  ", "n".repeat(121), "a\u0000b", {}, []]) {
    trip({ participants: [{ ...ROW, nameEn: bad }] });
    const response = await ask();
    assert.equal(response.status, 502, JSON.stringify(bad));
  }
});

test("the list is not reachable through the browser's path /t/<trip>/…, with or without a cookie, nor on a trip host", async () => {
  trip(GOOD);
  for (const path of [`/t/${TRIP}/api/internal/control-plane/participants`, `/t/${TRIP}/internal/t/${TRIP}/participants`, `/t/${TRIP}/api/%69nternal/control-plane/participants`]) {
    const response = await fetch(`${gatewayOrigin}${path}`, { headers: { cookie: "kinerary_trip=forged", "x-api-key": EXCHANGE } });
    assert.ok([401, 404].includes(response.status), `${path}: ${response.status}`);
    assert.ok(!(await response.text()).includes("Dana"));
  }
  // Host mode: the gateway's own routes are not served on a trip's host. The path goes to the trip (as any path does) or is refused,
  // but the gateway never answers it with the roster, and the exchange key is never sent upstream.
  for (const path of ["/internal/t/" + TRIP + "/participants", "/api/internal/control-plane/participants"]) {
    const response = await new Promise((resolve, reject) => {
      const request = http.request(gatewayOrigin, { path, method: "GET", headers: { host: `alpha.${SUFFIX}` } }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString() }));
      });
      request.on("error", reject);
      request.end();
    });
    assert.ok(!response.text.includes("Dana"), `${path} on a trip host served the roster`);
    assert.ok(!response.text.includes('"participants"'), `${path} on a trip host served the roster`);
  }
  assert.ok(!seen.some((s) => s.url === "/api/internal/control-plane/participants"), "the trip's internal route was never asked on behalf of a browser");
});
