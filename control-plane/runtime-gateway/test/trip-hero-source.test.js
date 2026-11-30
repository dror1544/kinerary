// The address of the trip site's own hero photo through the gateway (docs/specs/sprint-9/x-dashboard-user-pages.md, S2b, AC-6b).
//
//   GET /internal/t/<trip>/hero-source   `{ "url": "https://…" }` or 404
//
// Shaped like the hero read: the caller proves itself with RUNTIME_EXCHANGE_KEY, the trip is reached with the key its route says it
// holds, a redirect is never followed, and a refused caller reaches no trip. What the gateway adds is the rule for the address: it
// builds its own small JSON from ONE string that passes the rule and forwards nothing the trip sent. The gateway never fetches the
// photo; the stub trip here records every request, so "never" is read off the wire.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHmac } from "node:crypto";

const MASTER = "test-master-do-not-use-0001";
const TRIP = "trip_herosourcetrip1";
const EXCHANGE = "exchange-key";
const LEGACY = "legacy-key-do-not-use";
const PORTAL = "https://app.example.test";
const GOOD = "https://images.example.test/photo.jpg?w=2400&q=80&auto=format&fit=crop";

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`)));
const close = (server) => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); });
const derive = (tripId) => createHmac("sha256", MASTER).update(`kinerary-trip-exchange:v1:${tripId}`).digest("hex");

let answer = { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ url: GOOD }) };
const seen = [];
let tripServer, tripOrigin, controlPlane, controlPlaneOrigin, gateway, gatewayOrigin;

before(async () => {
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
    res.statusCode = 404; res.end("{}");
  });
  controlPlaneOrigin = await listen(controlPlane);
  const env = {
    NODE_ENV: "test", CONTROL_PLANE_INTERNAL_ORIGIN: controlPlaneOrigin, RUNTIME_EXCHANGE_KEY: EXCHANGE,
    RUNTIME_COOKIE_SECRET: "cookie-secret-at-least-random", PORTAL_ORIGIN: PORTAL, RUNTIME_ORIGIN: "https://runtime.example.test",
    RUNTIME_UPSTREAM_TIMEOUT_MS: "1000", RUNTIME_TRIP_KEY_MASTER: MASTER, RUNTIME_LEGACY_TRIP_KEY: LEGACY,
  };
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  const mod = await import(`../server.js?tripheroSource=${Math.random()}`);
  gateway = mod.createRuntimeGateway();
  gatewayOrigin = await listen(gateway);
});
after(async () => { await Promise.all([close(gateway), close(controlPlane), close(tripServer)]); });

const ask = (tripId = TRIP, key = EXCHANGE) => fetch(`${gatewayOrigin}/internal/t/${tripId}/hero-source`, { headers: key === null ? {} : { "x-api-key": key } });
const trip = (body, status = 200, headers = { "content-type": "application/json" }) => { answer = { status, headers, body: typeof body === "string" ? body : JSON.stringify(body) }; seen.length = 0; };

test("the address is fetched from THAT trip with its key and the trip id header, and comes back as the gateway's own small JSON", async () => {
  trip({ url: GOOD, secret: "internal-detail" }, 200, { "content-type": "application/json", "x-powered-by": "express", "set-cookie": "a=b", "x-secret": "internal-detail" });
  const response = await ask();
  const text = await response.text();
  console.log(`EVIDENCE gateway hero-source, good address: HTTP ${response.status} body=${text}`);
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(text), { url: GOOD }, "only the address; no other field of the trip's answer");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-powered-by"), null);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(response.headers.get("x-secret"), null);
  assert.equal(seen.length, 1, "the trip is asked once, and the photo itself is never requested");
  assert.deepEqual([seen[0].method, seen[0].url, seen[0].key, seen[0].tripId], ["GET", "/api/internal/control-plane/hero-source", derive(TRIP), TRIP]);
  assert.notEqual(seen[0].key, EXCHANGE, "the control-plane key is never sent to a trip");
});

test("a wrong, absent or trip-held caller key is 401 and NO request reaches the trip; a malformed trip id is 404", async () => {
  trip({ url: GOOD });
  for (const wrong of [derive(TRIP), LEGACY, MASTER, "", "nope", null]) {
    const response = await ask(TRIP, wrong);
    const text = await response.text();
    console.log(`EVIDENCE gateway hero-source, caller key ${wrong === null ? "(none)" : wrong === "" ? "(empty)" : "a wrong one"}: HTTP ${response.status} body=${text}`);
    assert.equal(response.status, 401);
    assert.deepEqual(JSON.parse(text), { error: "AUTHENTICATION_REQUIRED" });
  }
  assert.deepEqual(seen, []);
  assert.equal((await ask("not-a-trip")).status, 404);
  assert.deepEqual(seen, []);
});

test("no usable photo (or an older site without the route) is 404 and says nothing about the trip", async () => {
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
});

test("an answer that is not small JSON is 502: a wrong type, not JSON, no url, a url that is not a string, or a body past 4 KB", async () => {
  for (const [label, body, headers] of [
    ["html", "<script>alert(1)</script>", { "content-type": "text/html" }],
    ["json under a wrong type", JSON.stringify({ url: GOOD }), { "content-type": "text/plain" }],
    ["not json", "nope", { "content-type": "application/json" }],
    ["no url", "{}", { "content-type": "application/json" }],
    ["a url that is not a string", JSON.stringify({ url: { href: GOOD } }), { "content-type": "application/json" }],
    ["a body past 4 KB", JSON.stringify({ url: GOOD, pad: "x".repeat(5000) }), { "content-type": "application/json" }],
  ]) {
    trip(body, 200, headers);
    const response = await ask();
    const text = await response.text();
    assert.equal(response.status, 502, label);
    assert.deepEqual(JSON.parse(text), { error: "UPSTREAM_ERROR" }, label);
    assert.ok(!text.includes("example.test"), label);
  }
});

// The SAME table as the trip site's test, the portal's test and the web's: each hop applies the rule on its own.
const BAD = [
  ["http", "http://images.example.test/a.jpg"],
  ["credentials", "https://user:pass@images.example.test/a.jpg"],
  ["a user name only", "https://user@images.example.test/a.jpg"],
  ["an explicit port", "https://images.example.test:8443/a.jpg"],
  ["the default port written out", "https://images.example.test:443/a.jpg"],
  ["an IPv4 literal", "https://203.0.113.9/a.jpg"],
  ["a loopback literal", "https://127.0.0.1/a.jpg"],
  ["an integer address", "https://2130706433/a.jpg"],
  ["a hex address", "https://0x7f.1/a.jpg"],
  ["an IPv6 literal", "https://[::1]/a.jpg"],
  ["a .lan name", "https://nas.lan/a.jpg"],
  ["a .local name", "https://printer.local/a.jpg"],
  ["an .internal name", "https://photos.internal/a.jpg"],
  ["a name with no dot", "https://intranet/a.jpg"],
  ["a percent-encoded host", "https://images.exampl%65.test/a.jpg"],
  ["a trailing-dot host", "https://images.example.test./a.jpg"],
  ["data:", "data:image/png;base64,iVBORw0KGgo="],
  ["javascript:", "javascript:alert(1)"],
  ["a protocol-relative address", "//images.example.test/a.jpg"],
  ["a site-relative path", "/media/hero.jpg"],
  ["a relative path", "hero.jpg"],
  ["over 2048 characters", `https://images.example.test/${"a".repeat(2048)}.jpg`],
  ["a tab inside", "https://images.exam\tple.test/a.jpg"],
  ["a newline inside", "https://images.example.test/a\n.jpg"],
  ["a NUL inside", "https://images.example.test/a\u0000.jpg"],
  ["a space inside", "https://images.example.test/a b.jpg"],
  ["a backslash", "https://images.example.test\\@evil.test/a.jpg"],
  ["a file: address", "file:///etc/passwd"],
  ["an upper-case host (not the parsed form)", "https://Images.Example.TEST/a.jpg"],
  ["no path (not the parsed form)", "https://images.example.test"],
  ["a surrounding blank", " https://images.example.test/a.jpg"],
];
test("every bad address a trip returns is refused with 502 and never repeated: the gateway applies the rule itself", async () => {
  for (const [label, bad] of BAD) {
    trip({ url: bad });
    const response = await ask();
    const text = await response.text();
    if (["http", "credentials", "an IPv4 literal", "a .lan name", "a site-relative path"].includes(label)) console.log(`EVIDENCE gateway hero-source, the trip returns ${label}: HTTP ${response.status} body=${text}`);
    assert.equal(response.status, 502, label);
    assert.deepEqual(JSON.parse(text), { error: "UPSTREAM_ERROR" }, label);
  }
  trip({ url: 42 });
  assert.equal((await ask()).status, 502);
});
