// A Telegram group member says who they are on the trip, through the gateway
// (docs/specs/sprint-9/x-telegram-identity-link.md, Contracts "Runtime gateway").
//
//   PUT    /internal/t/<trip>/participants/<username>/telegram  { telegramId }
//   DELETE /internal/t/<trip>/participants/<username>/telegram  { telegramId }
//   POST   /internal/t/<trip>/photos/credit                     { username, photoIds }   (at most 50)
//
// Shaped like the hero and participants routes: the caller proves itself with RUNTIME_EXCHANGE_KEY, the trip is reached with the key its
// route says it holds, a redirect is never followed, the request body is capped and rebuilt from a closed set of validated fields, and the
// ANSWER is the gateway's own: a status and one fixed word, nothing the trip said. The Telegram id is never in an answer.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHmac } from "node:crypto";

const MASTER = "test-master-do-not-use-0001";
const TRIP = "trip_identitytrip0001";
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
  const mod = await import(`../server.js?tripidentity=${Math.random()}`);
  gateway = mod.createRuntimeGateway();
  gatewayOrigin = await listen(gateway);
});
after(async () => { await Promise.all([close(gateway), close(controlPlane), close(tripServer)]); });

const send = (method, path, body, key = EXCHANGE, extra = {}) => fetch(`${gatewayOrigin}${path}`, {
  method, headers: { "content-type": "application/json", ...(key === null ? {} : { "x-api-key": key }) },
  ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }), ...extra,
});
const claim = (user = "dana", body = { telegramId: TGID }, tripId = TRIP, key = EXCHANGE) => send("PUT", `/internal/t/${tripId}/participants/${user}/telegram`, body, key);
const release = (user = "dana", body = { telegramId: TGID }, tripId = TRIP, key = EXCHANGE) => send("DELETE", `/internal/t/${tripId}/participants/${user}/telegram`, body, key);
const credit = (body = { username: "dana", photoIds: ["p1", "p2"] }, tripId = TRIP, key = EXCHANGE) => send("POST", `/internal/t/${tripId}/photos/credit`, body, key);

test("PUT reaches THAT trip's site with the trip's own key and a body built here; the answer is the gateway's own JSON", async () => {
  trip({ ok: true, secret: "internal-detail", telegram_id: TGID }, 200, { "content-type": "application/json", "set-cookie": "a=b", "x-secret": "internal-detail" });
  const response = await claim("dana", { telegramId: TGID, tripId: TRIP, extra: "ignored", username: "mallory" });
  const text = await response.text();
  console.log(`EVIDENCE gateway PUT telegram, good answer: HTTP ${response.status} body=${text}`);
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(text), { ok: true });
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(response.headers.get("x-secret"), null);
  assert.ok(!text.includes(TGID), "the id is in no answer");
  assert.equal(seen.length, 1);
  assert.deepEqual([seen[0].method, seen[0].url, seen[0].key], ["PUT", "/api/internal/control-plane/participants/dana/telegram", derive(TRIP)]);
  assert.deepEqual(JSON.parse(seen[0].body), { tripId: TRIP, telegramId: TGID }, "only the closed fields, the path's own trip id");
  assert.notEqual(seen[0].key, EXCHANGE, "the control-plane key is never sent to a trip");
});

test("PUT carries the site's `unchanged` signal (a repeat of the same claim) through, and only as the literal true", async () => {
  trip({ ok: true, unchanged: true });
  assert.deepEqual(await (await claim()).json(), { ok: true, unchanged: true });
  trip({ ok: true, unchanged: "yes" });
  assert.deepEqual(await (await claim()).json(), { ok: true });
  trip({ ok: true });
  assert.deepEqual(await (await claim()).json(), { ok: true });
});

test("DELETE refuses an organizer's name the way PUT does: the site's 403 organizer_not_claimable is the gateway's own", async () => {
  trip({ error: "organizer_not_claimable" }, 403);
  const response = await release();
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "organizer_not_claimable" });
});

