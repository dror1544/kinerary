// A trip's feature switches through the gateway (docs/specs/sprint-9/567-feature-switches.md, S3; owner's decision 2026-12-09).
//
// The control plane POSTs /internal/t/<id>/features with RUNTIME_EXCHANGE_KEY and the RESOLVED values of the trip's site switches;
// the gateway POSTs the trip's own site /api/internal/control-plane/features with the key THAT trip holds, carrying a body BUILT HERE
// from the path's trip id and a shape-checked map (the site checks the names against its registry). The answer is built here from a
// closed set. Each fake trip holds one key and records every request it sees.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHmac } from "node:crypto";

const MASTER = "test-master-do-not-use-0001";
const TRIP_D = "trip_derivedderivedderived";
const TRIP_R = "trip_redirectredirect";
const TRIP_OLD = "trip_oldsiteoldsiteold";
const TRIP_MISMATCH = "trip_mismatchmismatch";
const TRIP_NOID = "trip_noidentitynoident";
const TRIP_HTML = "trip_htmlhtmlhtmlhtml";
const TRIP_LEAK = "trip_leakleakleakleak";
const EXCHANGE = "exchange-key";
const LEGACY = "legacy-key-do-not-use";
const PORTAL = "https://app.example.test";

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`)));
const close = (server) => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); });
const derive = (tripId, master = MASTER) => createHmac("sha256", master).update(`kinerary-trip-exchange:v1:${tripId}`).digest("hex");

function fakeTrip(held, behaviour = "ok") {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, key: req.headers["x-api-key"], body: Buffer.concat(chunks).toString("utf8") });
      const send = (status, body, type = "application/json") => { res.writeHead(status, { "content-type": type }); res.end(typeof body === "string" ? body : JSON.stringify(body)); };
      if (req.headers["x-api-key"] !== held) return send(401, { error: "AUTHENTICATION_REQUIRED" });
      if (behaviour === "redirect") { res.writeHead(302, { location: "http://127.0.0.1:9/elsewhere" }); return res.end(); }
      if (behaviour === "html") return send(200, "<html>nope</html>", "text/html");
      if (behaviour === "old") return send(404, "<html>Cannot POST</html>", "text/html");
      if (behaviour === "mismatch") return send(403, { error: "TRIP_MISMATCH" });
      if (behaviour === "noidentity") return send(503, { error: "RUNTIME_IDENTITY_NOT_CONFIGURED" });
      // A site that answers with more than the closed answer: the gateway must forward none of it.
      if (behaviour === "leak") return send(200, { ok: true, changed: 2, web_chat: true, secret: "do-not-forward", trip: "trip_x" });
      const entries = Object.entries(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}").switches || {});
      send(200, { ok: true, changed: entries.length });
    });
  });
  return { server, seen };
}

let controlPlane, controlPlaneOrigin;
const trips = {};
const gateways = [];

before(async () => {
  for (const [id, behaviour] of [[TRIP_D], [TRIP_R, "redirect"], [TRIP_OLD, "old"], [TRIP_MISMATCH, "mismatch"], [TRIP_NOID, "noidentity"], [TRIP_HTML, "html"], [TRIP_LEAK, "leak"]]) {
    const trip = fakeTrip(derive(id), behaviour);
    trips[id] = { seen: trip.seen, server: trip.server, origin: await listen(trip.server), base: "" };
  }
  controlPlane = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.headers["x-api-key"] !== EXCHANGE) { res.statusCode = 401; return res.end("{}"); }
    const route = req.url.match(/^\/internal\/runtime-routes\/([^/]+)$/);
    const id = route && decodeURIComponent(route[1]);
    if (id && trips[id]) return res.end(JSON.stringify({ routeRef: "route_abcdefgh", upstreamOrigin: trips[id].origin, upstreamBasePath: trips[id].base, tripKey: "derived" }));
    res.statusCode = 404; res.end("{}");
  });
  controlPlaneOrigin = await listen(controlPlane);
});
after(async () => { await Promise.all([...gateways.map(close), close(controlPlane), ...Object.values(trips).map((t) => close(t.server))]); });

async function startGateway(env = {}) {
  const base = {
    NODE_ENV: "test", CONTROL_PLANE_INTERNAL_ORIGIN: controlPlaneOrigin, RUNTIME_EXCHANGE_KEY: EXCHANGE,
    RUNTIME_COOKIE_SECRET: "cookie-secret-at-least-random", PORTAL_ORIGIN: PORTAL, RUNTIME_ORIGIN: "https://runtime.example.test",
    RUNTIME_UPSTREAM_TIMEOUT_MS: "1000", RUNTIME_TRIP_KEY_MASTER: MASTER, RUNTIME_LEGACY_TRIP_KEY: LEGACY,
  };
  for (const [k, v] of Object.entries({ ...base, ...env })) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  const mod = await import(`../server.js?tripfeatures=${Math.random()}`);
  const server = mod.createRuntimeGateway();
  const origin = await listen(server);
  gateways.push(server);
  return { origin };
}
const reset = () => { for (const t of Object.values(trips)) t.seen.length = 0; };
const push = (gw, tripId, { key = EXCHANGE, body, method = "POST", raw } = {}) =>
  fetch(`${gw.origin}/internal/t/${tripId}/features`, { method, headers: { ...(key === null ? {} : { "x-api-key": key }), "content-type": "application/json" }, ...(method === "POST" ? { body: raw ?? JSON.stringify(body === undefined ? { switches: { web_chat: true } } : body) } : {}) });

test("the site is POSTed with the trip's own derived key and a body built here: the path's trip id and the checked map, nothing else", async () => {
  const gw = await startGateway();
  reset();
  const response = await push(gw, TRIP_D, { body: { tripId: TRIP_D, switches: { web_chat: true, web_chat_dictation: false }, surprise: 1, extra: { a: 1 } } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/json");
  assert.deepEqual(await response.json(), { ok: true, changed: 2 });
  assert.equal(trips[TRIP_D].seen.length, 1);
  const seen = trips[TRIP_D].seen[0];
  assert.deepEqual([seen.method, seen.url, seen.key], ["POST", "/api/internal/control-plane/features", derive(TRIP_D)]);
  assert.deepEqual(JSON.parse(seen.body), { tripId: TRIP_D, switches: { web_chat: true, web_chat_dictation: false } }, "a caller's extra fields never reach the trip");
  assert.ok(![EXCHANGE, LEGACY, MASTER].includes(seen.key), "the control-plane key is never sent to a trip");
});

test("a body naming another trip, or a map that is not a plain non-empty object of boolean switches, is 400 and nothing reaches the trip", async () => {
  const gw = await startGateway();
  reset();
  const many = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`switch_number_${i}`, true]));
  for (const bad of [
    {}, { switches: {} }, { switches: [] }, { switches: "web_chat" }, { switches: null }, { switches: 5 },
    { switches: { web_chat: "true" } }, { switches: { web_chat: 1 } }, { switches: { web_chat: null } }, { switches: { web_chat: { on: true } } },
    { switches: { "Web_Chat": true } }, { switches: { "web chat": true } }, { switches: { "x": true } }, { switches: { ["a".repeat(60)]: true } },
    { switches: { "../web_chat": true } }, { switches: { __proto__x: true } }, { switches: many },
    { tripId: "trip_someoneelse01", switches: { web_chat: true } }, [], "web_chat", 7, null,
  ]) {
    assert.equal((await push(gw, TRIP_D, { body: bad })).status, 400, JSON.stringify(bad)?.slice(0, 80));
  }
  assert.equal((await push(gw, TRIP_D, { raw: '{"switches": {"web_chat": true}, "__proto__": {"a": 1}}' })).status, 200, "a prototype key in the BODY is dropped, not forwarded");
  assert.deepEqual(JSON.parse(trips[TRIP_D].seen.at(-1).body), { tripId: TRIP_D, switches: { web_chat: true } });
  reset();
  assert.equal((await push(gw, TRIP_D, { raw: "{nope" })).status, 400);
  assert.equal((await push(gw, TRIP_D, { raw: "x".repeat(40_000) })).status, 413);
  assert.deepEqual(trips[TRIP_D].seen, []);
});

test("no key, a wrong key, a trip's own key and the legacy key are all 401 and nothing reaches the trip", async () => {
  const gw = await startGateway();
  reset();
  for (const key of [null, "nope", derive(TRIP_D), LEGACY]) assert.equal((await push(gw, TRIP_D, { key })).status, 401, `${key}`);
  assert.deepEqual(trips[TRIP_D].seen, []);
});

test("a method other than POST and a malformed trip id never reach a trip", async () => {
  const gw = await startGateway();
  reset();
  assert.equal((await push(gw, TRIP_D, { method: "GET" })).status, 404);
  assert.equal((await push(gw, TRIP_D, { method: "PUT" })).status, 404);
  assert.equal((await push(gw, "not-a-trip")).status, 404);
  assert.deepEqual(trips[TRIP_D].seen, []);
});

test("the site's answers become a closed set: 404 = an older site, 403 TRIP_MISMATCH, 503 identity, redirect and non-JSON are 502; nothing else it said is forwarded", async () => {
  const gw = await startGateway();
  reset();
  const old = await push(gw, TRIP_OLD);
  assert.equal(old.status, 404);
  assert.deepEqual(await old.json(), { error: "NOT_FOUND" });
  const mismatch = await push(gw, TRIP_MISMATCH);
  assert.equal(mismatch.status, 403);
  assert.deepEqual(await mismatch.json(), { error: "TRIP_MISMATCH" });
  const noId = await push(gw, TRIP_NOID);
  assert.equal(noId.status, 503);
  assert.deepEqual(await noId.json(), { error: "RUNTIME_IDENTITY_NOT_CONFIGURED" });
  const redirect = await push(gw, TRIP_R);
  assert.equal(redirect.status, 502);
  assert.deepEqual(await redirect.json(), { error: "UPSTREAM_REDIRECT" });
  const html = await push(gw, TRIP_HTML);
  assert.equal(html.status, 502);
  assert.deepEqual(await html.json(), { error: "UPSTREAM_ERROR" });
  const leak = await push(gw, TRIP_LEAK);
  assert.equal(leak.status, 200);
  assert.deepEqual(await leak.json(), { ok: true, changed: 2 }, "only the closed answer is forwarded");
});

test("a trip the control plane does not know, and an unreachable site, are answered with a fixed word and no detail", async () => {
  const gw = await startGateway();
  const unknown = await push(gw, "trip_unknownunknownunknown");
  assert.ok([404, 502, 503].includes(unknown.status), `status ${unknown.status}`);
  const text = await unknown.text();
  assert.ok(!text.includes("127.0.0.1") && !text.includes(EXCHANGE), text);
});
