// The dashboard's People panel makes and removes a traveller, through the gateway
// (docs/specs/sprint-9/x-dashboard-user-pages.md, S6, Contracts "Trip site").
//
//   POST   /internal/t/<trip>/participants/create     { username, name, name_en?, age? }
//   DELETE /internal/t/<trip>/participants/<username>
//
// Shaped like the identity routes: the caller proves itself with RUNTIME_EXCHANGE_KEY, the trip is reached with the key its route says it
// holds, a redirect is never followed, the body is capped and rebuilt from a closed set of validated fields, and the ANSWER is the gateway's
// own: a status and one fixed word from a closed set. The bind route (`POST /participants`, an invitation being redeemed) is not touched.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHmac } from "node:crypto";

const MASTER = "test-master-do-not-use-0001";
const TRIP = "trip_adminpartytrip01";
const EXCHANGE = "exchange-key";
const LEGACY = "legacy-key-do-not-use";
const PORTAL = "https://app.example.test";
const SUFFIX = "trips.example.test";
const TGID = "700123456";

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
    seen.push({ method: req.method, url: req.url, key: req.headers["x-api-key"], body: Buffer.concat(chunks).toString() });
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
  const mod = await import(`../server.js?tripparticipantadmin=${Math.random()}`);
  gateway = mod.createRuntimeGateway();
  gatewayOrigin = await listen(gateway);
});
after(async () => { await Promise.all([close(gateway), close(controlPlane), close(tripServer)]); });

const send = (method, path, body, key = EXCHANGE) => fetch(`${gatewayOrigin}${path}`, {
  method, headers: { "content-type": "application/json", ...(key === null ? {} : { "x-api-key": key }) },
  ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
});
const create = (body = { username: "dana", name: "Dana" }, tripId = TRIP, key = EXCHANGE) => send("POST", `/internal/t/${tripId}/participants/create`, body, key);
const remove = (username = "dana", tripId = TRIP, key = EXCHANGE, body = { tripId }) => send("DELETE", `/internal/t/${tripId}/participants/${username}`, body, key);

test("create reaches THAT trip's site with the trip's own key and a body built here; the answer is the gateway's own JSON", async () => {
  trip({ ok: true, enrollment_token: "SECRET", detail: "internal" }, 200, { "content-type": "application/json", "set-cookie": "a=b" });
  const response = await create({ username: "dana", name: " Dana ", name_en: "Dana", age: 9, tripId: TRIP, role: "organizer", extra: "ignored" });
  const text = await response.text();
  console.log(`EVIDENCE gateway create: HTTP ${response.status} body=${text}`);
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(text), { ok: true, username: "dana" });
  assert.equal(response.headers.get("set-cookie"), null);
  assert.ok(!text.includes("SECRET"), "nothing the site said is passed on");
  assert.equal(seen.length, 1);
  assert.deepEqual([seen[0].method, seen[0].url, seen[0].key], ["POST", "/api/internal/control-plane/participants/create", derive(TRIP)]);
  assert.deepEqual(JSON.parse(seen[0].body), { tripId: TRIP, username: "dana", name: "Dana", name_en: "Dana", age: 9 }, "only the closed fields, the path's own trip id");
  assert.notEqual(seen[0].key, EXCHANGE, "the control-plane key is never sent to a trip");
});

test("delete reaches the site's DELETE for that username only", async () => {
  trip({ ok: true });
  const response = await remove("dana");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, username: "dana" });
  assert.deepEqual([seen[0].method, seen[0].url, seen[0].key], ["DELETE", "/api/internal/control-plane/participants/dana", derive(TRIP)]);
  assert.deepEqual(JSON.parse(seen[0].body), { tripId: TRIP });
  trip({ ok: true });
  assert.equal((await send("DELETE", `/internal/t/${TRIP}/participants/dana`, undefined)).status, 200, "a DELETE with no body is fine: the trip id is the path's");
});