test("DELETE clears and says whether it did; credit says how many moved", async () => {
  trip({ ok: true, cleared: true });
  assert.deepEqual(await (await release()).json(), { ok: true, cleared: true });
  assert.deepEqual([seen[0].method, seen[0].url], ["DELETE", "/api/internal/control-plane/participants/dana/telegram"]);
  trip({ ok: true, cleared: false });
  assert.deepEqual(await (await release()).json(), { ok: true, cleared: false });
  trip({ ok: true, credited: 2 });
  const response = await credit();
  assert.deepEqual(await response.json(), { ok: true, credited: 2 });
  assert.deepEqual([seen[0].method, seen[0].url, JSON.parse(seen[0].body)], ["POST", "/api/internal/control-plane/photos/credit", { tripId: TRIP, username: "dana", photoIds: ["p1", "p2"] }]);
  trip({ ok: true, credited: 99999 });
  assert.deepEqual(await (await credit()).json(), { ok: true, credited: 0 }, "a count the site could not have meant is not passed on");
});

test("a wrong, absent, derived or legacy caller key is 401 and NO request reaches the trip; a malformed trip id is 404", async () => {
  trip({ ok: true });
  for (const wrong of [derive(TRIP), LEGACY, MASTER, "", "nope", null]) {
    for (const response of [await claim("dana", undefined, TRIP, wrong), await release("dana", undefined, TRIP, wrong), await credit(undefined, TRIP, wrong)]) {
      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), { error: "AUTHENTICATION_REQUIRED" });
    }
  }
  assert.deepEqual(seen, []);
  assert.equal((await claim("dana", { telegramId: TGID }, "not-a-trip")).status, 404);
  assert.equal((await credit({ username: "dana", photoIds: ["p1"] }, "not-a-trip")).status, 404);
  assert.deepEqual(seen, []);
});

test("invalid input is 400 here and never reaches the trip", async () => {
  trip({ ok: true });
  for (const body of [{}, { telegramId: 7 }, { telegramId: "" }, { telegramId: "12 34" }, { telegramId: "1".repeat(21) }, { telegramId: "abc" }, { telegramId: TGID, tripId: "trip_someoneelse01" }, "not json", "[]"]) {
    assert.equal((await claim("dana", body)).status, 400, JSON.stringify(body));
    assert.equal((await release("dana", body)).status, 400, JSON.stringify(body));
  }
  for (const user of ["Dana", "da%20na", "a%2Fb"]) assert.equal((await claim(user)).status, 400, user);
  for (const body of [{}, { username: "Dana", photoIds: ["p"] }, { username: "dana" }, { username: "dana", photoIds: [] }, { username: "dana", photoIds: "p1" },
    { username: "dana", photoIds: [1] }, { username: "dana", photoIds: ["a/b"] }, { username: "dana", photoIds: Array.from({ length: 51 }, (_, i) => `p${i}`) }]) {
    assert.equal((await credit(body)).status, 400, JSON.stringify(body).slice(0, 80));
  }
  assert.equal((await credit({ username: "dana", photoIds: Array.from({ length: 50 }, (_, i) => `p${i}`) })).status, 200, "exactly 50 is allowed");
  assert.deepEqual(seen.length, 1, "only the one valid request reached the trip");
});

test("a body past the cap is 413 and nothing reaches the trip", async () => {
  trip({ ok: true });
  assert.equal((await claim("dana", { telegramId: TGID, pad: "x".repeat(20_000) })).status, 413);
  assert.deepEqual(seen, []);
});

