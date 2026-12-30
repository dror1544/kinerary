// A WhatsApp group member is recognised as a traveller, through the gateway
// (docs/specs/sprint-9/x-whatsapp-identity-link.md, Contracts "Runtime gateway").
//
//   GET    /internal/t/<trip>/whatsapp-senders
//   PUT    /internal/t/<trip>/whatsapp-senders/<ref>  { username }
//   DELETE /internal/t/<trip>/whatsapp-senders/<ref>  { username }
//
// Shaped like the Telegram identity routes and the participants read: the caller proves itself with RUNTIME_EXCHANGE_KEY, the trip is
// reached with the key its route says it holds, a redirect is never followed, the request is rebuilt from a closed set of validated fields
// and the ANSWER is the gateway's own. The list has a CLOSED row of nine fields (the ninth, `assignedAt`, is an ISO instant or null): a phone number cannot ride along (AC-5).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHmac } from "node:crypto";

const MASTER = "test-master-do-not-use-0001";
const TRIP = "trip_whatsappsender01";
const EXCHANGE = "exchange-key";
const LEGACY = "legacy-key-do-not-use";
const PORTAL = "https://app.example.test";
const SUFFIX = "trips.example.test";
const REF = `wa_${"a1".repeat(16)}`;
const PHONE = "972541234567";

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
  const mod = await import(`../server.js?tripwhatsappsenders=${Math.random()}`);
  gateway = mod.createRuntimeGateway();
  gatewayOrigin = await listen(gateway);
});
after(async () => { await Promise.all([close(gateway), close(controlPlane), close(tripServer)]); });

const send = (method, path, body, key = EXCHANGE, extra = {}) => fetch(`${gatewayOrigin}${path}`, {
  method, headers: { "content-type": "application/json", ...(key === null ? {} : { "x-api-key": key }) },
  ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }), ...extra,
});
const list = (tripId = TRIP, key = EXCHANGE) => send("GET", `/internal/t/${tripId}/whatsapp-senders`, undefined, key);
const assign = (ref = REF, body = { username: "dana" }, tripId = TRIP, key = EXCHANGE) => send("PUT", `/internal/t/${tripId}/whatsapp-senders/${ref}`, body, key);
const clear = (ref = REF, body = { username: "dana" }, tripId = TRIP, key = EXCHANGE) => send("DELETE", `/internal/t/${tripId}/whatsapp-senders/${ref}`, body, key);

const row = (over = {}) => ({ ref: REF, name: "Dana", firstSeen: "2026-12-01T10:00:00.000Z", lastSeen: "2026-12-05T10:00:00.000Z", lastPhotoAt: null, photoCount: 2, username: null, ignored: false, assignedAt: null, ...over });

test("GET reaches THAT trip's site with the trip's own key and the trip id header; the answer is the closed nine-field row, and a phone number cannot ride along", async () => {
  trip({ senders: [{ ...row(), phone: PHONE, secret: "internal-detail" }] }, 200, { "content-type": "application/json", "set-cookie": "a=b", "x-secret": "internal-detail" });
  const response = await list();
  const text = await response.text();
  console.log(`EVIDENCE gateway GET whatsapp-senders, a row that carried a phone: HTTP ${response.status} body=${text}`);
  // The site's row had two fields beyond the closed list: the gateway keeps the eight and drops the rest (it does not 502 on extras,
  // it rebuilds the row), so the number never leaves.
  assert.equal(response.status, 200);
  assert.ok(!text.includes(PHONE), "the phone number is in no answer");
  assert.ok(!text.includes("internal-detail"));
  assert.deepEqual(JSON.parse(text), { senders: [row()] });
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(response.headers.get("x-secret"), null);
  assert.deepEqual([seen[0].method, seen[0].url, seen[0].key, seen[0].tripHeader], ["GET", "/api/internal/control-plane/whatsapp-senders", derive(TRIP), TRIP]);
  assert.notEqual(seen[0].key, EXCHANGE, "the control-plane key is never sent to a trip");
});

test("GET: `assignedAt` is carried when the site sends it (R2-1), and is null from a site that does not send it", async () => {
  const withoutField = row();
  delete withoutField.assignedAt;
  trip({ senders: [row({ assignedAt: "2026-12-06T08:00:00.000Z" }), { ...withoutField, ref: "wa_" + "b".repeat(32) }] });
  const response = await list();
  const text = await response.text();
  console.log(`EVIDENCE gateway GET whatsapp-senders, assignedAt carried / absent: HTTP ${response.status} body=${text}`);
  assert.equal(response.status, 200);
  const { senders } = JSON.parse(text);
  assert.equal(senders[0].assignedAt, "2026-12-06T08:00:00.000Z");
  assert.equal(senders[1].assignedAt, null, "a site from before the field: null, not a refusal");
  assert.deepEqual(Object.keys(senders[0]).sort(), ["assignedAt", "firstSeen", "ignored", "lastPhotoAt", "lastSeen", "name", "photoCount", "ref", "username"]);
});