test("the site's refusals become the gateway's own fixed words; anything else is a 502 with no detail", async () => {
  trip({ error: "username_taken", detail: "SECRETPATH" }, 409);
  let response = await create();
  let text = await response.text();
  assert.equal(response.status, 409);
  assert.deepEqual(JSON.parse(text), { error: "username_taken" });
  assert.ok(!text.includes("SECRETPATH"));
  trip({ error: "organizer_username" }, 403);
  response = await create();
  assert.deepEqual([response.status, await response.json()], [403, { error: "organizer_username" }]);
  trip({ error: "cannot_remove_organizer" }, 409);
  response = await remove();
  assert.deepEqual([response.status, await response.json()], [409, { error: "cannot_remove_organizer" }]);
  trip({ error: "user_not_found" }, 404);
  response = await remove();
  assert.deepEqual([response.status, await response.json()], [404, { error: "NOT_FOUND" }]);
  trip({ error: "something_odd", detail: "SECRETPATH" }, 409);
  response = await create(); text = await response.text();
  assert.equal(response.status, 502); assert.ok(!text.includes("SECRETPATH"));
  trip({ ok: true }, 500);
  assert.equal((await remove()).status, 502);
  trip("<html>proxy error</html>", 200, { "content-type": "text/html" });
  assert.equal((await create()).status, 502, "a 200 that is not the site's JSON is not a success");
  trip({ ok: true }, 302, { location: "http://elsewhere.example/" });
  assert.equal((await create()).status, 502, "a redirect is never followed");
});

test("a wrong, absent, derived or legacy caller key is 401 and NO request reaches the trip; a malformed trip id is 404", async () => {
  trip({ ok: true });
  for (const wrong of [derive(TRIP), LEGACY, MASTER, "", "nope", null]) {
    for (const response of [await create(undefined, TRIP, wrong), await remove("dana", TRIP, wrong)]) {
      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), { error: "AUTHENTICATION_REQUIRED" });
    }
  }
  assert.deepEqual(seen, []);
  assert.equal((await create(undefined, "not-a-trip")).status, 404);
  assert.equal((await remove("dana", "not-a-trip")).status, 404);
  assert.deepEqual(seen, []);
});

test("invalid input is 400 here and never reaches the trip", async () => {
  trip({ ok: true });
  for (const body of [{}, { username: "dana" }, { name: "Dana" }, { username: "Dana", name: "Dana" }, { username: "d", name: "Dana" }, { username: "da.na", name: "Dana" },
    { username: "dana", name: "<b>Dana</b>" }, { username: "dana", name: "" }, { username: "dana", name: "x".repeat(81) }, { username: "dana", name: 7 },
    { username: "dana", name: "Dana", age: "9" }, { username: "dana", name: "Dana", age: -1 }, { username: "dana", name: "Dana", age: 121 }, { username: "dana", name: "Dana", age: 1.5 },
    { username: "dana", name: "Dana", name_en: 5 }, { username: "dana", name: "Dana", tripId: "trip_someoneelse01" }, "not json", "[]"]) {
    assert.equal((await create(body)).status, 400, JSON.stringify(body));
  }
  for (const user of ["Dana", "da%20na", "a%2Fb"]) assert.equal((await remove(user)).status, 400, user);
  assert.equal((await remove("dana", TRIP, EXCHANGE, { tripId: "trip_someoneelse01" })).status, 400);
  assert.deepEqual(seen.length, 0, "none of it reached the trip");
});

test("a body past the cap is 413 and nothing reaches the trip", async () => {
  trip({ ok: true });
  assert.equal((await create({ username: "dana", name: "Dana", pad: "x".repeat(20_000) })).status, 413);
  assert.deepEqual(seen, []);
});

test("the existing routes keep their meaning: GET /participants/<name> is still the existence check, POST /participants still the bind", async () => {
  trip({ username: "dana" });
  let response = await send("GET", `/internal/t/${TRIP}/participants/dana`);
  assert.equal(response.status, 200);
  assert.deepEqual([seen[0].method, seen[0].url], ["GET", "/api/internal/control-plane/participants/dana"]);
  trip({ ok: true });
  response = await send("POST", `/internal/t/${TRIP}/participants`, { tripId: TRIP, userId: "user_abcdefgh", runtimeUsername: "dana", inviteId: "invite_abcdefgh" });
  assert.equal(response.status, 200);
  assert.deepEqual([seen[0].method, seen[0].url], ["POST", "/api/internal/control-plane/participants"]);
});
