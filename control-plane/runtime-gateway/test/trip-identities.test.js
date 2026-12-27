// The control plane's identity record, mirrored to the trip site through the gateway
// (single-message-identity project, PR 5; spec section 5).
//
//   PUT /internal/t/<trip>/identities  { identities: [ { channel, senderKey, username, state, firstSeen, lastSeen, lastPhotoAt, decidedBy } ] }
//
// Shaped like the Telegram and WhatsApp identity routes: the caller proves itself with RUNTIME_EXCHANGE_KEY, the trip is reached with the key its
// route says it holds, a redirect is never followed, the request is rebuilt from a closed set of validated fields and the ANSWER is the gateway's
// own two counts. A sender key is a raw channel id: it is in no answer.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHmac } from "node:crypto";

const MASTER = "test-master-do-not-use-0001";
const TRIP = "trip_identities01";
const EXCHANGE = "exchange-key";
const LEGACY = "legacy-key-do-not-use";
const PORTAL = "https://app.example.test";
const SUFFIX = "trips.example.test";
const WA = `wa_${"a1".repeat(16)}`;
const WEB = `webu_${"b2".repeat(16)}`;
const TG = "100200300";

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`)));
const close = (server) => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); });
const derive = (tripId) => createHmac("sha256", MASTER).update(`kinerary-trip-exchange:v1:${tripId}`).digest("hex");

let answer;
const seen = [];
let tripServer, tripOrigin, controlPlane, controlPlaneOrigin, gateway, gatewayOrigin;
const trip = (body, status = 200, headers = { "content-type": "application/json" }) => { answer = { status, headers, body: typeof body === "string" ? body : JSON.stringify(body) }; seen.length = 0; };

before(async () => {
  trip({ ok: true });
  tripServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.push({ method: req.method, url: req.url, key: req.headers["x-api-key"], tripHeader: req.headers["x-control-plane-trip-id"], body: Buffer.concat(chunks).toString() });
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
  const mod = await import(`../server.js?tripidentities=${Math.random()}`);
  gateway = mod.createRuntimeGateway();
  gatewayOrigin = await listen(gateway);
});
after(async () => { await Promise.all([close(gateway), close(controlPlane), close(tripServer)]); });

const send = (method, path, body, key = EXCHANGE, extra = {}) => fetch(`${gatewayOrigin}${path}`, {
  method, headers: { "content-type": "application/json", ...(key === null ? {} : { "x-api-key": key }) },
  ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }), ...extra,
});


const put = (body, tripId = TRIP, key = EXCHANGE) => send("PUT", `/internal/t/${tripId}/identities`, body, key);
const id = (over = {}) => ({ channel: "whatsapp", senderKey: WA, username: "dana", state: "seen", firstSeen: "2026-12-01T10:00:00.000Z", lastSeen: "2026-12-05T10:00:00.000Z", lastPhotoAt: null, decidedBy: "organizer", ...over });

test("PUT reaches THAT trip's site with a body built here (the path's trip id, the closed fields) and the trip's own key; the answer is two counts and nothing else", async () => {
  trip({ ok: true, stored: 3, refused: 1, secret: "internal-detail" }, 200, { "content-type": "application/json", "set-cookie": "a=b" });
  const rows = [id(), id({ channel: "web", senderKey: WEB, decidedBy: "system", username: "gil" }), id({ channel: "telegram", senderKey: TG, username: null, decidedBy: null, lastPhotoAt: "2026-12-05T11:00:00Z" })];
  const response = await put({ identities: rows, tripId: TRIP });
  const text = await response.text();
  console.log(`EVIDENCE gateway PUT identities, good answer: HTTP ${response.status} body=${text}`);
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(text), { ok: true, stored: 3, refused: 1 });
  for (const secret of [WA, WEB, TG, "dana", "internal-detail"]) assert.ok(!text.includes(secret), "no sender key, name or site detail in the answer");
  assert.equal(response.headers.get("set-cookie"), null);
  assert.deepEqual([seen[0].method, seen[0].url, seen[0].key], ["PUT", "/api/internal/control-plane/identities", derive(TRIP)]);
  assert.notEqual(seen[0].key, EXCHANGE, "the control-plane key is never sent to a trip");
  assert.deepEqual(JSON.parse(seen[0].body), { tripId: TRIP, identities: rows });
  trip({ ok: true, stored: 0, refused: 0 });
  assert.deepEqual(await (await put({ identities: [] })).json(), { ok: true, stored: 0, refused: 0 }, "an empty set is a valid replace");
});

test("a count the site could not have meant, or a 200 that does not say ok, is a 502 (nothing is passed on)", async () => {
  for (const answer of [{ ok: true, stored: -1, refused: 0 }, { ok: true, stored: 501, refused: 0 }, { ok: true, stored: "3", refused: 0 }, { ok: true, stored: 1 }, { ok: false, stored: 0, refused: 0 }]) {
    trip(answer);
    assert.equal((await put({ identities: [id()] })).status, 502, JSON.stringify(answer));
  }
});

test("invalid input is 400 here and never reaches the trip: another field in the body or a row, a row with a missing field, a bad shape, a duplicate, a trip id that is not the path's, more than 500 rows", async () => {
  trip({ ok: true, stored: 0, refused: 0 });
  const bad = [
    { identities: [id()], extra: 1 }, { identities: [{ ...id(), extra: 1 }] }, { identities: [{ ...id(), phone: "x" }] },
    { identities: [(({ decidedBy, ...rest }) => rest)(id())] },
    { identities: [id({ channel: "email" })] }, { identities: [id({ channel: "constructor" })] },
    { identities: [id({ senderKey: "wa_short" })] }, { identities: [id({ senderKey: TG })] }, { identities: [id({ channel: "telegram", senderKey: WA })] },
    { identities: [id({ channel: "web", senderKey: WA })] },
    { identities: [id({ username: "Dana K" })] }, { identities: [id({ username: 7 })] }, { identities: [id({ state: "gone" })] },
    { identities: [id({ firstSeen: "yesterday" })] }, { identities: [id({ lastSeen: "2026-12-05" })] }, { identities: [id({ lastPhotoAt: "x" })] },
    { identities: [id({ decidedBy: "owner" })] }, { identities: [id(), id()] }, { identities: null }, { identities: "x" }, { identities: [null] }, { identities: [[]] },
    { identities: [id()], tripId: "trip_someoneelse01" }, {}, [], "not json", "[]",
    { identities: Array.from({ length: 501 }, (_, i) => id({ senderKey: `wa_${i.toString(16).padStart(32, "0")}` })) },
  ];
  for (const body of bad) assert.equal((await put(body)).status, 400, JSON.stringify(body).slice(0, 120));
  assert.equal((await put({ identities: Array.from({ length: 500 }, (_, i) => id({ senderKey: `wa_${i.toString(16).padStart(32, "0")}` })) })).status, 200, "exactly 500 is allowed");
  assert.equal(seen.length, 1, "only the one valid request reached the trip");
});

test("a wrong, absent, derived or legacy caller key is 401 and NO request reaches the trip; a malformed trip id is 404; a body past the cap is 413", async () => {
  trip({ ok: true, stored: 0, refused: 0 });
  for (const wrong of [derive(TRIP), LEGACY, MASTER, "", "nope", null]) {
    const response = await put({ identities: [id()] }, TRIP, wrong);
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "AUTHENTICATION_REQUIRED" });
  }
  assert.equal((await put({ identities: [id()] }, "not-a-trip")).status, 404);
  assert.equal((await put({ identities: [], pad: "x".repeat(300_000) })).status, 413);
  assert.deepEqual(seen, []);
});

test("the site's feature_off is the gateway's own fixed 409; a missing route is a 404; any other answer is a 502 with no detail; a redirect is never followed", async () => {
  trip({ error: "feature_off", detail: "SECRETPATH" }, 409);
  const off = await put({ identities: [id()] });
  assert.equal(off.status, 409);
  assert.deepEqual(await off.json(), { error: "feature_off" });
  trip({ error: "made_up_word" }, 409);
  assert.equal((await put({ identities: [id()] })).status, 502);
  trip("<html>Cannot PUT</html>", 404, { "content-type": "text/html" });
  assert.equal((await put({ identities: [id()] })).status, 404, "an older site without the route is a 404, read by the caller as 'not there'");
  trip("stack trace at /srv/trip/server.js:12 SECRETPATH", 500, { "content-type": "text/plain" });
  const failed = await put({ identities: [id()] });
  assert.equal(failed.status, 502);
  assert.ok(!(await failed.text()).includes("SECRETPATH"));
  trip("", 302, { location: "http://127.0.0.1:9/elsewhere" });
  const redirected = await put({ identities: [id()] });
  assert.equal(redirected.status, 502);
  assert.deepEqual(await redirected.json(), { error: "UPSTREAM_REDIRECT" });
});

test("no other verb reaches the trip, and the route is not reachable through the browser's /t/<trip>/... path", async () => {
  trip({ ok: true, stored: 0, refused: 0 });
  for (const method of ["GET", "POST", "DELETE", "PATCH"]) {
    const response = await send(method, `/internal/t/${TRIP}/identities`, method === "GET" ? undefined : { identities: [] });
    assert.ok([404, 405].includes(response.status), `${method}: ${response.status}`);
  }
  for (const path of [`/t/${TRIP}/api/internal/control-plane/identities`, `/t/${TRIP}/internal/t/${TRIP}/identities`]) {
    const response = await send("PUT", path, { identities: [], tripId: TRIP }, EXCHANGE, { headers: { "content-type": "application/json", cookie: "kinerary_trip=forged", "x-api-key": EXCHANGE } });
    assert.ok([401, 404].includes(response.status), `${path}: ${response.status}`);
  }
  assert.deepEqual(seen, []);
});