test("GET: a row that is not the closed shape makes the whole answer a 502; the switch being off is the gateway's own fixed 409; a missing route is a 404", async () => {
  for (const bad of [row({ ref: "wa_short" }), row({ photoCount: -1 }), row({ photoCount: 1.5 }), row({ lastSeen: "yesterday" }), row({ username: "Dana K" }), row({ ignored: "yes" }), row({ assignedAt: "yesterday" }), row({ assignedAt: 5 }), row({ name: "" }), row({ name: "x".repeat(81) }), row({ name: "bad\u0001name" }), null, "x"]) {
    trip({ senders: [bad] });
    assert.equal((await list()).status, 502, JSON.stringify(bad));
  }
  trip({ senders: [row(), row()] });
  assert.equal((await list()).status, 502, "a sender twice is not a list");
  trip({ senders: Array.from({ length: 501 }, (_, i) => row({ ref: `wa_${i.toString(16).padStart(32, "0")}` })) });
  assert.equal((await list()).status, 502, "more than 500 rows");
  trip({ senders: [] });
  assert.deepEqual(await (await list()).json(), { senders: [] });
  trip({ error: "feature_off", detail: "SECRETPATH" }, 409);
  const off = await list();
  assert.equal(off.status, 409);
  assert.deepEqual(await off.json(), { error: "feature_off" });
  trip("<html>Cannot GET</html>", 404, { "content-type": "text/html" });
  assert.equal((await list()).status, 404, "an older site without the route is a 404, which the relay reads as 'not there'");
  trip("stack trace at /srv/trip/server.js:12 SECRETPATH", 500, { "content-type": "text/plain" });
  const failed = await list();
  assert.equal(failed.status, 502);
  assert.ok(!(await failed.text()).includes("SECRETPATH"));
});

test("PUT reaches THAT trip's site with a body built here; the answer is the gateway's own JSON, `unchanged` only as the literal true, and the sender's id is in no answer", async () => {
  trip({ ok: true, recredited: 3, secret: "internal-detail" }, 200, { "content-type": "application/json", "set-cookie": "a=b" });
  const response = await assign(REF, { username: "dana", tripId: TRIP, extra: "ignored", sender: "wa_other" });
  const text = await response.text();
  console.log(`EVIDENCE gateway PUT whatsapp-senders, good answer: HTTP ${response.status} body=${text}`);
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(text), { ok: true, recredited: 3 });
  assert.ok(!text.includes(REF) && !text.includes("internal-detail"));
  assert.equal(response.headers.get("set-cookie"), null);
  assert.deepEqual([seen[0].method, seen[0].url, seen[0].key], ["PUT", `/api/internal/control-plane/whatsapp-senders/${REF}`, derive(TRIP)]);
  assert.deepEqual(JSON.parse(seen[0].body), { tripId: TRIP, username: "dana" }, "only the closed fields, the path's own trip id");
  trip({ ok: true, unchanged: true, recredited: 0 });
  assert.deepEqual(await (await assign()).json(), { ok: true, unchanged: true, recredited: 0 });
  trip({ ok: true, unchanged: "yes", recredited: 99999999 });
  assert.deepEqual(await (await assign()).json(), { ok: true, recredited: 0 }, "a count the site could not have meant is not passed on");
});

test("DELETE clears and says whether it did and how many photos went back", async () => {
  trip({ ok: true, cleared: true, returned: 4 });
  assert.deepEqual(await (await clear()).json(), { ok: true, cleared: true, returned: 4 });
  assert.deepEqual([seen[0].method, seen[0].url, JSON.parse(seen[0].body)], ["DELETE", `/api/internal/control-plane/whatsapp-senders/${REF}`, { tripId: TRIP, username: "dana" }]);
  trip({ ok: true, cleared: false });
  assert.deepEqual(await (await clear()).json(), { ok: true, cleared: false, returned: 0 });
});

test("a wrong, absent, derived or legacy caller key is 401 and NO request reaches the trip; a malformed trip id is 404", async () => {
  trip({ ok: true });
  for (const wrong of [derive(TRIP), LEGACY, MASTER, "", "nope", null]) {
    for (const response of [await list(TRIP, wrong), await assign(REF, undefined, TRIP, wrong), await clear(REF, undefined, TRIP, wrong)]) {
      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), { error: "AUTHENTICATION_REQUIRED" });
    }
  }
  assert.deepEqual(seen, []);
  for (const response of [await list("not-a-trip"), await assign(REF, { username: "dana" }, "not-a-trip"), await clear(REF, { username: "dana" }, "not-a-trip")]) assert.equal(response.status, 404);
  assert.deepEqual(seen, []);
});

