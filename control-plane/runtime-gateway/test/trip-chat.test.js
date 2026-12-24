// The relay's live group chat through the gateway (docs/specs/sprint-9/x-web-group-chat.md, S5).
//
//   GET   /internal/t/<trip>/chat/pending?after&wait   POST …/chat/ack   POST …/chat/state   POST …/chat/messages
//   PATCH …/chat/messages/<seq>                        POST …/chat/typing
//
// AC-16: every route needs the exchange key and a trip id; a caller without either, an unknown trip, a path or method that is not one of
// the six, and a site that refuses the key, are refused with a status and NO body. AC-17: each route has its own timeout and size caps; the
// long-poll outlives the default upstream timeout. Like the photo routes: the trip is reached with the key ITS route holds, a redirect is
// never followed, and the upstream request is built here from a closed set of fields. The media route (S7) is the one binary route:
// see the tests at the end of this file.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHmac } from "node:crypto";

const MASTER = "test-master-do-not-use-0001";
const TRIP_D = "trip_derivedderivedderived";
const TRIP_R = "trip_redirectredirect";
const TRIP_BIG = "trip_bigbigbigbigbig";
const TRIP_HTML = "trip_htmlhtmlhtmlhtml";
const TRIP_SLOW = "trip_slowslowslowslow";
const TRIP_REFUSE = "trip_refuserefuserefuse";
const TRIP_MBIG = "trip_mediabigmediabig";
const TRIP_MTYPE = "trip_mediatypemediatype";
const TRIP_UNKNOWN = "trip_unknownunknown1";
const EXCHANGE = "exchange-key";
const LEGACY = "legacy-key-do-not-use";
const PORTAL = "https://app.example.test";

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`)));
const close = (server) => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); });
const derive = (tripId) => createHmac("sha256", MASTER).update(`kinerary-trip-exchange:v1:${tripId}`).digest("hex");
const bodyOf = (req) => new Promise((resolve) => { const chunks = []; req.on("data", (c) => chunks.push(c)); req.on("end", () => resolve(Buffer.concat(chunks).toString())); });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const MEDIA_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80]), Buffer.alloc(2000, 0xc3)]); // not valid UTF-8

function fakeTrip(held, behaviour = "ok") {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const body = await bodyOf(req);
    seen.push({ method: req.method, url: req.url, key: req.headers["x-api-key"], tripId: req.headers["x-control-plane-trip-id"], type: req.headers["content-type"], body });
    if (req.headers["x-api-key"] !== held) { res.writeHead(401, { "content-type": "application/json" }); return res.end('{"error":"AUTHENTICATION_REQUIRED"}'); }
    if (req.url.includes("/chat/media/") && behaviour === "mediabig") { res.writeHead(200, { "content-type": "image/png" }); return res.end(Buffer.alloc(25 * 1024 * 1024 + 1, 1)); }
    if (req.url.includes("/chat/media/") && behaviour === "mediatype") { res.writeHead(200, { "content-type": "text/html, image/png; weird" }); return res.end(MEDIA_BYTES); }
    if (req.url.includes("/chat/media/") && behaviour === "ok") { res.writeHead(200, { "content-type": "image/png", "content-length": MEDIA_BYTES.length }); return res.end(MEDIA_BYTES); }
    if (behaviour === "redirect") { res.writeHead(302, { location: "http://127.0.0.1:9/elsewhere" }); return res.end(); }
    if (behaviour === "refuse") { res.writeHead(403, { "content-type": "application/json" }); return res.end('{"error":"TRIP_MISMATCH"}'); }
    if (behaviour === "big") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ pad: "x".repeat(300 * 1024) })); }
    if (behaviour === "bigsmall") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ pad: "x".repeat(5000) })); }
    if (behaviour === "html") { res.writeHead(200, { "content-type": "text/html" }); return res.end("<html>nope</html>"); }
    if (behaviour === "slow") await sleep(1200); // longer than the test gateway's default upstream timeout (1000 ms)
    if (behaviour === "feature-off") { res.writeHead(409, { "content-type": "application/json" }); return res.end('{"error":"feature_off"}'); }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, url: req.url, bytes: body.length }));
  });
  return { server, seen };
}

let controlPlane, controlPlaneOrigin;
const trips = {};
const gateways = [];

before(async () => {
  const defs = [[TRIP_D, derive(TRIP_D)], [TRIP_R, derive(TRIP_R), "redirect"], [TRIP_BIG, derive(TRIP_BIG), "big"], [TRIP_HTML, derive(TRIP_HTML), "html"],
    [TRIP_SLOW, derive(TRIP_SLOW), "slow"], [TRIP_REFUSE, derive(TRIP_REFUSE), "refuse"], [TRIP_MBIG, derive(TRIP_MBIG), "mediabig"], [TRIP_MTYPE, derive(TRIP_MTYPE), "mediatype"]];
  for (const [id, held, behaviour] of defs) {
    const trip = fakeTrip(held, behaviour);
    trips[id] = { seen: trip.seen, server: trip.server, origin: await listen(trip.server) };
  }
  controlPlane = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.headers["x-api-key"] !== EXCHANGE) { res.statusCode = 401; return res.end("{}"); }
    const route = req.url.match(/^\/internal\/runtime-routes\/([^/]+)$/);
    const id = route && decodeURIComponent(route[1]);
    if (id && trips[id]) return res.end(JSON.stringify({ routeRef: "route_abcdefgh", upstreamOrigin: trips[id].origin, upstreamBasePath: "", tripKey: "derived" }));
    res.statusCode = id === "trip_registrydown1" ? 500 : 404; res.end("{}");
  });
  controlPlaneOrigin = await listen(controlPlane);
});
after(async () => { await Promise.all([...gateways.map(close), close(controlPlane), ...Object.values(trips).map((t) => close(t.server))]); });

async function startGateway(extraEnv = {}) {
  const env = {
    NODE_ENV: "test", CONTROL_PLANE_INTERNAL_ORIGIN: controlPlaneOrigin, RUNTIME_EXCHANGE_KEY: EXCHANGE,
    RUNTIME_COOKIE_SECRET: "cookie-secret-at-least-random", PORTAL_ORIGIN: PORTAL, RUNTIME_ORIGIN: "https://runtime.example.test",
    RUNTIME_UPSTREAM_TIMEOUT_MS: "1000", RUNTIME_TRIP_KEY_MASTER: MASTER, RUNTIME_LEGACY_TRIP_KEY: LEGACY,
    RUNTIME_CHAT_POLL_GRACE_MS: "10000", RUNTIME_CHAT_SEND_TIMEOUT_MS: "10000", ...extraEnv,
  };
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  const mod = await import(`../server.js?tripchat=${Math.random()}`);
  const server = mod.createRuntimeGateway();
  const origin = await listen(server);
  gateways.push(server);
  return { origin };
}
const reset = () => { for (const t of Object.values(trips)) t.seen.length = 0; };
const call = (gw, method, tripId, path, body, { key = EXCHANGE } = {}) => fetch(`${gw.origin}/internal/t/${tripId}/chat/${path}`, {
  method, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(key === null ? {} : { "x-api-key": key }) },
  ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
});
const SIX = (tripId) => [
  ["GET", tripId, "pending?after=0&wait=0", undefined],
  ["POST", tripId, "ack", { seq: 1 }],
  ["POST", tripId, "state", { seq: 1, relay_state: "answered" }],
  ["POST", tripId, "messages", { text: "hi", request_id: "r1" }],
  ["PATCH", tripId, "messages/1", { text: "edited" }],
  ["POST", tripId, "typing", { seconds: 3 }],
];

test("each route reaches the trip's own site with THAT trip's derived key; the body is built here and carries the path's trip id", async () => {
  const gw = await startGateway(); reset();
  const answers = [];
  for (const [method, trip, path, body] of SIX(TRIP_D)) {
    const res = await call(gw, method, trip, path, body);
    assert.equal(res.status, 200, `${method} ${path}`);
    answers.push(await res.json());
  }
  const seen = trips[TRIP_D].seen;
  assert.equal(seen.length, 6);
  for (const s of seen) assert.equal(s.key, derive(TRIP_D));
  assert.deepEqual(seen.map((s) => [s.method, s.url]), [
    ["GET", "/api/internal/control-plane/chat/pending?after=0&wait=0"],
    ["POST", "/api/internal/control-plane/chat/ack"],
    ["POST", "/api/internal/control-plane/chat/state"],
    ["POST", "/api/internal/control-plane/chat/messages"],
    ["PATCH", "/api/internal/control-plane/chat/messages/1"],
    ["POST", "/api/internal/control-plane/chat/typing"],
  ]);
  assert.equal(seen[0].tripId, TRIP_D, "a GET carries the trip id in the header the site reads");
  assert.deepEqual(JSON.parse(seen[1].body), { tripId: TRIP_D, seq: 1 });
  assert.deepEqual(JSON.parse(seen[3].body), { tripId: TRIP_D, text: "hi", request_id: "r1" });
  assert.deepEqual(JSON.parse(seen[4].body), { tripId: TRIP_D, text: "edited" });
  assert.deepEqual(JSON.parse(seen[5].body), { tripId: TRIP_D, seconds: 3 });
  assert.ok(answers.every((a) => a.ok === true), "the site's JSON answer passes through");
  assert.ok(!seen.some((s) => s.key === EXCHANGE), "the control-plane key is never sent to a trip");
});

test("AC-16: without the exchange key, with a wrong one, or with a trip's own key: 401 and no body, and no trip is reached", async () => {
  const gw = await startGateway(); reset();
  for (const [method, trip, path, body] of SIX(TRIP_D)) {
    for (const key of [null, "wrong", derive(TRIP_D), ""]) {
      const res = await call(gw, method, trip, path, body, { key });
      assert.equal(res.status, 401, `${method} ${path} key ${JSON.stringify(key)}`);
      assert.equal(await res.text(), "");
    }
  }
  assert.equal(trips[TRIP_D].seen.length, 0);
});

test("AC-16: a malformed trip id, an unknown trip, and a body naming another trip: refused with no body, and no trip is reached", async () => {
  const gw = await startGateway(); reset();
  for (const trip of ["not_a_trip", "trip_short", "trip_%ZZ", "..%2F..", `${TRIP_D}x%00`]) {
    for (const [method, , path, body] of SIX(TRIP_D)) {
      const res = await call(gw, method, trip, path, body);
      assert.equal(res.status, 404, `${method} ${trip} ${path}`);
      assert.equal(await res.text(), "");
    }
  }
  for (const [method, , path, body] of SIX(TRIP_UNKNOWN)) {
    const res = await call(gw, method, TRIP_UNKNOWN, path, body);
    assert.equal(res.status, 404); assert.equal(await res.text(), "");
  }
  const mismatch = await call(gw, "POST", TRIP_D, "ack", { tripId: TRIP_R, seq: 1 });
  assert.equal(mismatch.status, 403); assert.equal(await mismatch.text(), "");
  const same = await call(gw, "POST", TRIP_D, "ack", { tripId: TRIP_D, seq: 1 });
  assert.equal(same.status, 200, "the path's own trip id in the body is accepted");
  assert.equal(trips[TRIP_R].seen.length, 0);
});

test("AC-16: the trip's own refusal of the key or the trip id passes through as a status with no body", async () => {
  const gw = await startGateway(); reset();
  for (const [method, , path, body] of SIX(TRIP_REFUSE)) {
    const res = await call(gw, method, TRIP_REFUSE, path, body);
    assert.equal(res.status, 403, `${method} ${path}`); assert.equal(await res.text(), "");
  }
});

test("a registry that cannot be asked is a 503 with no body", async () => {
  const gw = await startGateway(); reset();
  const res = await call(gw, "POST", "trip_registrydown1", "ack", { seq: 1 });
  assert.equal(res.status, 503); assert.equal(await res.text(), "");
});

test("a path or method that is not one of the six is refused after the key check, with no body; the media route answers only GET with a 32-hex id (S7)", async () => {
  const gw = await startGateway(); reset();
  for (const [method, path, body] of [
    ["GET", "ack"], ["POST", "pending", {}], ["DELETE", "messages/1"], ["POST", "messages/1", { text: "x" }], ["PATCH", "messages", { text: "x" }],
    ["GET", "media"], ["POST", "media", {}], ["GET", "media/"], ["GET", "media/abc"], ["GET", `media/${"A".repeat(32)}`], ["GET", `media/${"a".repeat(31)}`], ["GET", `media/${"a".repeat(33)}`],
    ["GET", "media/..%2f..%2fack"], ["GET", `media/${"a".repeat(32)}/x`], ["POST", `media/${"a".repeat(32)}`, {}], ["DELETE", `media/${"a".repeat(32)}`], ["GET", ""], ["GET", "other"], ["PATCH", "messages/abc", { text: "x" }], ["PATCH", "messages/0", { text: "x" }],
    ["PATCH", "messages/1/2", { text: "x" }], ["PUT", "ack", { seq: 1 }],
  ]) {
    const res = await call(gw, method, TRIP_D, path, body);
    assert.equal(res.status, 404, `${method} ${path}`); assert.equal(await res.text(), "");
    const unauth = await call(gw, method, TRIP_D, path, body, { key: null });
    assert.equal(unauth.status, 401, `${method} ${path} without the key`);
  }
  assert.equal(trips[TRIP_D].seen.length, 0);
});

test("only a closed set of fields goes upstream: an unknown field is a 400 and reaches no trip; the query is rebuilt, never passed along", async () => {
  const gw = await startGateway(); reset();
  for (const [path, body] of [
    ["ack", { seq: 1, author: "bob" }], ["messages", { text: "x", request_id: "r", audience: "organizers" }], ["typing", { seconds: 1, __proto__x: 1, relay_state: "x" }],
    ["state", []], ["ack", "not json"], ["ack", "null"],
  ]) {
    const res = await call(gw, "POST", TRIP_D, path, body);
    assert.equal(res.status, 400, `${path} ${JSON.stringify(body).slice(0, 40)}`);
  }
  for (const q of ["after=-1", "after=x", "after=1&after=2", "wait=26", "wait=-1", "wait=x", "wait=1e1", "after=1&other=2", "wait=1&wait=2"]) {
    const res = await call(gw, "GET", TRIP_D, `pending?${q}`);
    assert.equal(res.status, 400, q);
  }
  assert.equal(trips[TRIP_D].seen.length, 0);
  const ok = await call(gw, "GET", TRIP_D, "pending");
  assert.equal(ok.status, 200);
  assert.equal(trips[TRIP_D].seen[0].url, "/api/internal/control-plane/chat/pending?after=0&wait=0");
});

test("#879: the picture route passes the places behind a map picture (`map`) upstream as given and nothing else; the 3 MiB cap is unchanged", async () => {
  const gw = await startGateway(); reset();
  const map = { places: [{ n: 1, name: "Petite Venise", lat: 48.07, lng: 7.35 }] };
  const ok = await call(gw, "POST", TRIP_D, "images", { request_id: "m-1", png_base64: "iVBORw0KGgo=", reply_to_seq: 3, map });
  assert.equal(ok.status, 200);
  const sent = JSON.parse(trips[TRIP_D].seen[0].body);
  assert.deepEqual(sent.map, map);
  assert.equal(sent.request_id, "m-1");
  assert.equal(sent.tripId, TRIP_D, "the body still carries the path's trip id");
  reset();
  // an unknown field next to it is still a 400 that reaches no trip
  assert.equal((await call(gw, "POST", TRIP_D, "images", { request_id: "m-2", png_base64: "iVBORw0KGgo=", map, mime: "text/html" })).status, 400);
  // `map` is not a field of any other route
  assert.equal((await call(gw, "POST", TRIP_D, "messages", { text: "x", request_id: "m-3", map })).status, 400);
  assert.equal(trips[TRIP_D].seen.length, 0);
  // the cap: a 2 MB picture (about 2.8 MB of base64) with a map fits; over 3 MiB is 413
  assert.equal((await call(gw, "POST", TRIP_D, "images", { request_id: "m-4", png_base64: "A".repeat(2_796_204), map })).status, 200);
  reset();
  assert.equal((await call(gw, "POST", TRIP_D, "images", { request_id: "m-5", png_base64: "A".repeat(3 * 1024 * 1024 + 10), map })).status, 413);
  assert.equal(trips[TRIP_D].seen.length, 0);
});

test("#915 S3: a private conversation's answer and edit carry `conversation_id` upstream as given; it is a field of no other route", async () => {
  const gw = await startGateway(); reset();
  const sent = await call(gw, "POST", TRIP_D, "messages", { text: "private answer", request_id: "p-1", reply_to_seq: 4, conversation_id: 7 });
  assert.equal(sent.status, 200);
  const body = JSON.parse(trips[TRIP_D].seen[0].body);
  assert.equal(body.conversation_id, 7);
  assert.equal(body.reply_to_seq, 4);
  assert.equal(body.tripId, TRIP_D);
  reset();
  const edit = await call(gw, "PATCH", TRIP_D, "messages/5", { text: "edited", conversation_id: 7 });
  assert.equal(edit.status, 200);
  assert.equal(JSON.parse(trips[TRIP_D].seen[0].body).conversation_id, 7);
  reset();
  for (const path of ["ack", "state", "typing", "status", "images"]) {
    const res = await call(gw, "POST", TRIP_D, path, { conversation_id: 7 });
    assert.equal(res.status, 400, `${path} takes no conversation_id`);
  }
  assert.equal(trips[TRIP_D].seen.length, 0);
});

test("AC-17: each route has its own body cap: 32 KB for a message and an edit, 1 KB for the rest (an ack, which may name its read files, 2 KB); over it is 413 and reaches no trip", async () => {
  const gw = await startGateway(); reset();
  const fits = await call(gw, "POST", TRIP_D, "messages", { text: "a".repeat(30 * 1024), request_id: "r1" });
  assert.equal(fits.status, 200);
  const edit = await call(gw, "PATCH", TRIP_D, "messages/2", { text: "a".repeat(30 * 1024) });
  assert.equal(edit.status, 200);
  reset();
  assert.equal((await call(gw, "POST", TRIP_D, "messages", { text: "a".repeat(33 * 1024), request_id: "r1" })).status, 413);
  assert.equal((await call(gw, "PATCH", TRIP_D, "messages/2", { text: "a".repeat(33 * 1024) })).status, 413);
  assert.equal((await call(gw, "POST", TRIP_D, "ack", { seq: 1, pad: "a".repeat(3000) })).status, 413);
  assert.equal((await call(gw, "POST", TRIP_D, "state", { seq: 1, relay_state: "a".repeat(2000) })).status, 413);
  assert.equal((await call(gw, "POST", TRIP_D, "typing", { seconds: 1, pad: "a".repeat(2000) })).status, 413);
  assert.equal(trips[TRIP_D].seen.length, 0);
});

test("AC-17: the answer caps differ: a 300 KB answer to a poll is a 502, a 5 KB answer to an ack is a 502; a poll under 256 KB passes", async () => {
  const gw = await startGateway(); reset();
  const poll = await call(gw, "GET", TRIP_BIG, "pending?after=0&wait=0");
  assert.equal(poll.status, 502); assert.deepEqual(await poll.json(), { error: "UPSTREAM_BODY_TOO_LARGE" });
  const ack = await call(gw, "POST", TRIP_BIG, "ack", { seq: 1 });
  assert.equal(ack.status, 502);
  // A poll under its cap passes; 'bigsmall' is above an ack's cap (4 KB) and below the poll's.
  const small = fakeTrip(derive("trip_bigsmallbigsmall"), "bigsmall");
  trips.trip_bigsmallbigsmall = { seen: small.seen, server: small.server, origin: await listen(small.server) };
  assert.equal((await call(gw, "GET", "trip_bigsmallbigsmall", "pending?after=0&wait=0")).status, 200);
  assert.equal((await call(gw, "POST", "trip_bigsmallbigsmall", "ack", { seq: 1 })).status, 502);
  assert.equal((await call(gw, "POST", "trip_bigsmallbigsmall", "messages", { text: "x", request_id: "r" })).status, 502);
});

test("a redirect is never followed, and neither is a 2xx that is not JSON", async () => {
  const gw = await startGateway(); reset();
  for (const [method, , path, body] of SIX(TRIP_R)) {
    const res = await call(gw, method, TRIP_R, path, body);
    assert.equal(res.status, 502); assert.deepEqual(await res.json(), { error: "UPSTREAM_REDIRECT" });
  }
  assert.equal((await call(gw, "POST", TRIP_HTML, "ack", { seq: 1 })).status, 502);
});

test("AC-17: the long-poll outlives the default upstream timeout; an ack held as long is cut at it", async () => {
  const gw = await startGateway(); reset();
  // The test gateway's default upstream timeout is 1000 ms and the fake trip holds every answer 1200 ms.
  const started = Date.now();
  const poll = await call(gw, "GET", TRIP_SLOW, "pending?after=0&wait=1");
  assert.equal(poll.status, 200, "a poll waiting up to 1 s is allowed 1 s + the grace, not 1 s");
  assert.ok(Date.now() - started >= 1100);
  const ack = await call(gw, "POST", TRIP_SLOW, "ack", { seq: 1 });
  assert.equal(ack.status, 504); assert.equal(await ack.text(), "");
  const state = await call(gw, "POST", TRIP_SLOW, "state", { seq: 1, relay_state: "answered" });
  assert.equal(state.status, 504);
  const typing = await call(gw, "POST", TRIP_SLOW, "typing", { seconds: 2 });
  assert.equal(typing.status, 504);
  // A message and an edit have their own, longer timeout: the same slow site answers them.
  assert.equal((await call(gw, "POST", TRIP_SLOW, "messages", { text: "x", request_id: "r" })).status, 200);
  assert.equal((await call(gw, "PATCH", TRIP_SLOW, "messages/1", { text: "x" })).status, 200);
});

test("AC-17: the poll's timeout is its wait plus the grace, and a send's is its own", async () => {
  const gw = await startGateway({ RUNTIME_CHAT_POLL_GRACE_MS: "100", RUNTIME_CHAT_SEND_TIMEOUT_MS: "100" }); reset();
  const poll = await call(gw, "GET", TRIP_SLOW, "pending?after=0&wait=0");
  assert.equal(poll.status, 504, "wait 0 + 100 ms grace is shorter than the 1200 ms site");
  const longer = await call(gw, "GET", TRIP_SLOW, "pending?after=0&wait=2");
  assert.equal(longer.status, 200, "wait 2 s + grace holds for the 1200 ms site, though the upstream timeout is 1 s");
  assert.equal((await call(gw, "POST", TRIP_SLOW, "messages", { text: "x", request_id: "r" })).status, 504);
});

test("a caller that goes away ends the held upstream request", async () => {
  const gw = await startGateway(); reset();
  const hold = http.createServer(() => { /* never answers */ });
  const holdOrigin = await listen(hold);
  let closed = null;
  hold.on("connection", (socket) => socket.on("close", () => { closed = Date.now(); }));
  const id = "trip_holdholdholdhold";
  trips[id] = { seen: [], server: hold, origin: holdOrigin };
  const controller = new AbortController();
  const gone = fetch(`${gw.origin}/internal/t/${id}/chat/pending?after=0&wait=20`, { headers: { "x-api-key": EXCHANGE }, signal: controller.signal }).catch(() => "aborted");
  await sleep(300); controller.abort();
  assert.equal(await gone, "aborted");
  const waitedFrom = Date.now();
  while (closed === null && Date.now() - waitedFrom < 2000) await sleep(25);
  assert.ok(closed !== null, "the upstream connection was closed once the caller left");
  await close(hold);
});

test("the site's own answers pass through at its status: 409 feature_off reaches the relay as it is", async () => {
  const gw = await startGateway(); reset();
  const off = fakeTrip(derive("trip_featureofffeatureoff"), "feature-off");
  trips.trip_featureofffeatureoff = { seen: off.seen, server: off.server, origin: await listen(off.server) };
  const res = await call(gw, "POST", "trip_featureofffeatureoff", "ack", { seq: 1 });
  assert.equal(res.status, 409); assert.deepEqual(await res.json(), { error: "feature_off" });
});

test("the other internal routes are untouched: a refused photo caller still gets its JSON body", async () => {
  const gw = await startGateway();
  const res = await fetch(`${gw.origin}/internal/t/${TRIP_D}/photo-settings`);
  assert.equal(res.status, 401); assert.deepEqual(await res.json(), { error: "AUTHENTICATION_REQUIRED" });
});

// ── S7: the media route ────────────────────────────────────────────────────────────────────────────────────────────────────────
const MEDIA_ID = "ab".repeat(16);

test("media: the file's bytes pass through unchanged and binary, with the trip's own key; the upstream path is built from the 32 hex characters alone", async () => {
  const gw = await startGateway(); reset();
  const res = await call(gw, "GET", TRIP_D, `media/${MEDIA_ID}`);
  assert.equal(res.status, 200);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), MEDIA_BYTES, "binary-safe: bytes that are not UTF-8 arrive intact");
  assert.equal(res.headers.get("content-type"), "image/png");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("cache-control"), "no-store");
  const [seen] = trips[TRIP_D].seen;
  assert.equal(seen.url, `/api/internal/control-plane/chat/media/${MEDIA_ID}`);
  assert.equal(seen.key, derive(TRIP_D));
  assert.equal(seen.tripId, TRIP_D);
  assert.notEqual(seen.key, EXCHANGE, "the control-plane key is never sent to a trip");
});

test("media: no key, a wrong key and an unknown trip are refused with NO body; a site that refuses the key or the trip id is the same refusal", async () => {
  const gw = await startGateway(); reset();
  const noKey = await call(gw, "GET", TRIP_D, `media/${MEDIA_ID}`, undefined, { key: null });
  assert.equal(noKey.status, 401); assert.equal(await noKey.text(), "");
  const wrong = await call(gw, "GET", TRIP_D, `media/${MEDIA_ID}`, undefined, { key: "nope" });
  assert.equal(wrong.status, 401); assert.equal(await wrong.text(), "");
  const unknown = await call(gw, "GET", TRIP_UNKNOWN, `media/${MEDIA_ID}`);
  assert.equal(unknown.status, 404); assert.equal(await unknown.text(), "");
  const malformed = await call(gw, "GET", "not-a-trip", `media/${MEDIA_ID}`);
  assert.equal(malformed.status, 404); assert.equal(await malformed.text(), "");
  const refused = await call(gw, "GET", TRIP_REFUSE, `media/${MEDIA_ID}`);
  assert.equal(refused.status, 403); assert.equal(await refused.text(), "");
  assert.equal(trips[TRIP_D].seen.length, 0, "nothing reached the trip for a refused caller");
});

test("media: a redirect is never followed; a file over 25 MB is a 502 and is not passed on; a slow site is a 504 with no body", async () => {
  const gw = await startGateway({ RUNTIME_CHAT_MEDIA_TIMEOUT_MS: "400" }); reset();
  const redirect = await call(gw, "GET", TRIP_R, `media/${MEDIA_ID}`);
  assert.equal(redirect.status, 502); assert.deepEqual(await redirect.json(), { error: "UPSTREAM_REDIRECT" });
  const big = await call(gw, "GET", TRIP_MBIG, `media/${MEDIA_ID}`);
  assert.equal(big.status, 502); assert.deepEqual(await big.json(), { error: "UPSTREAM_BODY_TOO_LARGE" });
  const slow = await call(gw, "GET", TRIP_SLOW, `media/${MEDIA_ID}`);
  assert.equal(slow.status, 504); assert.equal(await slow.text(), "");
});

test("media: a content type that is not a plain mime type becomes octet-stream; the site's own JSON answers (409) pass through", async () => {
  const gw = await startGateway(); reset();
  const odd = await call(gw, "GET", TRIP_MTYPE, `media/${MEDIA_ID}`);
  assert.equal(odd.status, 200);
  assert.equal(odd.headers.get("content-type"), "application/octet-stream");
  assert.equal(odd.headers.get("x-content-type-options"), "nosniff");
  const off = fakeTrip(derive("trip_mediaoffmediaoff1"), "feature-off");
  trips.trip_mediaoffmediaoff1 = { seen: off.seen, server: off.server, origin: await listen(off.server) };
  const res = await call(gw, "GET", "trip_mediaoffmediaoff1", `media/${MEDIA_ID}`);
  assert.equal(res.status, 409); assert.deepEqual(await res.json(), { error: "feature_off" });
});

test("ack: read_attachments goes through to the site beside seq, and nothing else does", async () => {
  const gw = await startGateway(); reset();
  const res = await call(gw, "POST", TRIP_D, "ack", { seq: 4, read_attachments: [MEDIA_ID] });
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(trips[TRIP_D].seen[0].body), { tripId: TRIP_D, seq: 4, read_attachments: [MEDIA_ID] });
  const extra = await call(gw, "POST", TRIP_D, "ack", { seq: 4, read_attachments: [], location: { lat: 1 } });
  assert.equal(extra.status, 400);
  const big = await call(gw, "POST", TRIP_D, "ack", { seq: 4, read_attachments: ["x".repeat(3000)] });
  assert.equal(big.status, 413);
});

test("the status route (the relay's 'one moment'): reaches the trip's site with ONLY {key, seconds} and the path's trip id; a null key clears; any other field is a 400; no key is a 401 with no body", async () => {
  const gw = await startGateway(); reset();
  const set = await call(gw, "POST", TRIP_D, "status", { key: "checking", seconds: 120 });
  assert.equal(set.status, 200);
  const clear = await call(gw, "POST", TRIP_D, "status", { key: null });
  assert.equal(clear.status, 200);
  const seen = trips[TRIP_D].seen;
  assert.deepEqual(seen.map((s) => [s.method, s.url, s.key]), [
    ["POST", "/api/internal/control-plane/chat/status", derive(TRIP_D)],
    ["POST", "/api/internal/control-plane/chat/status", derive(TRIP_D)],
  ], "the trip's own derived key, never the control-plane's");
  assert.deepEqual(JSON.parse(seen[0].body), { tripId: TRIP_D, key: "checking", seconds: 120 });
  assert.deepEqual(JSON.parse(seen[1].body), { tripId: TRIP_D, key: null });
  reset();
  for (const body of [{ key: "checking", seconds: 1, text: "x" }, { key: "checking", seconds: 1, audience: "organizers" }, []]) {
    assert.equal((await call(gw, "POST", TRIP_D, "status", body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await call(gw, "POST", TRIP_D, "status", { key: "checking", seconds: 1, pad: "a".repeat(2000) })).status, 413);
  const unauth = await call(gw, "POST", TRIP_D, "status", { key: "checking", seconds: 1 }, { key: null });
  assert.equal(unauth.status, 401);
  assert.equal(await unauth.text(), "", "no body says which check failed");
  assert.equal((await call(gw, "GET", TRIP_D, "status")).status, 404, "a GET is not a route");
  assert.equal(trips[TRIP_D].seen.length, 0, "nothing refused reached the trip");
});