test("the site's refusals become the gateway's own fixed words; anything else is a 502 with no detail", async () => {
  trip({ error: "already_linked", detail: "SECRETPATH" }, 409);
  let response = await claim();
  let text = await response.text();
  assert.equal(response.status, 409);
  assert.deepEqual(JSON.parse(text), { error: "already_linked" });
  assert.ok(!text.includes("SECRETPATH"));
  for (const word of ["telegram_id_taken", "feature_off"]) {
    trip({ error: word }, 409);
    assert.deepEqual(await (await claim()).json(), { error: word });
  }
  trip({ error: "made_up_word" }, 409);
  assert.equal((await claim()).status, 502);
  trip({ error: "organizer_not_claimable" }, 403);
  response = await claim();
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "organizer_not_claimable" });
  trip({ error: "user_not_found" }, 404);
  assert.deepEqual(await (await claim()).json(), { error: "NOT_FOUND" });
  trip("stack trace at /srv/trip/server.js:12 SECRETPATH", 500, { "content-type": "text/plain" });
  response = await claim();
  text = await response.text();
  assert.equal(response.status, 502);
  assert.deepEqual(JSON.parse(text), { error: "UPSTREAM_ERROR" });
  assert.ok(!text.includes("SECRETPATH"));
  trip("<html>Cannot PUT</html>", 404, { "content-type": "text/html" });
  assert.equal((await claim()).status, 404, "an older site without the route is a 404, which the relay reads as 'not there'");
  trip({ ok: false }, 200);
  assert.equal((await claim()).status, 502, "a 200 that does not say ok is not success");
});

test("a redirect is never followed (502) and the key goes nowhere else", async () => {
  trip("", 302, { location: "http://127.0.0.1:9/elsewhere" });
  const response = await claim();
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: "UPSTREAM_REDIRECT" });
  assert.equal(seen.length, 1);
});

test("no other verb reaches the trip, and the routes are not reachable through the browser's /t/<trip>/… path nor on a trip host", async () => {
  trip({ ok: true });
  for (const [method, path] of [["GET", `/internal/t/${TRIP}/participants/dana/telegram`], ["POST", `/internal/t/${TRIP}/participants/dana/telegram`],
    ["PATCH", `/internal/t/${TRIP}/participants/dana/telegram`], ["GET", `/internal/t/${TRIP}/photos/credit`], ["PUT", `/internal/t/${TRIP}/photos/credit`]]) {
    const response = await send(method, path, method === "GET" ? undefined : { telegramId: TGID });
    assert.ok([404, 405].includes(response.status), `${method} ${path}: ${response.status}`);
  }
  assert.deepEqual(seen, []);
  for (const path of [`/t/${TRIP}/api/internal/control-plane/participants/dana/telegram`, `/t/${TRIP}/internal/t/${TRIP}/participants/dana/telegram`, `/t/${TRIP}/api/internal/control-plane/photos/credit`]) {
    for (const method of ["PUT", "DELETE", "POST"]) {
      const response = await send(method, path, { telegramId: TGID, tripId: TRIP, username: "dana", photoIds: ["p1"] }, EXCHANGE, { headers: { "content-type": "application/json", cookie: "kinerary_trip=forged", "x-api-key": EXCHANGE } });
      assert.ok([401, 404].includes(response.status), `${method} ${path}: ${response.status}`);
    }
  }
  assert.deepEqual(seen, [], "nothing was asked of the trip on behalf of a browser path");
  for (const [method, path] of [["PUT", `/internal/t/${TRIP}/participants/dana/telegram`], ["POST", `/internal/t/${TRIP}/photos/credit`], ["PUT", "/api/internal/control-plane/participants/dana/telegram"]]) {
    const response = await new Promise((resolve, reject) => {
      const request = http.request(gatewayOrigin, { path, method, headers: { host: `alpha.${SUFFIX}`, "x-api-key": EXCHANGE, "content-type": "application/json" } }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString() }));
      });
      request.on("error", reject);
      request.end(JSON.stringify({ telegramId: TGID, tripId: TRIP, username: "dana", photoIds: ["p1"] }));
    });
    assert.ok(!response.text.includes('"ok":true'), `${path} on a trip host answered as the gateway's route`);
  }
  // Host mode forwards a browser-shaped request as it came (a path the trip does not have); it never builds the gateway's own internal call.
  assert.ok(!seen.some((s) => s.key === derive(TRIP)), "the trip's own key was never sent on behalf of a trip-host request");
  assert.ok(!seen.some((s) => /^\/api\/internal\//.test(s.url)), "no internal path was asked of the trip on a trip host");
});