test("invalid input is 400 here and never reaches the trip", async () => {
  trip({ ok: true });
  for (const body of [{}, { username: 7 }, { username: "" }, { username: "Dana" }, { username: "a b" }, { username: "dana", tripId: "trip_someoneelse01" }, "not json", "[]"]) {
    assert.equal((await assign(REF, body)).status, 400, JSON.stringify(body));
    assert.equal((await clear(REF, body)).status, 400, JSON.stringify(body));
  }
  for (const ref of ["wa_short", "WA_" + "a1".repeat(16), `wa_${"g".repeat(32)}`, "a%2Fb", `wa_${"a1".repeat(16)}x`]) {
    assert.equal((await assign(ref)).status, 400, ref);
    assert.equal((await clear(ref)).status, 400, ref);
  }
  assert.deepEqual(seen, [], "nothing invalid reached the trip");
});

test("a body past the cap is 413 and nothing reaches the trip", async () => {
  trip({ ok: true });
  assert.equal((await assign(REF, { username: "dana", pad: "x".repeat(20_000) })).status, 413);
  assert.deepEqual(seen, []);
});

test("the site's refusals become the gateway's own fixed words; anything else is a 502 with no detail", async () => {
  for (const word of ["already_linked", "sender_taken", "sender_ignored", "feature_off"]) {
    trip({ error: word, detail: "SECRETPATH" }, 409);
    const response = await assign();
    const text = await response.text();
    assert.equal(response.status, 409);
    assert.deepEqual(JSON.parse(text), { error: word });
    assert.ok(!text.includes("SECRETPATH"));
  }
  trip({ error: "made_up_word" }, 409);
  assert.equal((await assign()).status, 502);
  trip({ error: "user_not_found" }, 404);
  assert.deepEqual(await (await assign()).json(), { error: "NOT_FOUND" });
  trip("stack trace at /srv/trip/server.js:12 SECRETPATH", 500, { "content-type": "text/plain" });
  const response = await assign();
  const text = await response.text();
  assert.equal(response.status, 502);
  assert.deepEqual(JSON.parse(text), { error: "UPSTREAM_ERROR" });
  assert.ok(!text.includes("SECRETPATH"));
  trip({ ok: false }, 200);
  assert.equal((await assign()).status, 502, "a 200 that does not say ok is not success");
});

test("a redirect is never followed (502) and the key goes nowhere else", async () => {
  trip("", 302, { location: "http://127.0.0.1:9/elsewhere" });
  for (const response of [await assign(), await clear(), await list()]) {
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: "UPSTREAM_REDIRECT" });
  }
  assert.equal(seen.length, 3, "each of the three requests reached the trip once and none was followed");
});

test("no other verb reaches the trip, and the routes are not reachable through the browser's /t/<trip>/… path nor on a trip host", async () => {
  trip({ ok: true });
  for (const [method, path] of [["POST", `/internal/t/${TRIP}/whatsapp-senders`], ["PUT", `/internal/t/${TRIP}/whatsapp-senders`], ["GET", `/internal/t/${TRIP}/whatsapp-senders/${REF}`],
    ["POST", `/internal/t/${TRIP}/whatsapp-senders/${REF}`], ["PATCH", `/internal/t/${TRIP}/whatsapp-senders/${REF}`]]) {
    const response = await send(method, path, method === "GET" ? undefined : { username: "dana" });
    assert.ok([404, 405].includes(response.status), `${method} ${path}: ${response.status}`);
  }
  assert.deepEqual(seen, []);
  for (const path of [`/t/${TRIP}/api/internal/control-plane/whatsapp-senders`, `/t/${TRIP}/api/internal/control-plane/whatsapp-senders/${REF}`, `/t/${TRIP}/internal/t/${TRIP}/whatsapp-senders`]) {
    for (const method of ["GET", "PUT", "DELETE"]) {
      const response = await send(method, path, method === "GET" ? undefined : { username: "dana", tripId: TRIP }, EXCHANGE, { headers: { "content-type": "application/json", cookie: "kinerary_trip=forged", "x-api-key": EXCHANGE } });
      assert.ok([401, 404].includes(response.status), `${method} ${path}: ${response.status}`);
    }
  }
  assert.deepEqual(seen, [], "nothing was asked of the trip on behalf of a browser path");
  for (const [method, path] of [["GET", `/internal/t/${TRIP}/whatsapp-senders`], ["PUT", `/internal/t/${TRIP}/whatsapp-senders/${REF}`], ["GET", "/api/internal/control-plane/whatsapp-senders"]]) {
    const response = await new Promise((resolve, reject) => {
      const request = http.request(gatewayOrigin, { path, method, headers: { host: `alpha.${SUFFIX}`, "x-api-key": EXCHANGE, "content-type": "application/json" } }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString() }));
      });
      request.on("error", reject);
      request.end(method === "GET" ? undefined : JSON.stringify({ username: "dana", tripId: TRIP }));
    });
    assert.ok(!response.text.includes('"ok":true') && !response.text.includes('"senders"'), `${path} on a trip host answered as the gateway's route`);
  }
  assert.ok(!seen.some((s) => s.key === derive(TRIP)), "the trip's own key was never sent on behalf of a trip-host request");
  assert.ok(!seen.some((s) => /^\/api\/internal\//.test(s.url)), "no internal path was asked of the trip on a trip host");
});
