import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import https from "node:https";

const PORT = Number(process.env.PORT || 4320);
const BIND_HOST = process.env.BIND_HOST || "127.0.0.1";
const CONTROL_PLANE_ORIGIN = required("CONTROL_PLANE_INTERNAL_ORIGIN").replace(/\/$/, "");
const EXCHANGE_KEY = required("RUNTIME_EXCHANGE_KEY");
// Per-trip exchange keys (docs/runtime-session-exchange.md, "Per-trip keys"). EXCHANGE_KEY is the
// control-plane key: it authenticates this gateway to the control plane and the control plane (and the
// worker's tools) to this gateway's own /internal/t/* routes, and nothing else. What a TRIP SITE is sent
// is a separate key per trip. OFF unless RUNTIME_TRIP_KEY_MASTER is set: unset, every trip is sent
// EXCHANGE_KEY, as before.
const TRIP_KEY_MASTER = process.env.RUNTIME_TRIP_KEY_MASTER || "";
const LEGACY_TRIP_KEY = process.env.RUNTIME_LEGACY_TRIP_KEY || "";
if (!TRIP_KEY_MASTER && LEGACY_TRIP_KEY) {
  // A legacy key with no master is a half-made change of keys, and nothing else would say so.
  console.error("runtime_gateway.trip_keys_off: RUNTIME_LEGACY_TRIP_KEY is set but RUNTIME_TRIP_KEY_MASTER is not; every trip is sent RUNTIME_EXCHANGE_KEY");
}
// With per-trip keys on, the three secrets must be three different values. A legacy key equal to the
// control-plane key leaves every legacy trip holding a credential the control plane and this gateway's own
// /internal/t/* routes accept, which is the exposure per-trip keys exist to end; a master equal to either
// would make every derived key a function of a key that is already shared. The rollout is therefore a
// ROTATION: the current key becomes the legacy key and a NEW exchange key goes to the API and this gateway
// (docs/runtime-session-exchange.md, "Rolling it out"). Refused at start, naming variables, never a value.
if (TRIP_KEY_MASTER) {
  const held = [["RUNTIME_EXCHANGE_KEY", EXCHANGE_KEY], ["RUNTIME_TRIP_KEY_MASTER", TRIP_KEY_MASTER], ["RUNTIME_LEGACY_TRIP_KEY", LEGACY_TRIP_KEY]].filter(([, value]) => value);
  const equal = [];
  for (let i = 0; i < held.length; i += 1) for (let j = i + 1; j < held.length; j += 1) if (held[i][1] === held[j][1]) equal.push(`${held[i][0]} and ${held[j][0]}`);
  if (equal.length) {
    const message = `${equal.join("; ")} hold the same value; with RUNTIME_TRIP_KEY_MASTER set the three must all differ (rotate RUNTIME_EXCHANGE_KEY: the current value becomes RUNTIME_LEGACY_TRIP_KEY and a new one goes to the API and the gateway)`;
    console.error(`runtime_gateway.trip_keys_not_distinct: ${message}`);
    throw new Error(message);
  }
}
const COOKIE_SECRET = required("RUNTIME_COOKIE_SECRET");
const PORTAL_ORIGIN = required("PORTAL_ORIGIN").replace(/\/$/, "");
const RUNTIME_ORIGIN = required("RUNTIME_ORIGIN").replace(/\/$/, "");
const secureCookie = RUNTIME_ORIGIN.startsWith("https://");
const routeCache = new Map();
// A hung control plane or trip must fail closed quickly, not hold every request open.
const UPSTREAM_TIMEOUT_MS = Math.max(50, Number(process.env.RUNTIME_UPSTREAM_TIMEOUT_MS ?? 5000) || 5000);
const timedFetch = (url, init = {}) => fetch(url, { ...init, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });

// The per-trip cookie is SameSite=Strict, so the portal and this origin must be
// the same SITE: from another site the browser stores the cookie after the launch
// POST but does not send it on the 303, and every launch would loop back to the
// portal. "Same site" here is the registrable domain, approximated by the last two
// hostname labels (three when the last two are a listed public suffix such as
// co.uk, named in RUNTIME_PUBLIC_SUFFIXES, comma separated); two non-DNS hosts
// (localhost, an IP address) are the same site only if the hostnames are equal.
// RUNTIME_SAME_SITE_OK=1 overrides a wrong guess, loudly.
export function registrableDomain(hostname, publicSuffixes = []) {
  const labels = hostname.toLowerCase().split(".");
  if (labels.length < 2 || /^[\d.]+$/.test(hostname) || hostname.includes(":") || hostname.startsWith("[")) return hostname.toLowerCase();
  const tail2 = labels.slice(-2).join(".");
  return publicSuffixes.includes(tail2) && labels.length >= 3 ? labels.slice(-3).join(".") : tail2;
}
export function sameSite(a, b, publicSuffixes = []) {
  return registrableDomain(new URL(a).hostname, publicSuffixes) === registrableDomain(new URL(b).hostname, publicSuffixes);
}
const publicSuffixes = String(process.env.RUNTIME_PUBLIC_SUFFIXES || "").split(",").map((v) => v.trim().toLowerCase()).filter(Boolean);
if (!sameSite(PORTAL_ORIGIN, RUNTIME_ORIGIN, publicSuffixes)) {
  if (process.env.RUNTIME_SAME_SITE_OK === "1") {
    console.error("runtime_gateway.cross_site_origins_allowed: PORTAL_ORIGIN and RUNTIME_ORIGIN are not the same site; RUNTIME_SAME_SITE_OK=1 is set, so launches will only work if the browser really treats them as same-site");
  } else {
    const message = "PORTAL_ORIGIN and RUNTIME_ORIGIN must be the same site (share a registrable domain): the trip cookie is SameSite=Strict and would not be sent after the launch, so every launch would loop. Set RUNTIME_PUBLIC_SUFFIXES if the shared domain sits under a public suffix such as co.uk, or RUNTIME_SAME_SITE_OK=1 to override.";
    console.error(`runtime_gateway.cross_site_origins: ${message}`);
    throw new Error(message);
  }
}

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function json(res, status, body) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { "content-type": "application/json", "content-length": data.length, "cache-control": "no-store" });
  res.end(data);
}

async function readRaw(req, limit = 32_768) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("BODY_TOO_LARGE");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJson(req, limit = 32_768) {
  return JSON.parse(await readRaw(req, limit) || "{}");
}

const cookieKey = createHash("sha256").update(COOKIE_SECRET).digest();
function encodeSession(payload) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", cookieKey, nonce);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  return `${nonce.toString("base64url")}.${ciphertext.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}`;
}
function decodeSession(raw) {
  if (!raw) return null;
  try {
    const [nonce, ciphertext, tag, extra] = raw.split(".");
    if (!nonce || !ciphertext || !tag || extra) return null;
    const decipher = createDecipheriv("aes-256-gcm", cookieKey, Buffer.from(nonce, "base64url"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    const payload = JSON.parse(Buffer.concat([
      decipher.update(Buffer.from(ciphertext, "base64url")), decipher.final(),
    ]).toString("utf8"));
    return payload.exp > Date.now() ? payload : null;
  } catch { return null; }
}
function cookieValue(req, name) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return decodeURIComponent(value.join("="));
  }
  return null;
}

async function controlPlane(path, init = {}) {
  const response = await timedFetch(`${CONTROL_PLANE_ORIGIN}${path}`, { ...init, headers: { ...init.headers, "x-api-key": EXCHANGE_KEY } });
  if (!response.ok) {
    const error = Object.assign(new Error("CONTROL_PLANE_REJECTED"), { statusCode: response.status });
    throw error;
  }
  return response.json();
}

// derive(master, trip_id) = hex(HMAC-SHA256(master, "kinerary-trip-exchange:v1:" + trip_id)). The worker
// computes the same value into a new trip's .env (test/fixtures/trip-key-vectors.json is read by both tests).
export function deriveTripKey(master, tripId) {
  return createHmac("sha256", master).update(`kinerary-trip-exchange:v1:${tripId}`).digest("hex");
}

// The key to send to ONE trip site, chosen by what the control plane recorded for that trip's route
// (`tripKey`), never by anything the client sent and never by what the trip answered. `tripId` is the id the
// route was looked up for. A trip that holds a key other than the one chosen answers 401 and that is the
// end of it: no second key is tried, so a trip cannot be made to ask for the legacy key.
// With a master set, anything but "derived" or "shared" (a kind this gateway does not know, or an older
// control plane that does not say) is refused rather than guessed, and so is a "shared" trip when there is
// no legacy key to send. Nothing is sent in any of those cases.
function tripKeyFor(tripId, route) {
  if (!TRIP_KEY_MASTER) return EXCHANGE_KEY;
  let reason;
  if (route?.tripKey === "derived") return deriveTripKey(TRIP_KEY_MASTER, tripId);
  if (route?.tripKey === "shared") {
    if (LEGACY_TRIP_KEY) return LEGACY_TRIP_KEY;
    reason = "shared_trip_no_legacy_key";
  } else reason = "route_key_kind_unknown";
  console.error(`runtime_gateway.trip_key_unavailable: trip=${tripId} reason=${reason}`);
  throw Object.assign(new Error("TRIP_KEY_UNAVAILABLE"), { statusCode: 503 });
}

async function routeFor(tripId) {
  const cached = routeCache.get(tripId);
  if (cached?.expiresAt > Date.now()) return cached.route;
  const route = await controlPlane(`/internal/runtime-routes/${encodeURIComponent(tripId)}`);
  routeCache.set(tripId, { route, expiresAt: Date.now() + 30_000 });
  return route;
}

// The browser lands here by a top-level form POST from the portal (no iframe,
// no postMessage), so every refusal is a small page that links back to the
// portal rather than raw JSON. Status codes stay uniform: a caller cannot tell
// "no such trip" from "bad grant" from "grant for another trip".
function launchRefused(res, status) {
  const body = Buffer.from(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Kinerary</title></head><body><p>This trip could not be opened.</p><p><a href="${PORTAL_ORIGIN}/trips">Return to Kinerary</a></p></body></html>`);
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "content-length": body.length, "cache-control": "no-store", "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'" });
  res.end(body);
}

// Only a browser navigation is sent to the portal. A script's fetch (or a
// frame, which nothing may create any more) keeps the 401 JSON.
function wantsPage(req) {
  const mode = req.headers["sec-fetch-mode"];
  if (mode) return mode === "navigate" && (req.headers["sec-fetch-dest"] || "document") === "document";
  return String(req.headers.accept || "").includes("text/html");
}

// One cookie per trip, name-scoped rather than path-scoped: a __Host- cookie
// must be Path=/ with no Domain, which also stops a sibling subdomain from
// planting (tossing) a session of its own. Plain http (local development) cannot
// carry the prefix.
function cookieName(tripId) {
  return `${secureCookie ? "__Host-" : ""}kit_rt_${tripId}`;
}

function sameKey(supplied) {
  const a = Buffer.from(String(supplied ?? "")), b = Buffer.from(EXCHANGE_KEY);
  return a.length === b.length && timingSafeEqual(a, b);
}

// The sealed cookie proves the portal once vouched for this person; the portal
// is asked again (at most every 30 s per launching portal session and trip) so that signing out of
// the portal, removing someone from the trip or disabling them ends the trip
// session too. A positive answer is cached, a negative one never is. When the
// control plane cannot be asked the answer is no: failing open here would turn
// an outage into a way to keep a revoked session.
const LIVE_FOR_MS = Math.max(0, Math.min(30_000, Number(process.env.RUNTIME_SESSION_CHECK_TTL_MS ?? 30_000) || 0));
const liveCache = new Map();
async function sessionLive(session) {
  if (typeof session.userId !== "string") return false;
  const sessionId = typeof session.sessionId === "string" ? session.sessionId : null;
  const role = typeof session.role === "string" ? session.role : null;
  const key = `${session.tripId}:${session.userId}:${sessionId}:${role}`;
  if ((liveCache.get(key) ?? 0) > Date.now()) return true;
  try {
    await controlPlane("/internal/runtime-sessions/check", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tripId: session.tripId, userId: session.userId, sessionId, role }) });
  } catch (error) {
    liveCache.delete(key);
    if (error?.message === "CONTROL_PLANE_REJECTED") return false;
    console.error("runtime_gateway.session_check_unavailable");
    return false;
  }
  liveCache.set(key, Date.now() + LIVE_FOR_MS);
  if (liveCache.size > 5000) for (const [k, expires] of liveCache) if (expires < Date.now()) liveCache.delete(k);
  return true;
}

// An owner or organizer whose way back to the dashboard did not survive the pin
// opens a trip with no "Organizer dashboard" menu entry and nothing anywhere
// saying why (2026-10-20, staging acceptance). Say so, once per launch: the
// reason and the origins, never the grant, a token or a cookie.
function logDashboardDropped(tripId, grant) {
  let reason = "absent";
  let received = "";
  if (typeof grant.dashboardUrl === "string") {
    reason = "not_this_portals_setup_page";
    try { received = ` received_origin=${new URL(grant.dashboardUrl).origin}`; } catch { reason = "unparseable"; }
  }
  console.error(`runtime_gateway.dashboard_url_dropped: trip=${tripId} role=${grant.role} reason=${reason} expected_origin=${PORTAL_ORIGIN}${received}`);
}

async function launch(req, res, tripId) {
  // A cross-site form POST carries no cookie of ours and no custom header, so
  // Origin is the only thing that says the portal sent it. Missing, "null"
  // (a no-referrer form, a sandboxed frame) or foreign: refuse before reading
  // the body or touching the grant.
  if (req.headers.origin !== PORTAL_ORIGIN) return launchRefused(res, 403);
  let token;
  try {
    const raw = await readRaw(req, 4096);
    const type = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
    // The portal's form is urlencoded. JSON stays only so a rollback to the
    // previous portal build still launches; every other type (text/plain is
    // what a cross-site form can send without a preflight) is refused.
    if (type === "application/x-www-form-urlencoded") token = new URLSearchParams(raw).get("token");
    else if (type === "application/json") token = JSON.parse(raw || "{}").token;
    else return launchRefused(res, 400);
  } catch { return launchRefused(res, 400); }
  if (typeof token !== "string" || !token || token.length > 256) return launchRefused(res, 400);
  const grant = await controlPlane("/internal/runtime-launch/consume", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) });
  if (grant.tripId !== tripId || grant.audience !== "runtime_gateway") return launchRefused(res, 401);
  const route = await routeFor(tripId);
  const identity = { tripId, userId: grant.userId, role: grant.role, runtimeUsername: grant.runtimeUsername };
  // The control plane builds the dashboard URL from its own configuration; the
  // trip validates its shape again before it will serve it to an owner or organizer.
  // Only this deployment's own portal can be the way back: the URL must be exactly
  // PORTAL_ORIGIN + the trip's setup path, whatever the control plane sent.
  if (grant.dashboardUrl === `${PORTAL_ORIGIN}/trips/${tripId}/setup`) identity.dashboardUrl = grant.dashboardUrl;
  else if (grant.role === "owner" || grant.role === "organizer") logDashboardDropped(tripId, grant);
  const sessionResponse = await timedFetch(`${route.upstreamOrigin}${route.upstreamBasePath}/api/internal/control-plane/session`, {
    method: "POST", headers: { "content-type": "application/json", "x-api-key": tripKeyFor(tripId, route) },
    body: JSON.stringify(identity),
  });
  if (!sessionResponse.ok) return launchRefused(res, [400, 401, 403].includes(sessionResponse.status) ? 401 : 503);
  const runtime = await sessionResponse.json();
  if (typeof runtime.token !== "string") return launchRefused(res, 503);
  const value = encodeSession({ tripId, userId: grant.userId, sessionId: typeof grant.sessionId === "string" ? grant.sessionId : null, role: typeof grant.role === "string" ? grant.role : null, token: runtime.token, exp: Date.now() + 12 * 60 * 60 * 1000 });
  // Strict: the launch POST and the 303 that follows it come from the portal,
  // which must be same-site with this origin (docs/runtime-session-exchange.md).
  const attributes = [`${cookieName(tripId)}=${encodeURIComponent(value)}`, "Path=/", "HttpOnly", "SameSite=Strict", "Max-Age=43200"];
  if (secureCookie) attributes.push("Secure");
  // 303 turns the POST into a GET of the trip. The grant is in no URL.
  res.writeHead(303, { location: `/t/${tripId}/`, "set-cookie": attributes.join("; "), "cache-control": "no-store", "referrer-policy": "no-referrer" });
  res.end();
}

async function provisionParticipant(req, res, tripId) {
  if (!sameKey(req.headers["x-api-key"])) return json(res, 401, { error: "AUTHENTICATION_REQUIRED" });
  if (!/^trip_[A-Za-z0-9]{8,64}$/.test(tripId)) return json(res, 404, { error: "NOT_FOUND" });
  const route = await routeFor(tripId);
  const body = await readJson(req);
  if (body.tripId !== tripId) return json(res, 400, { error: "INVALID_REQUEST" });
  const response = await timedFetch(`${route.upstreamOrigin}${route.upstreamBasePath}/api/internal/control-plane/participants`, {
    method: "POST", headers: { "content-type": "application/json", "x-api-key": tripKeyFor(tripId, route) }, body: JSON.stringify(body),
  });
  const payload = await response.text();
  res.writeHead(response.status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(payload);
}

async function participantExists(req, res, tripId, runtimeUsername) {
  if (!sameKey(req.headers["x-api-key"])) return json(res, 401, { error: "AUTHENTICATION_REQUIRED" });
  if (!/^trip_[A-Za-z0-9]{8,64}$/.test(tripId)) return json(res, 404, { error: "NOT_FOUND" });
  if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(runtimeUsername)) return json(res, 400, { error: "INVALID_REQUEST" });
  const route = await routeFor(tripId);
  const response = await timedFetch(`${route.upstreamOrigin}${route.upstreamBasePath}/api/internal/control-plane/participants/${encodeURIComponent(runtimeUsername)}`, {
    method: "GET", headers: { "x-api-key": tripKeyFor(tripId, route), "x-control-plane-trip-id": tripId },
  });
  const payload = await response.text();
  res.writeHead(response.status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(payload);
}

// The group line's read (video Release 1C): the control plane asks what changed in a trip's plan since the
// revision the group last heard about. The control plane never holds a trip's key, so it asks HERE, with
// RUNTIME_EXCHANGE_KEY like the participant routes, and this gateway reads the trip's own site with the key the
// ROUTE says that trip holds (tripKeyFor). Only `since` is carried over, and only in the shape the site accepts
// (server/living-journey.js REVISION_ID_RE). The answer is JSON passed through at the site's status; a redirect
// is never followed (the trip's key rides this request and goes nowhere else) and is a 502, as is a body over
// PLAN_CHANGES_MAX_BYTES (the same cap the poller applies) or a 2xx that is not JSON.
const PLAN_CHANGES_MAX_BYTES = 512 * 1024;
const REVISION_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;

async function readCapped(response, limit) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) { await response.body?.cancel().catch(() => {}); return null; }
  const chunks = [];
  let size = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > limit) { await response.body.cancel().catch(() => {}); return null; }
      chunks.push(chunk);
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function planChanges(req, res, tripId, searchParams) {
  if (!sameKey(req.headers["x-api-key"])) return json(res, 401, { error: "AUTHENTICATION_REQUIRED" });
  if (!/^trip_[A-Za-z0-9]{8,64}$/.test(tripId)) return json(res, 404, { error: "NOT_FOUND" });
  const sinceValues = searchParams.getAll("since");
  if (sinceValues.length > 1 || (sinceValues.length === 1 && !REVISION_ID_RE.test(sinceValues[0]))) return json(res, 400, { error: "INVALID_REQUEST" });
  const route = await routeFor(tripId);
  const key = tripKeyFor(tripId, route); // throws 503 before any request to the trip
  const query = sinceValues.length ? `?since=${encodeURIComponent(sinceValues[0])}` : "";
  const response = await timedFetch(`${route.upstreamOrigin}${route.upstreamBasePath}/api/internal/control-plane/plan-changes${query}`, {
    method: "GET", redirect: "manual",
    headers: { "x-api-key": key, "x-control-plane-trip-id": tripId, accept: "application/json" },
  });
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    console.error(`runtime_gateway.plan_changes_redirect: trip=${tripId} status=${response.status}`);
    return json(res, 502, { error: "UPSTREAM_REDIRECT" });
  }
  const payload = await readCapped(response, PLAN_CHANGES_MAX_BYTES);
  if (payload === null) {
    console.error(`runtime_gateway.plan_changes_body_too_large: trip=${tripId}`);
    return json(res, 502, { error: "UPSTREAM_BODY_TOO_LARGE" });
  }
  let parsedOk = true;
  try { JSON.parse(payload); } catch { parsedOk = false; }
  if (!parsedOk) {
    // A site's own error page keeps its status; a 2xx that is not an answer is the gateway's 502.
    if (response.ok) return json(res, 502, { error: "UPSTREAM_NOT_JSON" });
    return json(res, response.status, { error: "UPSTREAM_ERROR" });
  }
  res.writeHead(response.status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(payload);
}

// The flight line's read (docs/specs/sprint-9/x-flight-status-watch.md, AC-21): exactly as plan-changes above, for the one route
// that answers "what flight changes are there after change N". The caller's exchange key is checked, the trip is read with ITS
// OWN key (tripKeyFor throws 503 before any request), only `since` is forwarded and only as 1 to 12 digits, a redirect, an
// oversized body or a 2xx that is not JSON is the gateway's 502.
const FLIGHT_SINCE_RE = /^\d{1,12}$/;
async function flightChanges(req, res, tripId, searchParams) {
  if (!sameKey(req.headers["x-api-key"])) return json(res, 401, { error: "AUTHENTICATION_REQUIRED" });
  if (!/^trip_[A-Za-z0-9]{8,64}$/.test(tripId)) return json(res, 404, { error: "NOT_FOUND" });
  const sinceValues = searchParams.getAll("since");
  if (sinceValues.length > 1 || (sinceValues.length === 1 && !FLIGHT_SINCE_RE.test(sinceValues[0]))) return json(res, 400, { error: "INVALID_REQUEST" });
  const route = await routeFor(tripId);
  const key = tripKeyFor(tripId, route);
  const query = sinceValues.length ? `?since=${sinceValues[0]}` : "";
  const response = await timedFetch(`${route.upstreamOrigin}${route.upstreamBasePath}/api/internal/control-plane/flight-changes${query}`, {
    method: "GET", redirect: "manual",
    headers: { "x-api-key": key, "x-control-plane-trip-id": tripId, accept: "application/json" },
  });
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    console.error(`runtime_gateway.flight_changes_redirect: trip=${tripId} status=${response.status}`);
    return json(res, 502, { error: "UPSTREAM_REDIRECT" });
  }
  const payload = await readCapped(response, PLAN_CHANGES_MAX_BYTES);
  if (payload === null) {
    console.error(`runtime_gateway.flight_changes_body_too_large: trip=${tripId}`);
    return json(res, 502, { error: "UPSTREAM_BODY_TOO_LARGE" });
  }
  let parsedOk = true;
  try { JSON.parse(payload); } catch { parsedOk = false; }
  if (!parsedOk) {
    if (response.ok) return json(res, 502, { error: "UPSTREAM_NOT_JSON" });
    return json(res, response.status, { error: "UPSTREAM_ERROR" });
  }
  res.writeHead(response.status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(payload);
}

// The shared flight service (docs/specs/sprint-9/x-flight-status-service.md): the control plane asks a trip's site which flights it
// wants looked up, and posts what the provider said. Exactly as the routes above: the exchange key is checked, the trip is read
// with ITS OWN key, a redirect or an oversized or non-JSON answer is a 502. The POST body is built HERE from the path's trip id and
// a closed set of fields (the site's gate takes the trip id from a POST's body): a caller cannot name another trip or add a field.
const FLIGHT_FEED_BODY_MAX_BYTES = 192 * 1024;
const FLIGHT_FEED_IDENT_RE = /^[A-Z0-9]{2,3}\d{1,4}$/;
const FLIGHT_FEED_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const FLIGHT_FEED_ERROR_RE = /^[A-Z0-9_]{1,40}$/;
async function flightWatchFeed(req, res, tripId, action) {
  if (!sameKey(req.headers["x-api-key"])) return json(res, 401, { error: "AUTHENTICATION_REQUIRED" });
  if (!/^trip_[A-Za-z0-9]{8,64}$/.test(tripId)) return json(res, 404, { error: "NOT_FOUND" });
  let body = null;
  if (action === "observations") {
    let given;
    try { given = await readJson(req, FLIGHT_FEED_BODY_MAX_BYTES); }
    catch (error) { return json(res, error?.message === "BODY_TOO_LARGE" ? 413 : 400, { error: error?.message === "BODY_TOO_LARGE" ? "BODY_TOO_LARGE" : "INVALID_REQUEST" }); }
    if (!given || typeof given !== "object" || Array.isArray(given)
      || typeof given.identifier !== "string" || !FLIGHT_FEED_IDENT_RE.test(given.identifier)
      || typeof given.date_from !== "string" || !FLIGHT_FEED_DAY_RE.test(given.date_from)
      || !(given.flights === undefined || (Array.isArray(given.flights) && given.flights.length <= 10 && given.flights.every((f) => f && typeof f === "object" && !Array.isArray(f))))
      || !(given.error === undefined || (typeof given.error === "string" && FLIGHT_FEED_ERROR_RE.test(given.error)))) {
      return json(res, 400, { error: "INVALID_REQUEST" });
    }
    body = { tripId, identifier: given.identifier, date_from: given.date_from, flights: given.flights ?? [], ...(given.error ? { error: given.error } : {}) };
  } else {
    req.resume(); // nothing is read from a GET
  }
  const route = await routeFor(tripId);
  const key = tripKeyFor(tripId, route); // throws 503 before any request to the trip
  const response = await timedFetch(`${route.upstreamOrigin}${route.upstreamBasePath}/api/internal/control-plane/flight-watch/${action}`, {
    method: body ? "POST" : "GET", redirect: "manual",
    headers: { "x-api-key": key, "x-control-plane-trip-id": tripId, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    console.error(`runtime_gateway.flight_watch_redirect: trip=${tripId} status=${response.status}`);
    return json(res, 502, { error: "UPSTREAM_REDIRECT" });
  }
  const payload = await readCapped(response, PLAN_CHANGES_MAX_BYTES);
  if (payload === null) {
    console.error(`runtime_gateway.flight_watch_body_too_large: trip=${tripId}`);
    return json(res, 502, { error: "UPSTREAM_BODY_TOO_LARGE" });
  }
  let parsedOk = true;
  try { JSON.parse(payload); } catch { parsedOk = false; }
  if (!parsedOk) {
    if (response.ok) return json(res, 502, { error: "UPSTREAM_NOT_JSON" });
    return json(res, response.status, { error: "UPSTREAM_ERROR" });
  }
  res.writeHead(response.status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(payload);
}

// The trip group's photo (docs/specs/sprint-9/x-trip-group-photo.md): the control plane CLAIMS the newest pending request
// (and the logo as a PNG) and REPORTS how it ended. Two POSTs, both on the exchange key like the routes above; this
// gateway reads the trip's own site with that trip's key (tripKeyFor) and nothing else is carried over. The site's gate
// takes the trip id from the BODY of a POST (server/control-plane-auth.js), so the body sent is built HERE from the path's
// trip id and a closed set of fields: a caller cannot name another trip, or add a field the site did not ask for.
// The answer is JSON passed through at the site's status; a redirect is never followed (502), and a body over
// GROUP_PHOTO_MAX_BYTES (a 640x640 PNG is at most ~1.7 MB raw, ~2.3 MB as base64; the poller applies the same cap) or a
// 2xx that is not JSON is a 502.
const GROUP_PHOTO_MAX_BYTES = 3 * 1024 * 1024;
const GROUP_PHOTO_RESULTS = new Set(["done", "bot_lacks_rights", "no_group", "no_logo", "failed"]);

async function groupPhoto(req, res, tripId, action) {
  if (!sameKey(req.headers["x-api-key"])) return json(res, 401, { error: "AUTHENTICATION_REQUIRED" });
  if (!/^trip_[A-Za-z0-9]{8,64}$/.test(tripId)) return json(res, 404, { error: "NOT_FOUND" });
  let body = { tripId };
  if (action === "result") {
    let given;
    try { given = await readJson(req, 4096); } catch { return json(res, 400, { error: "INVALID_REQUEST" }); }
    if (!given || typeof given !== "object" || Array.isArray(given)) return json(res, 400, { error: "INVALID_REQUEST" });
    const detail = given.detail ?? null;
    if (!Number.isInteger(given.request_id) || given.request_id < 1 || !GROUP_PHOTO_RESULTS.has(given.status)
      || typeof given.claim_token !== "string" || !/^[0-9a-f]{24}$/.test(given.claim_token)
      || (detail !== null && (typeof detail !== "string" || detail.length > 300))) {
      return json(res, 400, { error: "INVALID_REQUEST" });
    }
    body = { tripId, request_id: given.request_id, claim_token: given.claim_token, status: given.status, detail };
  } else {
    req.resume(); // nothing is read from a claim
  }
  const route = await routeFor(tripId);
  const key = tripKeyFor(tripId, route); // throws 503 before any request to the trip
  const response = await timedFetch(`${route.upstreamOrigin}${route.upstreamBasePath}/api/internal/control-plane/group-photo/${action}`, {
    method: "POST", redirect: "manual",
    headers: { "x-api-key": key, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    console.error(`runtime_gateway.group_photo_redirect: trip=${tripId} status=${response.status}`);
    return json(res, 502, { error: "UPSTREAM_REDIRECT" });
  }
  const payload = await readCapped(response, GROUP_PHOTO_MAX_BYTES);
  if (payload === null) {
    console.error(`runtime_gateway.group_photo_body_too_large: trip=${tripId}`);
    return json(res, 502, { error: "UPSTREAM_BODY_TOO_LARGE" });
  }
  let parsedOk = true;
  try { JSON.parse(payload); } catch { parsedOk = false; }
  if (!parsedOk) {
    if (response.ok) return json(res, 502, { error: "UPSTREAM_NOT_JSON" });
    return json(res, response.status, { error: "UPSTREAM_ERROR" });
  }
  res.writeHead(response.status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(payload);
}

// A trip's feature switches, pushed to its running site (docs/specs/sprint-9/567-feature-switches.md, S3; owner's decision 2026-12-09:
// the dashboard's switch is the one control, and this is the ONE route a site gained for it). One POST on the exchange key, shaped like the
// group photo's: the control plane sends the RESOLVED value of each site switch, this gateway reaches the trip's own site with the key the
// ROUTE says that trip holds (tripKeyFor), and the body sent is built HERE from the path's trip id and a shape-checked map: a name that
// matches the registry's pattern and a boolean value, at most FEATURE_PUSH_MAX entries, nothing else carried over. Whether a name is
// REGISTERED is the site's check (it holds the registry; this package does not). The ANSWER is built here from a closed set: for 200 only
// { ok, changed } (a count), otherwise one fixed word; a redirect is never followed (502).
//   POST /internal/t/<trip>/features   { switches: { <name>: true|false, ... } }   200 { ok, changed } | 400 | 403 TRIP_MISMATCH | 404 | 503 | 502
const FEATURE_PUSH_BODY_MAX_BYTES = 8192;
const FEATURE_PUSH_ANSWER_MAX_BYTES = 4096;
const FEATURE_PUSH_MAX = 100;
const FEATURE_NAME = /^[a-z][a-z0-9_]{2,40}$/;
async function tripFeaturesRoute(req, res, tripId) {
  if (!sameKey(req.headers["x-api-key"])) return json(res, 401, { error: "AUTHENTICATION_REQUIRED" });
  if (!/^trip_[A-Za-z0-9]{8,64}$/.test(tripId)) return json(res, 404, { error: "NOT_FOUND" });
  let given;
  try { given = await readJson(req, FEATURE_PUSH_BODY_MAX_BYTES); }
  catch (error) { return json(res, error?.message === "BODY_TOO_LARGE" ? 413 : 400, { error: error?.message === "BODY_TOO_LARGE" ? "BODY_TOO_LARGE" : "INVALID_REQUEST" }); }
  if (!given || typeof given !== "object" || Array.isArray(given)) return json(res, 400, { error: "INVALID_REQUEST" });
  // The trip id may be in the body (optional); if it is there it must be the path's.
  if (given.tripId !== undefined && given.tripId !== tripId) return json(res, 400, { error: "INVALID_REQUEST" });
  const givenSwitches = given.switches;
  if (!givenSwitches || typeof givenSwitches !== "object" || Array.isArray(givenSwitches)) return json(res, 400, { error: "INVALID_REQUEST" });
  const names = Object.keys(givenSwitches);
  if (names.length === 0 || names.length > FEATURE_PUSH_MAX) return json(res, 400, { error: "INVALID_REQUEST" });
  const switches = {};
  for (const name of names) {
    if (!FEATURE_NAME.test(name) || typeof givenSwitches[name] !== "boolean") return json(res, 400, { error: "INVALID_REQUEST" });
    switches[name] = givenSwitches[name];
  }
  const route = await routeFor(tripId);
  const key = tripKeyFor(tripId, route); // throws 503 before any request to the trip
  let response;
  try {
    response = await fetch(`${route.upstreamOrigin}${route.upstreamBasePath}/api/internal/control-plane/features`, {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      headers: { "content-type": "application/json", "x-api-key": key, accept: "application/json" },
      body: JSON.stringify({ tripId, switches }),
    });
  } catch { return json(res, 502, { error: "UPSTREAM_ERROR" }); }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    console.error(`runtime_gateway.trip_features_redirect: trip=${tripId} status=${response.status}`);
    return json(res, 502, { error: "UPSTREAM_REDIRECT" });
  }
  const type = String(response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  let small = null;
  if (type === "application/json") small = await readCapped(response, FEATURE_PUSH_ANSWER_MAX_BYTES);
  else await response.body?.cancel().catch(() => {});
  let answer = null;
  try { answer = JSON.parse(small ?? ""); } catch { answer = null; }
  if (response.status === 200 && answer && typeof answer === "object" && answer.ok === true) {
    return json(res, 200, { ok: true, changed: Number.isInteger(answer.changed) && answer.changed >= 0 && answer.changed <= FEATURE_PUSH_MAX ? answer.changed : 0 });
  }
  if (response.status === 404) return json(res, 404, { error: "NOT_FOUND" });
  if (response.status === 403 && answer?.error === "TRIP_MISMATCH") return json(res, 403, { error: "TRIP_MISMATCH" });
  if (response.status === 503 && answer?.error === "RUNTIME_IDENTITY_NOT_CONFIGURED") return json(res, 503, { error: "RUNTIME_IDENTITY_NOT_CONFIGURED" });
  if (response.status === 400) return json(res, 400, { error: "INVALID_REQUEST" });
  console.error(`runtime_gateway.trip_features_unusable: trip=${tripId} status=${response.status}`);
  return json(res, 502, { error: "UPSTREAM_ERROR" });
}

// A trip's photos into its owner's photo library (docs/specs/sprint-9/699-user-photo-library.md, S2a). Two POSTs shaped like the
// group photo's, on the exchange key: the control plane CLAIMS the trip's oldest pending job (with the stored original, base64, for an
// upload) and REPORTS how it ended. This gateway reads the trip's own site with that trip's key (tripKeyFor) and nothing else is
// carried over: the body sent is built HERE from the path's trip id and a closed set of fields, so a caller cannot name another trip
// or add a field the site did not ask for. A claim's answer is capped at 28 MiB (a 20 MiB photo is ~26.7 MiB of base64) and waits as
// long as a photo upload does; a result is capped at 4 KiB. The answer is JSON passed through at the site's status; a redirect is
// never followed (502), and a body over the cap or a 2xx that is not JSON is a 502. No library credential passes through here.
const PHOTO_LIBRARY_CLAIM_MAX_BYTES = 28 * 1024 * 1024;
const PHOTO_LIBRARY_RESULT_BODY_MAX_BYTES = 4096;
const PHOTO_LIBRARY_STATUSES = new Set(["done", "failed", "skipped"]);
const REF_RE = /^[A-Za-z0-9_-]{1,128}$/;
const REASON_RE = /^[A-Za-z0-9_-]{1,64}$/;
const httpsWithoutCredentials = (v) => {
  if (typeof v !== "string" || v.length > 500 || /\s/.test(v)) return false;
  try { const u = new URL(v); return u.protocol === "https:" && !u.username && !u.password && u.hostname !== ""; } catch { return false; }
};
const nullOr = (value, ok) => value === null || value === undefined || ok(value);

async function photoLibrary(req, res, tripId, action) {
  if (!sameKey(req.headers["x-api-key"])) return json(res, 401, { error: "AUTHENTICATION_REQUIRED" });
  if (!/^trip_[A-Za-z0-9]{8,64}$/.test(tripId)) return json(res, 404, { error: "NOT_FOUND" });
  let body = { tripId };
  if (action === "result") {
    let given;
    try { given = await readJson(req, PHOTO_LIBRARY_RESULT_BODY_MAX_BYTES); }
    catch (error) { return json(res, error?.message === "BODY_TOO_LARGE" ? 413 : 400, { error: error?.message === "BODY_TOO_LARGE" ? "BODY_TOO_LARGE" : "INVALID_REQUEST" }); }
    if (!given || typeof given !== "object" || Array.isArray(given)) return json(res, 400, { error: "INVALID_REQUEST" });
    if (!Number.isInteger(given.job_id) || given.job_id < 1 || !PHOTO_LIBRARY_STATUSES.has(given.status)
      || typeof given.claim_token !== "string" || !/^[0-9a-f]{24}$/.test(given.claim_token)
      || !nullOr(given.library_ref, (v) => typeof v === "string" && REF_RE.test(v))
      || !nullOr(given.album_ref, (v) => typeof v === "string" && REF_RE.test(v))
      || !nullOr(given.share_url, (v) => httpsWithoutCredentials(v))
      || !nullOr(given.reason, (v) => typeof v === "string" && REASON_RE.test(v))) {
      return json(res, 400, { error: "INVALID_REQUEST" });
    }
    body = {
      tripId, job_id: given.job_id, claim_token: given.claim_token, status: given.status,
      library_ref: given.library_ref ?? null, album_ref: given.album_ref ?? null, share_url: given.share_url ?? null, reason: given.reason ?? null,
    };
  } else {
    req.resume(); // nothing is read from a claim
  }
  const route = await routeFor(tripId);
  const key = tripKeyFor(tripId, route); // throws 503 before any request to the trip
  const response = await fetch(`${route.upstreamOrigin}${route.upstreamBasePath}/api/internal/control-plane/photo-library/${action}`, {
    method: "POST", redirect: "manual", signal: AbortSignal.timeout(action === "claim" ? PHOTO_UPSTREAM_TIMEOUT_MS : UPSTREAM_TIMEOUT_MS),
    headers: { "x-api-key": key, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    console.error(`runtime_gateway.photo_library_redirect: trip=${tripId} status=${response.status}`);
    return json(res, 502, { error: "UPSTREAM_REDIRECT" });
  }
  const payload = await readCapped(response, action === "claim" ? PHOTO_LIBRARY_CLAIM_MAX_BYTES : PHOTO_ANSWER_MAX_BYTES);
  if (payload === null) {
    console.error(`runtime_gateway.photo_library_body_too_large: trip=${tripId}`);
    return json(res, 502, { error: "UPSTREAM_BODY_TOO_LARGE" });
  }
  let parsedOk = true;
  try { JSON.parse(payload); } catch { parsedOk = false; }
  if (!parsedOk) {
    if (response.ok) return json(res, 502, { error: "UPSTREAM_NOT_JSON" });
    return json(res, response.status, { error: "UPSTREAM_ERROR" });
  }
  res.writeHead(response.status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(payload);
}

// The relay's photos from a trip's group (docs/specs/sprint-9/x-trip-photos-and-moments.md, Part B). Three server-to-server routes,
// shaped like the participant routes above: the caller proves itself with RUNTIME_EXCHANGE_KEY (the relay holds it as the portal does),
// and this gateway reaches the trip's own site with the key the ROUTE says that trip holds (tripKeyFor) - the control-plane key is
// never sent to a trip, and a trip's key is never sent anywhere but its own site. A redirect is never followed.
//   POST /internal/t/<trip>/photos         one photo, JSON with the bytes in base64 and `tripId` in the body (the site checks it)
//   GET  /internal/t/<trip>/photo-settings the two organizer settings and whether the group was told
//   POST /internal/t/<trip>/photo-notice   the group was told
//   POST /internal/t/<trip>/photo-captions a caption for photos already saved from the chat (by their message keys)
//   POST /internal/t/<trip>/trip-details   the trip's name, from the dashboard's Edit trip (same shape: the trip id in the body, the trip's own key)
// A photo is far larger than the other bodies (a 20 MB photo is ~27 MB of base64), so it has its own cap and its own, longer, wait.
const PHOTO_BODY_MAX_BYTES = 28 * 1024 * 1024;
const PHOTO_UPSTREAM_TIMEOUT_MS = Math.max(50, Number(process.env.RUNTIME_PHOTO_TIMEOUT_MS ?? 30_000) || 30_000);
const PHOTO_ANSWER_MAX_BYTES = 64 * 1024;
async function tripPhotoRoute(req, res, tripId, { method, upstreamPath, bodyLimit, timeoutMs }) {
  if (!sameKey(req.headers["x-api-key"])) return json(res, 401, { error: "AUTHENTICATION_REQUIRED" });
  if (!/^trip_[A-Za-z0-9]{8,64}$/.test(tripId)) return json(res, 404, { error: "NOT_FOUND" });
  let body = null;
  if (method === "POST") {
    try { body = await readJson(req, bodyLimit); }
    catch (error) { return json(res, error?.message === "BODY_TOO_LARGE" ? 413 : 400, { error: error?.message === "BODY_TOO_LARGE" ? "BODY_TOO_LARGE" : "INVALID_REQUEST" }); }
    if (!body || typeof body !== "object" || body.tripId !== tripId) return json(res, 400, { error: "INVALID_REQUEST" });
  }
  const route = await routeFor(tripId);
  const key = tripKeyFor(tripId, route); // throws 503 before any request to the trip
  const response = await fetch(`${route.upstreamOrigin}${route.upstreamBasePath}${upstreamPath}`, {
    method, redirect: "manual", signal: AbortSignal.timeout(timeoutMs),
    headers: method === "POST"
      ? { "content-type": "application/json", "x-api-key": key }
      : { "x-api-key": key, "x-control-plane-trip-id": tripId, accept: "application/json" },
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
  });
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    console.error(`runtime_gateway.trip_photo_redirect: trip=${tripId} status=${response.status}`);
    return json(res, 502, { error: "UPSTREAM_REDIRECT" });
  }
  const payload = await readCapped(response, PHOTO_ANSWER_MAX_BYTES);
  if (payload === null) return json(res, 502, { error: "UPSTREAM_BODY_TOO_LARGE" });
  res.writeHead(response.status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(payload);
}

// The trip's hero photo for the organizer dashboard (docs/specs/sprint-9/x-dashboard-user-pages.md, S2).
//   GET /internal/t/<trip>/hero   the site's current hero, as image bytes
// Shaped like photo-settings (exchange key in, the trip's OWN key out, no redirect followed), but the answer is bytes, so it is
// checked here rather than passed through: one of the four image types the dashboard shows, at most HERO_MAX_BYTES, and the
// focal point as two numbers in 0..1. The response headers are built here; nothing the trip sent is forwarded as it came, and a
// failure at the trip is one fixed body that carries none of what the trip said.
const HERO_MAX_BYTES = 8 * 1024 * 1024;
const HERO_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/avif"]);

// The relay's live group chat (docs/specs/sprint-9/x-web-group-chat.md, S5). Six server-to-server routes on the exchange key, shaped
// like the photo routes above: this gateway reaches the trip's own site with the key the ROUTE says that trip holds (tripKeyFor), the
// control-plane key is never sent to a trip, a redirect is never followed, and what is sent upstream is built HERE from the path's
// trip id and a closed set of fields (never the raw path, query or body), so a caller cannot name another trip or add a field.
//   GET   /internal/t/<trip>/chat/pending?after&wait   long-poll for the room's new member messages
//   POST  /internal/t/<trip>/chat/ack                  {seq, read_attachments?}
//   POST  /internal/t/<trip>/chat/state                {seq, relay_state}
//   POST  /internal/t/<trip>/chat/messages             {text, request_id, reply_to_seq?, conversation_id?}
//   PATCH /internal/t/<trip>/chat/messages/<seq>       {text, conversation_id?}
//   (`conversation_id`: a private conversation's answer or edit, #915 S3. Passed as given; the SITE binds it to the turn and refuses a mismatch.)
//   POST  /internal/t/<trip>/chat/typing               {seconds}
//   POST  /internal/t/<trip>/chat/status               {key, seconds} | {key: null}   the room's status line (the relay's "one moment")
//   GET   /internal/t/<trip>/chat/media/<id>           one attachment's bytes, binary (S7; see tripChatMedia below)
// AC-16: a caller without the exchange key, a malformed or unknown trip id, a path or method
// that is not one of the six, and a site that refuses the key or the trip id, are all refused with a status and NO body: nothing here
// says which of them it was. Answers the site gives (409 feature_off, 400, 404, ...) pass through as JSON at its status.
// AC-17: every route has its own timeout and size caps. The long-poll's timeout is the wait it asked for plus CHAT_POLL_GRACE_MS (so it
// outlives UPSTREAM_TIMEOUT_MS, which would cut every wait past five seconds); its answer cap is 256 KB, which the site's own page bound
// (200 KB) stays under. A request body may carry `tripId`, optional: if it is there it must be the path's trip. The caller going away
// ends the upstream request.
const CHAT_POLL_GRACE_MS = Math.max(50, Number(process.env.RUNTIME_CHAT_POLL_GRACE_MS ?? 10_000) || 10_000);
const CHAT_SEND_TIMEOUT_MS = Math.max(50, Number(process.env.RUNTIME_CHAT_SEND_TIMEOUT_MS ?? 10_000) || 10_000);
const CHAT_WAIT_MAX_SECONDS = 25;
const CHAT_POLL_ANSWER_MAX_BYTES = 256 * 1024;
const CHAT_SMALL_ANSWER_MAX_BYTES = 4096;
const CHAT_ROUTES = {
  ack: { method: "POST", fields: ["seq", "read_attachments"], bodyLimit: 2048 },
  state: { method: "POST", fields: ["seq", "relay_state"], bodyLimit: 1024 },
  messages: { method: "POST", fields: ["text", "request_id", "reply_to_seq", "conversation_id"], bodyLimit: 32 * 1024, timeoutMs: CHAT_SEND_TIMEOUT_MS },
  edit: { method: "PATCH", fields: ["text", "conversation_id"], bodyLimit: 32 * 1024, timeoutMs: CHAT_SEND_TIMEOUT_MS },
  // A picture the companion made (the relay's map snapshot): a PNG of at most 2 MB, as base64, which the site checks by its own bytes.
  // `map` (#879): the places behind the picture, `{places: [...]}`. Passed as given: the SITE validates and caps it, and a site from before
  // it answers 400, on which the relay posts the picture alone.
  images: { method: "POST", fields: ["request_id", "png_base64", "reply_to_seq", "map"], bodyLimit: 3 * 1024 * 1024, timeoutMs: CHAT_SEND_TIMEOUT_MS },
  typing: { method: "POST", fields: ["seconds"], bodyLimit: 1024 },
  status: { method: "POST", fields: ["key", "seconds"], bodyLimit: 1024 },
};

function refuseWithoutBody(req, res, status) {
  req.resume();
  res.writeHead(status, { "content-length": 0, "cache-control": "no-store" });
  res.end();
}

// One attachment's bytes for the relay (x-web-group-chat S7, AC-26). The only binary route here: the site answers with the file itself,
// this gateway reads it up to CHAT_MEDIA_MAX_BYTES (the site's own upload cap) within CHAT_MEDIA_TIMEOUT_MS and hands it on with the
// type the site SNIFFED (a value that is not a plain mime type becomes octet-stream) and `nosniff`. The id is 32 lowercase hex characters,
// matched by the caller before this runs, so nothing of the request reaches the upstream path but those characters. Refusals are the
// chat routes': no key, an unknown trip and a site that refuses the key or the trip id are a status and NO body; a redirect is never followed.
const CHAT_MEDIA_MAX_BYTES = 25 * 1024 * 1024;
const CHAT_MEDIA_TIMEOUT_MS = Math.max(50, Number(process.env.RUNTIME_CHAT_MEDIA_TIMEOUT_MS ?? 30_000) || 30_000);
const CHAT_MEDIA_MIME = /^[a-z0-9][a-z0-9.+-]{0,60}\/[a-z0-9][a-z0-9.+-]{0,100}(; charset=utf-8)?$/;

async function readCappedBytes(response, limit) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) { await response.body?.cancel().catch(() => {}); return null; }
  const chunks = [];
  let size = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > limit) { await response.body.cancel().catch(() => {}); return null; }
      chunks.push(chunk);
    }
  }
  return Buffer.concat(chunks);
}
const focalHeader = (value) => (typeof value === "string" && /^(?:0(?:\.\d{1,6})?|1(?:\.0{1,6})?)$/.test(value) ? value : null);
async function tripHeroRoute(req, res, tripId) {
  if (!sameKey(req.headers["x-api-key"])) return json(res, 401, { error: "AUTHENTICATION_REQUIRED" });
  if (!/^trip_[A-Za-z0-9]{8,64}$/.test(tripId)) return json(res, 404, { error: "NOT_FOUND" });
  const route = await routeFor(tripId);
  const key = tripKeyFor(tripId, route); // throws 503 before any request to the trip
  const response = await fetch(`${route.upstreamOrigin}${route.upstreamBasePath}/api/internal/control-plane/hero`, {
    method: "GET", redirect: "manual", signal: AbortSignal.timeout(PHOTO_UPSTREAM_TIMEOUT_MS),
    headers: { "x-api-key": key, "x-control-plane-trip-id": tripId, accept: "image/jpeg, image/png, image/webp, image/avif" },
  });
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    console.error(`runtime_gateway.trip_hero_redirect: trip=${tripId} status=${response.status}`);
    return json(res, 502, { error: "UPSTREAM_REDIRECT" });
  }
  // No hero, and a site that has no such route yet (an older release), both answer 404: the dashboard shows its plain band.
  if (response.status === 404) { await response.body?.cancel().catch(() => {}); return json(res, 404, { error: "NOT_FOUND" }); }
  const type = String(response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (response.status !== 200 || !HERO_TYPES.has(type)) {
    await response.body?.cancel().catch(() => {});
    console.error(`runtime_gateway.trip_hero_unusable: trip=${tripId} status=${response.status}`);
    return json(res, 502, { error: "UPSTREAM_ERROR" });
  }
  const bytes = await readCappedBytes(response, HERO_MAX_BYTES);
  if (bytes === null) return json(res, 502, { error: "UPSTREAM_BODY_TOO_LARGE" });
  const headers = { "content-type": type, "content-length": bytes.length, "cache-control": "no-store", "x-content-type-options": "nosniff" };
  const focalX = focalHeader(response.headers.get("x-hero-focal-x"));
  const focalY = focalHeader(response.headers.get("x-hero-focal-y"));
  if (focalX !== null && focalY !== null) { headers["x-hero-focal-x"] = focalX; headers["x-hero-focal-y"] = focalY; }
  res.writeHead(200, headers);
  res.end(bytes);
}

// The address of the photo the trip site itself shows as its hero (x-dashboard-user-pages S2b). An ADDRESS, never bytes: the gateway does
// not fetch the image, the organizer's browser does. The trip answers `{ url }` or 404; this builds its own `{ url }` from the one
// string that passes the rule below and forwards nothing the trip sent (no header, no other field, no status text). The same rule is
// applied by the trip site, the portal and the web page, each with its own copy: a plain public https address (no credentials, no
// port, no IP literal, no name reserved for a private network, at most 2048 characters, no control character, space or backslash).
// The raw string is checked before it is parsed (the parser drops tabs and newlines, hides `:443`, reads `0x7f.1` as an address and
// treats `\` as `/`), and it must already be in the parsed form, so no two hops read it differently. The address is never logged.
const HERO_SOURCE_MAX_BYTES = 4096;
const HERO_URL_MAX = 2048;
const HERO_HOST_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const HERO_PRIVATE_SUFFIXES = ["lan", "local", "localhost", "internal", "intranet", "home", "corp", "private", "arpa"];
function isPublicHeroHost(host) {
  if (host.length > 253 || !HERO_HOST_PATTERN.test(host)) return false;
  const last = host.slice(host.lastIndexOf(".") + 1);
  return /^[a-z]{2,63}$/.test(last) && !HERO_PRIVATE_SUFFIXES.includes(last);
}
function publicHeroUrl(value) {
  if (typeof value !== "string" || value.length > HERO_URL_MAX) return null;
  if (/[\u0000- \u007f-\u009f\\]/.test(value)) return null;
  const match = /^https:\/\/([A-Za-z0-9.-]+)(?:[/?#]|$)/.exec(value);
  if (!match || !isPublicHeroHost(match[1].toLowerCase())) return null;
  let parsed;
  try { parsed = new URL(value); } catch { return null; }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port || parsed.hostname !== match[1].toLowerCase()) return null;
  return parsed.href === value ? value : null;
}
async function tripHeroSourceRoute(req, res, tripId) {
  if (!sameKey(req.headers["x-api-key"])) return json(res, 401, { error: "AUTHENTICATION_REQUIRED" });
  if (!/^trip_[A-Za-z0-9]{8,64}$/.test(tripId)) return json(res, 404, { error: "NOT_FOUND" });
  const route = await routeFor(tripId);
  const key = tripKeyFor(tripId, route); // throws 503 before any request to the trip
  const response = await fetch(`${route.upstreamOrigin}${route.upstreamBasePath}/api/internal/control-plane/hero-source`, {
    method: "GET", redirect: "manual", signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    headers: { "x-api-key": key, "x-control-plane-trip-id": tripId, accept: "application/json" },
  });
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    console.error(`runtime_gateway.trip_hero_source_redirect: trip=${tripId} status=${response.status}`);
    return json(res, 502, { error: "UPSTREAM_REDIRECT" });
  }
  // No usable photo, and a site that has no such route yet (an older release), both answer 404: the dashboard shows its plain band.
  if (response.status === 404) { await response.body?.cancel().catch(() => {}); return json(res, 404, { error: "NOT_FOUND" }); }
  const type = String(response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  let small = null;
  if (response.status === 200 && type === "application/json") small = await readCapped(response, HERO_SOURCE_MAX_BYTES);
  else await response.body?.cancel().catch(() => {});
  let url = null;
  try { url = publicHeroUrl(JSON.parse(small ?? "")?.url); } catch { url = null; }
  if (!url) {
    console.error(`runtime_gateway.trip_hero_source_unusable: trip=${tripId} status=${response.status}`);
    return json(res, 502, { error: "UPSTREAM_ERROR" });
  }
  return json(res, 200, { url });
}

// The trip's own traveller list for the organizer dashboard's People tile (docs/specs/sprint-9/x-dashboard-people-and-status.md, P2).
//   GET /internal/t/<trip>/participants   { participants: [ { username, name, nameEn?, role, family, telegramLinked, lastLoginAt } ] } or 404
// Shaped like hero-source (exchange key in, the trip's OWN key out, no redirect followed, a body cap) and, like it, never a pass-through:
// the answer is parsed and rebuilt here from a CLOSED list of six fields (plus `nameEn`, kept ONLY when the site sent the key: its presence is
// how the control plane knows the site has the self-link routes below, x-telegram-identity-link G3), each checked on its own, so a field the trip adds (age, a
// Telegram id, a pin) cannot ride along and a malformed row makes the whole answer a 502 rather than a quietly smaller headcount. A site
// that has no such route yet answers 404, passed on as 404 (the dashboard then shows the account-based list). The same path with POST is
// the binding route above and is unchanged.
const PARTICIPANTS_MAX_BYTES = 256 * 1024;
const PARTICIPANTS_MAX_ROWS = 500;
const PARTICIPANT_USERNAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
function cleanParticipant(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  const { username, name, role, family, telegramLinked, lastLoginAt } = row;
  if (typeof username !== "string" || !PARTICIPANT_USERNAME.test(username)) return null;
  if (typeof name !== "string" || name.trim() === "" || name.length > 120 || /[\u0000-\u001f\u007f]/.test(name)) return null;
  // The English name: a string or null, kept only when the site sent the key at all (an older site does not).
  const hasNameEn = Object.prototype.hasOwnProperty.call(row, "nameEn");
  if (hasNameEn && row.nameEn !== null && (typeof row.nameEn !== "string" || row.nameEn.trim() === "" || row.nameEn.length > 120 || /[\u0000-\u001f\u007f]/.test(row.nameEn))) return null;
  if (role !== "organizer" && role !== "member") return null;
  if (family !== null && (typeof family !== "string" || family.length > 120 || /[\u0000-\u001f\u007f]/.test(family))) return null;
  if (typeof telegramLinked !== "boolean") return null;
  if (lastLoginAt !== null && (typeof lastLoginAt !== "string" || !ISO_INSTANT.test(lastLoginAt) || Number.isNaN(Date.parse(lastLoginAt)))) return null;
  return { username, name, ...(hasNameEn ? { nameEn: row.nameEn } : {}), role, family, telegramLinked, lastLoginAt };
}
async function tripParticipantsRoute(req, res, tripId) {
  if (!sameKey(req.headers["x-api-key"])) return json(res, 401, { error: "AUTHENTICATION_REQUIRED" });
  if (!/^trip_[A-Za-z0-9]{8,64}$/.test(tripId)) return json(res, 404, { error: "NOT_FOUND" });
  const route = await routeFor(tripId);
  const key = tripKeyFor(tripId, route); // throws 503 before any request to the trip
  const response = await fetch(`${route.upstreamOrigin}${route.upstreamBasePath}/api/internal/control-plane/participants`, {
    method: "GET", redirect: "manual", signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    headers: { "x-api-key": key, "x-control-plane-trip-id": tripId, accept: "application/json" },
  });
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    console.error(`runtime_gateway.trip_participants_redirect: trip=${tripId} status=${response.status}`);
    return json(res, 502, { error: "UPSTREAM_REDIRECT" });
  }
  // A site that has no such route yet (an older release) answers 404.
  if (response.status === 404) { await response.body?.cancel().catch(() => {}); return json(res, 404, { error: "NOT_FOUND" }); }
  const type = String(response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  let small = null;
  if (response.status === 200 && type === "application/json") small = await readCapped(response, PARTICIPANTS_MAX_BYTES);
  else await response.body?.cancel().catch(() => {});
  let participants = null;
  try {
    const rows = JSON.parse(small ?? "")?.participants;
    if (Array.isArray(rows) && rows.length <= PARTICIPANTS_MAX_ROWS) {
      const clean = rows.map(cleanParticipant);
      if (clean.every(Boolean) && new Set(clean.map((row) => row.username)).size === clean.length) participants = clean;
    }
  } catch { participants = null; }
  if (!participants) {
    console.error(`runtime_gateway.trip_participants_unusable: trip=${tripId} status=${response.status}`);
    return json(res, 502, { error: "UPSTREAM_ERROR" });
  }
  return json(res, 200, { participants });
}

// A Telegram group member says who they are on the trip (docs/specs/sprint-9/x-telegram-identity-link.md). Three server-to-server routes on
// the exchange key, shaped like the participants read above: this gateway reaches the trip with the key the ROUTE says it holds, a redirect
// is never followed, and what is sent upstream is built HERE from the path's trip id and a closed set of validated fields, never from the raw
// body. The ANSWER is built here too, from a closed set: a status the site may give and one fixed word; nothing else it said is forwarded.
//   PUT    /internal/t/<trip>/participants/<username>/telegram  { telegramId }            200 { ok } | 404 | 403 | 409 { error }
//   DELETE /internal/t/<trip>/participants/<username>/telegram  { telegramId }            200 { ok, cleared } | 404
//   POST   /internal/t/<trip>/photos/credit                     { username, photoIds }    200 { ok, credited } | 404 | 409 { error }  (at most 50 ids)
// The Telegram id rides the request body (never a path or query, which a proxy or log would keep) and is in NO answer and NO log line.
const IDENTITY_BODY_MAX_BYTES = 8192;
const IDENTITY_ANSWER_MAX_BYTES = 4096;
const TELEGRAM_ID = /^[0-9]{1,20}$/;
const PHOTO_ID = /^[A-Za-z0-9_-]{1,64}$/;
const IDENTITY_CONFLICTS = new Set(["feature_off", "already_linked", "telegram_id_taken"]);
async function tripIdentityRoute(req, res, tripId, kind, username) {
  if (!sameKey(req.headers["x-api-key"])) return json(res, 401, { error: "AUTHENTICATION_REQUIRED" });
  if (!/^trip_[A-Za-z0-9]{8,64}$/.test(tripId)) return json(res, 404, { error: "NOT_FOUND" });
  let body;
  try { body = await readJson(req, IDENTITY_BODY_MAX_BYTES); }
  catch (error) { return json(res, error?.message === "BODY_TOO_LARGE" ? 413 : 400, { error: error?.message === "BODY_TOO_LARGE" ? "BODY_TOO_LARGE" : "INVALID_REQUEST" }); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return json(res, 400, { error: "INVALID_REQUEST" });
  // The trip id may be in the body (optional); if it is there it must be the path's.
  if (body.tripId !== undefined && body.tripId !== tripId) return json(res, 400, { error: "INVALID_REQUEST" });
  let method;
  let upstreamPath;
  let upstreamBody;
  if (kind === "credit") {
    const ids = body.photoIds;
    if (typeof body.username !== "string" || !PARTICIPANT_USERNAME.test(body.username)) return json(res, 400, { error: "INVALID_REQUEST" });
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 50 || !ids.every((id) => typeof id === "string" && PHOTO_ID.test(id))) return json(res, 400, { error: "INVALID_REQUEST" });
    method = "POST"; upstreamPath = "/api/internal/control-plane/photos/credit";
    upstreamBody = { tripId, username: body.username, photoIds: ids };
  } else {
    if (!PARTICIPANT_USERNAME.test(username) || typeof body.telegramId !== "string" || !TELEGRAM_ID.test(body.telegramId)) return json(res, 400, { error: "INVALID_REQUEST" });
    method = kind === "set" ? "PUT" : "DELETE";
    upstreamPath = `/api/internal/control-plane/participants/${encodeURIComponent(username)}/telegram`;
    upstreamBody = { tripId, telegramId: body.telegramId };
  }
  const route = await routeFor(tripId);
  const key = tripKeyFor(tripId, route); // throws 503 before any request to the trip
  let response;
  try {
    response = await fetch(`${route.upstreamOrigin}${route.upstreamBasePath}${upstreamPath}`, {
      method, redirect: "manual", signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      headers: { "content-type": "application/json", "x-api-key": key, accept: "application/json" }, body: JSON.stringify(upstreamBody),
    });
  } catch { return json(res, 502, { error: "UPSTREAM_ERROR" }); }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    console.error(`runtime_gateway.trip_identity_redirect: trip=${tripId} status=${response.status}`);
    return json(res, 502, { error: "UPSTREAM_REDIRECT" });
  }
  const type = String(response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  let small = null;
  if (type === "application/json") small = await readCapped(response, IDENTITY_ANSWER_MAX_BYTES);
  else await response.body?.cancel().catch(() => {});
  let answer = null;
  try { answer = JSON.parse(small ?? ""); } catch { answer = null; }
  const word = answer && typeof answer === "object" && typeof answer.error === "string" ? answer.error : null;
  if (response.status === 200 && answer && answer.ok === true) {
    if (kind === "clear") return json(res, 200, { ok: true, cleared: answer.cleared === true });
    if (kind === "credit") return json(res, 200, { ok: true, credited: Number.isInteger(answer.credited) && answer.credited >= 0 && answer.credited <= 50 ? answer.credited : 0 });
    // `unchanged`: the site already held exactly this claim (a repeat of the same request). The caller must know, so that it never
    // undoes a write another request made (x-telegram-identity-link, F3).
    return json(res, 200, answer.unchanged === true ? { ok: true, unchanged: true } : { ok: true });
  }
  if (response.status === 404) return json(res, 404, { error: "NOT_FOUND" });
  if (response.status === 403 && word === "organizer_not_claimable") return json(res, 403, { error: "organizer_not_claimable" });
  if (response.status === 409 && IDENTITY_CONFLICTS.has(word)) return json(res, 409, { error: word });
  if (response.status === 400) return json(res, 400, { error: "INVALID_REQUEST" });
  console.error(`runtime_gateway.trip_identity_unusable: trip=${tripId} status=${response.status}`);
  return json(res, 502, { error: "UPSTREAM_ERROR" });
}

// A WhatsApp group member is recognised as a traveller (docs/specs/sprint-9/x-whatsapp-identity-link.md, Contracts "Runtime gateway"). Three
// server-to-server routes on the exchange key, shaped like the Telegram ones above and the participants read: the trip is reached with the
// key the ROUTE says it holds, a redirect is never followed, the request is rebuilt HERE from the path's trip id and a closed set of
// validated fields, and the ANSWER is built here from a closed set too. Never a phone number: the list's row is nine fields (the previous
// release's eight and `assignedAt`, an ISO instant or null: when the sender's record on the site was last decided, by an organizer there or by the control plane's own PUT), `phone` is not one of them, and a row
// that carries any other shape makes the whole answer a 502. A site from before `assignedAt` sends eight: the ninth is then null.
//   GET    /internal/t/<trip>/whatsapp-senders        200 { senders: [ { ref, name, firstSeen, lastSeen, lastPhotoAt, photoCount, username, ignored, assignedAt } ] } | 404 | 409
//   PUT    /internal/t/<trip>/whatsapp-senders/<ref>  { username }   200 { ok, unchanged?, recredited } | 404 | 409 { error }
//   DELETE /internal/t/<trip>/whatsapp-senders/<ref>  { username }   200 { ok, cleared, returned } | 404
// The sender's `ref` is the relay's keyed id (`wa_` + 32 hex). It rides a PATH segment here (never a query) and is in no log line.
const WHATSAPP_SENDERS_MAX_BYTES = 512 * 1024;
const WHATSAPP_SENDERS_MAX_ROWS = 500;
const WHATSAPP_SENDER_REF = /^wa_[0-9a-f]{32}$/;
const WHATSAPP_SENDER_CONFLICTS = new Set(["feature_off", "already_linked", "sender_taken", "sender_ignored"]);
function cleanWhatsappSender(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  const { ref, name, firstSeen, lastSeen, lastPhotoAt, photoCount, username, ignored } = row;
  // Absent (a site from before the field) is null; present, it is an ISO instant or null, like the other times.
  const assignedAt = row.assignedAt === undefined ? null : row.assignedAt;
  if (typeof ref !== "string" || !WHATSAPP_SENDER_REF.test(ref)) return null;
  if (name !== null && (typeof name !== "string" || name.length === 0 || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name))) return null;
  for (const at of [firstSeen, lastSeen, lastPhotoAt, assignedAt]) {
    if (at !== null && (typeof at !== "string" || !ISO_INSTANT.test(at) || Number.isNaN(Date.parse(at)))) return null;
  }
  if (!Number.isInteger(photoCount) || photoCount < 0 || photoCount > 1_000_000) return null;
  if (username !== null && (typeof username !== "string" || !PARTICIPANT_USERNAME.test(username))) return null;
  if (typeof ignored !== "boolean") return null;
  return { ref, name, firstSeen, lastSeen, lastPhotoAt, photoCount, username, ignored, assignedAt };
}
async function tripWhatsappSendersRoute(req, res, tripId, kind, ref) {
  if (!sameKey(req.headers["x-api-key"])) return json(res, 401, { error: "AUTHENTICATION_REQUIRED" });
  if (!/^trip_[A-Za-z0-9]{8,64}$/.test(tripId)) return json(res, 404, { error: "NOT_FOUND" });
  let upstreamBody;
  if (kind !== "list") {
    if (!WHATSAPP_SENDER_REF.test(ref ?? "")) return json(res, 400, { error: "INVALID_REQUEST" });
    let body;
    try { body = await readJson(req, IDENTITY_BODY_MAX_BYTES); }
    catch (error) { return json(res, error?.message === "BODY_TOO_LARGE" ? 413 : 400, { error: error?.message === "BODY_TOO_LARGE" ? "BODY_TOO_LARGE" : "INVALID_REQUEST" }); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return json(res, 400, { error: "INVALID_REQUEST" });
    if (body.tripId !== undefined && body.tripId !== tripId) return json(res, 400, { error: "INVALID_REQUEST" });
    if (typeof body.username !== "string" || !PARTICIPANT_USERNAME.test(body.username)) return json(res, 400, { error: "INVALID_REQUEST" });
    upstreamBody = { tripId, username: body.username };
  } else {
    req.resume();
  }
  const route = await routeFor(tripId);
  const key = tripKeyFor(tripId, route); // throws 503 before any request to the trip
  const upstreamPath = kind === "list" ? "/api/internal/control-plane/whatsapp-senders" : `/api/internal/control-plane/whatsapp-senders/${ref}`;
  let response;
  try {
    response = await fetch(`${route.upstreamOrigin}${route.upstreamBasePath}${upstreamPath}`, {
      method: kind === "list" ? "GET" : kind === "set" ? "PUT" : "DELETE", redirect: "manual", signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      headers: kind === "list"
        ? { "x-api-key": key, "x-control-plane-trip-id": tripId, accept: "application/json" }
        : { "content-type": "application/json", "x-api-key": key, accept: "application/json" },
      ...(kind === "list" ? {} : { body: JSON.stringify(upstreamBody) }),
    });
  } catch { return json(res, 502, { error: "UPSTREAM_ERROR" }); }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    console.error(`runtime_gateway.trip_whatsapp_senders_redirect: trip=${tripId} status=${response.status}`);
    return json(res, 502, { error: "UPSTREAM_REDIRECT" });
  }
  // A site that has no such route yet (an older release) answers 404, passed on as 404.
  if (response.status === 404) { await response.body?.cancel().catch(() => {}); return json(res, 404, { error: "NOT_FOUND" }); }
  const type = String(response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  let small = null;
  if (type === "application/json") small = await readCapped(response, kind === "list" ? WHATSAPP_SENDERS_MAX_BYTES : IDENTITY_ANSWER_MAX_BYTES);
  else await response.body?.cancel().catch(() => {});
  let answer = null;
  try { answer = JSON.parse(small ?? ""); } catch { answer = null; }
  const word = answer && typeof answer === "object" && typeof answer.error === "string" ? answer.error : null;
  if (kind === "list") {
    if (response.status === 409 && word === "feature_off") return json(res, 409, { error: "feature_off" });
    const rows = response.status === 200 && answer && Array.isArray(answer.senders) && answer.senders.length <= WHATSAPP_SENDERS_MAX_ROWS ? answer.senders.map(cleanWhatsappSender) : null;
    if (rows && rows.every(Boolean) && new Set(rows.map((row) => row.ref)).size === rows.length) return json(res, 200, { senders: rows });
    console.error(`runtime_gateway.trip_whatsapp_senders_unusable: trip=${tripId} status=${response.status}`);
    return json(res, 502, { error: "UPSTREAM_ERROR" });
  }
  if (response.status === 200 && answer && answer.ok === true) {
    const count = (value) => (Number.isInteger(value) && value >= 0 && value <= 1_000_000 ? value : 0);
    if (kind === "clear") return json(res, 200, { ok: true, cleared: answer.cleared === true, returned: count(answer.returned) });
    return json(res, 200, answer.unchanged === true ? { ok: true, unchanged: true, recredited: 0 } : { ok: true, recredited: count(answer.recredited) });
  }
  if (response.status === 409 && WHATSAPP_SENDER_CONFLICTS.has(word)) return json(res, 409, { error: word });
  if (response.status === 400) return json(res, 400, { error: "INVALID_REQUEST" });
  console.error(`runtime_gateway.trip_whatsapp_senders_unusable: trip=${tripId} status=${response.status}`);
  return json(res, 502, { error: "UPSTREAM_ERROR" });
}

// THE CONTROL PLANE'S IDENTITY RECORD, MIRRORED TO THE SITE (single-message-identity project, PR 5; spec section 5). One server-to-server route on
// the exchange key, shaped like the ones above: the trip is reached with the key the ROUTE says it holds, a redirect is never followed, what is
// sent upstream is rebuilt HERE from the path's trip id and a closed set of validated fields (a body that carries any other field, or any row that
// does not have exactly the eight, is refused before the site is asked), and the ANSWER is built here from a closed set too.
//   PUT /internal/t/<trip>/identities  { identities: [ { channel, senderKey, username, state, firstSeen, lastSeen, lastPhotoAt, decidedBy } ] }
//                                      200 { ok, stored, refused } | 400 | 404 | 409 { error: "feature_off" }
// A sender key is a raw channel id: it rides the request BODY (never a path or query, which a proxy or log would keep) and is in NO answer and NO
// log line. At most 500 rows (the site's own bound).
const IDENTITIES_MAX_ROWS = 500;
const IDENTITIES_BODY_MAX_BYTES = 256 * 1024;
const IDENTITY_KEY_SHAPES = { telegram: /^[0-9]{1,20}$/, whatsapp: /^wa_[0-9a-f]{32}$/, web: /^webu_[0-9a-f]{32}$/ };
const IDENTITY_STATES = new Set(["seen", "left", "ignored"]);
const IDENTITY_DECIDERS = new Set(["organizer", "self", "system", "site"]);
const IDENTITY_FIELDS = ["channel", "senderKey", "username", "state", "firstSeen", "lastSeen", "lastPhotoAt", "decidedBy"];
function cleanIdentityRow(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  if (Object.keys(row).length !== IDENTITY_FIELDS.length || !IDENTITY_FIELDS.every((field) => Object.prototype.hasOwnProperty.call(row, field))) return null;
  const { channel, senderKey, username, state, firstSeen, lastSeen, lastPhotoAt, decidedBy } = row;
  if (typeof channel !== "string" || !Object.prototype.hasOwnProperty.call(IDENTITY_KEY_SHAPES, channel)) return null;
  if (typeof senderKey !== "string" || !IDENTITY_KEY_SHAPES[channel].test(senderKey)) return null;
  if (username !== null && (typeof username !== "string" || !PARTICIPANT_USERNAME.test(username))) return null;
  if (typeof state !== "string" || !IDENTITY_STATES.has(state)) return null;
  for (const at of [firstSeen, lastSeen]) if (typeof at !== "string" || !ISO_INSTANT.test(at) || Number.isNaN(Date.parse(at))) return null;
  if (lastPhotoAt !== null && (typeof lastPhotoAt !== "string" || !ISO_INSTANT.test(lastPhotoAt) || Number.isNaN(Date.parse(lastPhotoAt)))) return null;
  if (decidedBy !== null && (typeof decidedBy !== "string" || !IDENTITY_DECIDERS.has(decidedBy))) return null;
  return { channel, senderKey, username, state, firstSeen, lastSeen, lastPhotoAt, decidedBy };
}
async function tripIdentitiesRoute(req, res, tripId) {
  if (!sameKey(req.headers["x-api-key"])) return json(res, 401, { error: "AUTHENTICATION_REQUIRED" });
  if (!/^trip_[A-Za-z0-9]{8,64}$/.test(tripId)) return json(res, 404, { error: "NOT_FOUND" });
  let body;
  try { body = await readJson(req, IDENTITIES_BODY_MAX_BYTES); }
  catch (error) { return json(res, error?.message === "BODY_TOO_LARGE" ? 413 : 400, { error: error?.message === "BODY_TOO_LARGE" ? "BODY_TOO_LARGE" : "INVALID_REQUEST" }); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return json(res, 400, { error: "INVALID_REQUEST" });
  const keys = Object.keys(body);
  // The trip id may be in the body (optional); if it is there it must be the path's. No other field is read.
  if (keys.some((key) => key !== "identities" && key !== "tripId") || (body.tripId !== undefined && body.tripId !== tripId)) return json(res, 400, { error: "INVALID_REQUEST" });
  if (!Array.isArray(body.identities) || body.identities.length > IDENTITIES_MAX_ROWS) return json(res, 400, { error: "INVALID_REQUEST" });
  const rows = body.identities.map(cleanIdentityRow);
  if (!rows.every(Boolean) || new Set(rows.map((row) => `${row.channel}\u0000${row.senderKey}`)).size !== rows.length) return json(res, 400, { error: "INVALID_REQUEST" });
  const route = await routeFor(tripId);
  const key = tripKeyFor(tripId, route); // throws 503 before any request to the trip
  let response;
  try {
    response = await fetch(`${route.upstreamOrigin}${route.upstreamBasePath}/api/internal/control-plane/identities`, {
      method: "PUT", redirect: "manual", signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      headers: { "content-type": "application/json", "x-api-key": key, accept: "application/json" }, body: JSON.stringify({ tripId, identities: rows }),
    });
  } catch { return json(res, 502, { error: "UPSTREAM_ERROR" }); }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    console.error(`runtime_gateway.trip_identities_redirect: trip=${tripId} status=${response.status}`);
    return json(res, 502, { error: "UPSTREAM_REDIRECT" });
  }
  // A site with no such route yet (an older release) answers 404, passed on as 404.
  if (response.status === 404) { await response.body?.cancel().catch(() => {}); return json(res, 404, { error: "NOT_FOUND" }); }
  const type = String(response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  let small = null;
  if (type === "application/json") small = await readCapped(response, IDENTITY_ANSWER_MAX_BYTES);
  else await response.body?.cancel().catch(() => {});
  let answer = null;
  try { answer = JSON.parse(small ?? ""); } catch { answer = null; }
  const count = (value) => (Number.isInteger(value) && value >= 0 && value <= IDENTITIES_MAX_ROWS ? value : null);
  if (response.status === 200 && answer && answer.ok === true && count(answer.stored) !== null && count(answer.refused) !== null) {
    return json(res, 200, { ok: true, stored: answer.stored, refused: answer.refused });
  }
  if (response.status === 409 && answer && answer.error === "feature_off") return json(res, 409, { error: "feature_off" });
  if (response.status === 400) return json(res, 400, { error: "INVALID_REQUEST" });
  console.error(`runtime_gateway.trip_identities_unusable: trip=${tripId} status=${response.status}`);
  return json(res, 502, { error: "UPSTREAM_ERROR" });
}

async function tripChatMedia(req, res, tripId, mediaId) {
  req.resume();
  const abort = new AbortController();
  res.on("close", () => { if (!res.writableFinished) abort.abort(); });
  let response;
  try {
    const route = await routeFor(tripId);
    const key = tripKeyFor(tripId, route); // throws 503 before any request to the trip
    response = await fetch(`${route.upstreamOrigin}${route.upstreamBasePath}/api/internal/control-plane/chat/media/${mediaId}`, {
      method: "GET", redirect: "manual",
      signal: AbortSignal.any([AbortSignal.timeout(CHAT_MEDIA_TIMEOUT_MS), abort.signal]),
      headers: { "x-api-key": key, "x-control-plane-trip-id": tripId, accept: "*/*" },
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      console.error(`runtime_gateway.trip_chat_redirect: trip=${tripId} status=${response.status}`);
      return json(res, 502, { error: "UPSTREAM_REDIRECT" });
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => {});
      console.error(`runtime_gateway.trip_chat_refused_by_site: trip=${tripId} status=${response.status}`);
      return refuseWithoutBody(req, res, response.status);
    }
    if (response.status !== 200) {
      // The site's own answer about the file (404 not_found, 409 feature_off): small JSON, passed at its status.
      const small = await readCapped(response, CHAT_SMALL_ANSWER_MAX_BYTES);
      let parsedOk = small !== null;
      try { JSON.parse(small ?? ""); } catch { parsedOk = false; }
      if (!parsedOk) return json(res, response.status >= 400 ? response.status : 502, { error: "UPSTREAM_ERROR" });
      res.writeHead(response.status, { "content-type": "application/json", "cache-control": "no-store" });
      return res.end(small);
    }
    const bytes = await readCappedBytes(response, CHAT_MEDIA_MAX_BYTES);
    if (bytes === null) {
      console.error(`runtime_gateway.trip_chat_body_too_large: trip=${tripId} route=media`);
      return json(res, 502, { error: "UPSTREAM_BODY_TOO_LARGE" });
    }
    const declaredType = (response.headers.get("content-type") || "").toLowerCase();
    res.writeHead(200, {
      "content-type": CHAT_MEDIA_MIME.test(declaredType) ? declaredType : "application/octet-stream",
      "content-length": bytes.length, "cache-control": "no-store", "x-content-type-options": "nosniff",
    });
    res.end(bytes);
  } catch (error) {
    if (res.destroyed) return;
    if (error?.message === "CONTROL_PLANE_REJECTED" && error.statusCode === 404) return refuseWithoutBody(req, res, 404);
    const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
    console.error(`runtime_gateway.trip_chat_unavailable: trip=${tripId} route=media reason=${timedOut ? "timeout" : (error?.message || "error")}`);
    return refuseWithoutBody(req, res, timedOut ? 504 : 503);
  }
}

async function tripChatRoute(req, res, rawTrip, rawRest, searchParams) {
  if (!sameKey(req.headers["x-api-key"])) return refuseWithoutBody(req, res, 401);
  let tripId;
  try { tripId = decodeURIComponent(rawTrip); } catch { return refuseWithoutBody(req, res, 404); }
  if (!/^trip_[A-Za-z0-9]{8,64}$/.test(tripId)) return refuseWithoutBody(req, res, 404);

  const mediaId = req.method === "GET" ? /^\/media\/([0-9a-f]{32})$/.exec(rawRest || "") : null;
  if (mediaId) return await tripChatMedia(req, res, tripId, mediaId[1]);

  let spec = null;
  let upstreamPath;
  let bodyFields = null;
  if (rawRest === "/pending" && req.method === "GET") {
    spec = { method: "GET" };
    const after = searchParams.getAll("after"); const wait = searchParams.getAll("wait");
    const plain = (list, max) => list.length === 0 || (list.length === 1 && /^\d{1,15}$/.test(list[0]) && Number(list[0]) <= max);
    if (!plain(after, Number.MAX_SAFE_INTEGER) || !plain(wait, CHAT_WAIT_MAX_SECONDS) || [...searchParams.keys()].some((k) => k !== "after" && k !== "wait")) {
      req.resume();
      return json(res, 400, { error: "INVALID_REQUEST" });
    }
    const waitSeconds = wait.length ? Number(wait[0]) : 0;
    upstreamPath = `/api/internal/control-plane/chat/pending?after=${after.length ? Number(after[0]) : 0}&wait=${waitSeconds}`;
    spec.timeoutMs = waitSeconds * 1000 + CHAT_POLL_GRACE_MS;
    spec.answerLimit = CHAT_POLL_ANSWER_MAX_BYTES;
  } else if (req.method === "POST" && /^\/(ack|state|messages|images|typing|status)$/.test(rawRest || "")) {
    spec = CHAT_ROUTES[rawRest.slice(1)];
    upstreamPath = `/api/internal/control-plane/chat/${rawRest.slice(1)}`;
  } else {
    const edit = req.method === "PATCH" && /^\/messages\/([^/]+)$/.exec(rawRest || "");
    if (!edit) return refuseWithoutBody(req, res, 404);
    if (!/^[1-9]\d{0,14}$/.test(edit[1])) return refuseWithoutBody(req, res, 404);
    spec = CHAT_ROUTES.edit;
    upstreamPath = `/api/internal/control-plane/chat/messages/${edit[1]}`;
  }

  if (spec.method !== "GET") {
    let given;
    try { given = await readJson(req, spec.bodyLimit); }
    catch (error) { return json(res, error?.message === "BODY_TOO_LARGE" ? 413 : 400, { error: error?.message === "BODY_TOO_LARGE" ? "BODY_TOO_LARGE" : "INVALID_REQUEST" }); }
    if (!given || typeof given !== "object" || Array.isArray(given)) return json(res, 400, { error: "INVALID_REQUEST" });
    if (given.tripId !== undefined && given.tripId !== tripId) return refuseWithoutBody(req, res, 403);
    if (Object.keys(given).some((k) => k !== "tripId" && !spec.fields.includes(k))) return json(res, 400, { error: "INVALID_REQUEST" });
    bodyFields = { tripId };
    for (const field of spec.fields) if (given[field] !== undefined) bodyFields[field] = given[field];
  } else {
    req.resume();
  }

  const abort = new AbortController();
  res.on("close", () => { if (!res.writableFinished) abort.abort(); });
  let response;
  try {
    const route = await routeFor(tripId);
    const key = tripKeyFor(tripId, route); // throws 503 before any request to the trip
    response = await fetch(`${route.upstreamOrigin}${route.upstreamBasePath}${upstreamPath}`, {
      method: spec.method, redirect: "manual",
      signal: AbortSignal.any([AbortSignal.timeout(spec.timeoutMs ?? UPSTREAM_TIMEOUT_MS), abort.signal]),
      headers: spec.method === "GET"
        ? { "x-api-key": key, "x-control-plane-trip-id": tripId, accept: "application/json" }
        : { "x-api-key": key, "content-type": "application/json", accept: "application/json" },
      ...(spec.method === "GET" ? {} : { body: JSON.stringify(bodyFields) }),
    });
  } catch (error) {
    if (res.destroyed) return;
    // The registry does not know the trip: no body, like any other trip-id refusal. Anything else is the runtime being away.
    if (error?.message === "CONTROL_PLANE_REJECTED" && error.statusCode === 404) return refuseWithoutBody(req, res, 404);
    const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
    console.error(`runtime_gateway.trip_chat_unavailable: trip=${tripId} route=${rawRest} reason=${timedOut ? "timeout" : (error?.message || "error")}`);
    return refuseWithoutBody(req, res, timedOut ? 504 : 503);
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    console.error(`runtime_gateway.trip_chat_redirect: trip=${tripId} status=${response.status}`);
    return json(res, 502, { error: "UPSTREAM_REDIRECT" });
  }
  // The site refusing this gateway's key or trip id is the same refusal as the gateway's own: a status, no body.
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel().catch(() => {});
    console.error(`runtime_gateway.trip_chat_refused_by_site: trip=${tripId} status=${response.status}`);
    return refuseWithoutBody(req, res, response.status);
  }
  const payload = await readCapped(response, spec.answerLimit ?? CHAT_SMALL_ANSWER_MAX_BYTES);
  if (payload === null) {
    console.error(`runtime_gateway.trip_chat_body_too_large: trip=${tripId} route=${rawRest}`);
    return json(res, 502, { error: "UPSTREAM_BODY_TOO_LARGE" });
  }
  let parsedOk = true;
  try { JSON.parse(payload); } catch { parsedOk = false; }
  if (!parsedOk) {
    if (response.ok) return json(res, 502, { error: "UPSTREAM_NOT_JSON" });
    return json(res, response.status, { error: "UPSTREAM_ERROR" });
  }
  res.writeHead(response.status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(payload);
}

// Ask again while a stream is open, at half the cache window so a revocation
// is seen within one window after the cached "live" runs out (30 s + 15 s with
// the defaults). A negative answer, an outage and a hung control plane all end
// the stream, as they end a request: the browser reconnects with its backoff and
// the connection itself is then refused with the rest.
function endStreamWhenSessionEnds(res, upstream, session) {
  const every = Math.max(250, Math.min(15_000, Math.floor(LIVE_FOR_MS / 2) || 1_000));
  let asking = false;
  const timer = setInterval(async () => {
    if (asking) return;
    asking = true;
    try {
      if (await sessionLive(session)) return;
    } finally { asking = false; }
    clearInterval(timer);
    upstream.destroy();
    res.destroy();
  }, every);
  timer.unref?.();
  res.on("close", () => clearInterval(timer));
}

async function proxy(req, res, tripId, suffix, session) {
  const route = await routeFor(tripId);
  const origin = new URL(route.upstreamOrigin);
  const targetPath = `${route.upstreamBasePath}${suffix || "/"}${new URL(req.url, RUNTIME_ORIGIN).search}`;
  const headers = { ...req.headers, host: origin.host, authorization: `Bearer ${session.token}`, "x-forwarded-prefix": `/t/${tripId}` };
  delete headers.cookie;
  delete headers["x-api-key"];
  const transport = origin.protocol === "https:" ? https : http;
  const upstream = transport.request({ protocol: origin.protocol, hostname: origin.hostname, port: origin.port || undefined, method: req.method, path: targetPath, headers }, (upstreamResponse) => {
    const responseHeaders = { ...upstreamResponse.headers };
    delete responseHeaders["set-cookie"];
    // The trip site is a top-level page now; nothing frames it. Keep the
    // upstream X-Frame-Options and make the CSP say the same, preserving the
    // other upstream CSP directives.
    responseHeaders["x-frame-options"] = "DENY";
    const upstreamCsp = String(responseHeaders["content-security-policy"] || "");
    const csp = upstreamCsp.split(";").map(part => part.trim()).filter(part => part && !/^frame-ancestors(?:\s|$)/i.test(part));
    responseHeaders["content-security-policy"] = [...csp, "frame-ancestors 'none'"].join("; ");

    if (typeof responseHeaders.location === "string" && responseHeaders.location.startsWith("/")) responseHeaders.location = `/t/${tripId}${responseHeaders.location}`;
    res.writeHead(upstreamResponse.statusCode || 502, responseHeaders);
    upstreamResponse.pipe(res);
    // The check above ran once, when this request began. A live-update stream
    // can then stay open for the whole 12-hour cookie, so signing out of the
    // portal would end every request except the one carrying the trip's data.
    if (String(responseHeaders["content-type"] || "").toLowerCase().startsWith("text/event-stream")) endStreamWhenSessionEnds(res, upstream, session);
  });
  upstream.on("error", () => { if (!res.headersSent) json(res, 502, { error: "RUNTIME_UNAVAILABLE" }); else res.destroy(); });
  // A closed browser must also release its long-lived upstream SSE stream.
  res.on("close", () => upstream.destroy());
  req.pipe(upstream);
}

// ---------------------------------------------------------------------------
// Host mode (docs/runtime-session-exchange.md, "Host mode"; spec
// docs/specs/sprint-9/x-wildcard-host-and-shared-bridge.md, R1).
//
// One wildcard name points at this gateway and the Host header picks the trip:
// <label>.<TRIP_HOST_SUFFIX> is looked up in the control plane's registry
// (GET /internal/runtime-routes/by-host/:host) and proxied, transparently, to
// the upstream the registry holds for that exact name. Each trip is its own
// origin, so Cookie, Authorization and Set-Cookie pass straight through: the
// session cookie and launch flow above are not involved.
//
// OFF unless TRIP_HOST_SUFFIX is set. Unset, none of this code runs.
// ---------------------------------------------------------------------------
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TRIP_HOST_SUFFIX = (() => {
  const raw = String(process.env.TRIP_HOST_SUFFIX ?? "").trim().toLowerCase().replace(/^\./, "");
  if (!raw) return "";
  // A malformed suffix is a configuration error, not a reason to quietly route nothing.
  if (raw.length > 200 || !raw.split(".").every((label) => DNS_LABEL.test(label))) throw new Error("TRIP_HOST_SUFFIX must be a lowercase DNS name such as trips.example.org");
  return raw;
})();
const RUNTIME_HOSTNAME = new URL(RUNTIME_ORIGIN).hostname.toLowerCase();
const HOST_HIT_TTL_MS = 30_000;
const HOST_MISS_TTL_MS = 5_000;
const HOST_CACHE_MAX = 2000;
// Once the whole request has been sent, how long the upstream may stay silent
// before the answer is 502. Not a bound on uploads or streams: it starts at the
// end of the request body and stops at the first response byte.
const HOST_RESPONSE_TIMEOUT_MS = Math.max(50, Number(process.env.TRIP_HOST_RESPONSE_TIMEOUT_MS ?? 120_000) || 120_000);
const hostRouteCache = new Map(); // host -> { route | null, expiresAt }
const hostLookupsInFlight = new Map();
// A fresh connection per request: a stale pooled socket would turn a photo upload into a 502.
const hostHttpAgent = new http.Agent({ keepAlive: false });
const hostHttpsAgent = new https.Agent({ keepAlive: false });
const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]);

// null: not a host-mode request (today's handling). { valid: false }: under the
// suffix but cannot be a trip (the bare suffix, a deeper name, not a DNS label).
function hostModeFor(req) {
  if (!TRIP_HOST_SUFFIX) return null;
  const header = String(req.headers.host ?? "").toLowerCase();
  if (!header || header.startsWith("[")) return null;
  const name = header.replace(/:\d*$/, "");
  if (name === RUNTIME_HOSTNAME) return null;
  if (name === TRIP_HOST_SUFFIX) return { valid: false };
  if (!name.endsWith(`.${TRIP_HOST_SUFFIX}`)) return null;
  const label = name.slice(0, -(TRIP_HOST_SUFFIX.length + 1));
  return DNS_LABEL.test(label) ? { valid: true, host: name } : { valid: false };
}

// The same small page for every name that is not a ready trip, so the gateway is
// no oracle for which trips exist. Nothing the client sent is reflected.
const HOST_NOT_FOUND_BODY = Buffer.from('<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Not found</title></head><body><p>There is nothing here.</p></body></html>');
function hostNotFound(res) {
  res.writeHead(404, { "content-type": "text/html; charset=utf-8", "content-length": HOST_NOT_FOUND_BODY.length, "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" });
  res.end(HOST_NOT_FOUND_BODY);
}

// Is this request target under /api/internal/, however it is spelled? Express
// (the trip site) matches case-insensitively and decodes percent-escapes, and a
// proxy in front may collapse "//" and resolve dots, so every one of those is
// applied here before looking. Returns "unreadable" for what cannot be decoded.
function internalApiPath(target) {
  const cut = target.search(/[?#]/);
  let path = cut === -1 ? target : target.slice(0, cut);
  let settled = false;
  for (let round = 0; round < 4 && !settled; round += 1) {
    let decoded;
    // Only the first round can be unreadable. A later round failing means the
    // path held an encoded "%" (a file called 100%.jpg), which is a real path.
    try { decoded = decodeURIComponent(path); } catch { if (round === 0) return "unreadable"; settled = true; break; }
    settled = decoded === path;
    path = decoded;
  }
  if (!settled) return "unreadable";
  const segments = [];
  for (const raw of path.replace(/\\/g, "/").split("/")) {
    const segment = raw.split(";")[0].toLowerCase();
    if (segment === "" || segment === ".") continue;
    if (segment === "..") { segments.pop(); continue; }
    segments.push(segment);
  }
  return segments[0] === "api" && segments[1] === "internal";
}

function hostRouteFromBody(body) {
  const origin = body?.upstreamOrigin;
  if (typeof origin !== "string" || typeof body?.tripId !== "string") return null;
  let url;
  try { url = new URL(origin); } catch { return null; }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
  return { tripId: body.tripId, upstreamOrigin: url.origin };
}

// Every "cannot route this name" answer is a null route, so the caller answers the one uniform 404 page: a
// registry that says the registered upstream is invalid (503 RUNTIME_ROUTE_INVALID), and an answer this
// gateway's own origin validation refuses. The real reason is logged here, once per lookup, and the null is
// cached no longer than any other miss. Only "the control plane could not be asked" throws (503).
function hostRouteInvalid(host, reason) {
  console.error(`runtime_gateway.host_route_invalid host=${host} reason=${reason}`);
  return null;
}

async function lookUpHost(host) {
  let response;
  try {
    response = await timedFetch(`${CONTROL_PLANE_ORIGIN}/internal/runtime-routes/by-host/${encodeURIComponent(host)}`, { headers: { "x-api-key": EXCHANGE_KEY } });
  } catch { throw Object.assign(new Error("HOST_LOOKUP_UNAVAILABLE"), { statusCode: 503 }); }
  if (response.status === 404) { await response.body?.cancel(); return null; }
  if (response.status === 503) {
    let reported;
    try { reported = (await response.json())?.error; } catch { reported = undefined; }
    if (reported === "RUNTIME_ROUTE_INVALID") return hostRouteInvalid(host, "registry_route_invalid");
    throw Object.assign(new Error("HOST_LOOKUP_UNAVAILABLE"), { statusCode: 503 });
  }
  if (!response.ok) { await response.body?.cancel(); throw Object.assign(new Error("HOST_LOOKUP_UNAVAILABLE"), { statusCode: 503 }); }
  let body;
  try { body = await response.json(); } catch { throw Object.assign(new Error("HOST_LOOKUP_UNAVAILABLE"), { statusCode: 503 }); }
  const route = hostRouteFromBody(body);
  if (!route) return hostRouteInvalid(host, "origin_refused");
  return route;
}

// A route, or null for "no usable route for this name". Throws with a statusCode
// when the registry cannot be asked; that is never cached.
async function hostRouteFor(host) {
  const cached = hostRouteCache.get(host);
  if (cached && cached.expiresAt > Date.now()) return cached.route;
  let pending = hostLookupsInFlight.get(host);
  if (!pending) {
    pending = lookUpHost(host).then((route) => {
      hostRouteCache.delete(host);
      hostRouteCache.set(host, { route, expiresAt: Date.now() + (route ? HOST_HIT_TTL_MS : HOST_MISS_TTL_MS) });
      if (hostRouteCache.size > HOST_CACHE_MAX) {
        for (const [key, entry] of hostRouteCache) if (entry.expiresAt <= Date.now()) hostRouteCache.delete(key);
        for (const key of hostRouteCache.keys()) { if (hostRouteCache.size <= HOST_CACHE_MAX) break; hostRouteCache.delete(key); }
      }
      return route;
    }).finally(() => hostLookupsInFlight.delete(host));
    hostLookupsInFlight.set(host, pending);
  }
  return pending;
}

function hostFailure(res, status) {
  if (res.headersSent) return res.destroy();
  const data = Buffer.from(JSON.stringify({ error: "RUNTIME_UNAVAILABLE" }));
  // Close the connection: the request body may be unread, and it is not worth draining.
  res.writeHead(status, { "content-type": "application/json", "content-length": data.length, "cache-control": "no-store", connection: "close" });
  res.end(data);
}

// A trip origin may only set host-only cookies: the Domain attribute (any case, any spacing, with or
// without a leading dot) is removed from every upstream Set-Cookie and the rest of the cookie is kept.
function hostOnlyCookie(cookie) {
  const [pair, ...attributes] = String(cookie).split(";");
  return [pair, ...attributes.filter((attribute) => !/^\s*domain\s*(?:=|$)/i.test(attribute))].join(";");
}

function proxyToHost(req, res, host, route) {
  const origin = new URL(route.upstreamOrigin);
  const headers = {};
  const named = String(req.headers.connection ?? "").toLowerCase().split(",").map((token) => token.trim()).filter(Boolean);
  for (const [name, value] of Object.entries(req.headers)) if (!HOP_BY_HOP.has(name) && !named.includes(name)) headers[name] = value;
  delete headers["x-forwarded-prefix"];
  headers.host = req.headers.host; // unchanged: the trip sees the name the browser used
  headers["x-forwarded-host"] = req.headers.host;
  // The scheme of the public side. A client's own X-Forwarded-Proto is never believed.
  headers["x-forwarded-proto"] = secureCookie ? "https" : "http";
  const peer = req.socket.remoteAddress ?? "";
  headers["x-forwarded-for"] = [req.headers["x-forwarded-for"], peer].filter(Boolean).join(", ");
  const secure = origin.protocol === "https:";
  const upstream = (secure ? https : http).request({ protocol: origin.protocol, hostname: origin.hostname, port: origin.port || undefined, method: req.method, path: req.url, headers, agent: secure ? hostHttpsAgent : hostHttpAgent });
  let connectTimer = null, responseTimer = null;
  const clearTimers = () => { clearTimeout(connectTimer); clearTimeout(responseTimer); };
  upstream.on("socket", (socket) => {
    if (!socket.connecting) return;
    connectTimer = setTimeout(() => upstream.destroy(new Error("UPSTREAM_CONNECT_TIMEOUT")), UPSTREAM_TIMEOUT_MS);
    socket.once("connect", () => clearTimeout(connectTimer));
  });
  upstream.on("finish", () => { responseTimer = setTimeout(() => upstream.destroy(new Error("UPSTREAM_RESPONSE_TIMEOUT")), HOST_RESPONSE_TIMEOUT_MS); });
  upstream.on("response", (upstreamResponse) => {
    clearTimers();
    const out = {};
    const hopNamed = String(upstreamResponse.headers.connection ?? "").toLowerCase().split(",").map((token) => token.trim()).filter(Boolean);
    for (const [name, value] of Object.entries(upstreamResponse.headers)) if (!HOP_BY_HOP.has(name) && !hopNamed.includes(name)) out[name] = value;
    if (out["set-cookie"]) out["set-cookie"] = [].concat(out["set-cookie"]).map(hostOnlyCookie);
    res.writeHead(upstreamResponse.statusCode || 502, upstreamResponse.statusMessage, out);
    upstreamResponse.pipe(res);
    upstreamResponse.on("error", () => res.destroy());
    upstreamResponse.on("close", () => { if (!upstreamResponse.complete) res.destroy(); });
  });
  upstream.on("error", () => { clearTimers(); console.error(`runtime_gateway.host_upstream_unavailable: host=${host}`); hostFailure(res, 502); });
  // A closed browser must release the upstream, whether it was uploading or holding a stream open.
  res.on("close", () => { clearTimers(); upstream.destroy(); });
  req.on("error", () => upstream.destroy());
  req.pipe(upstream);
}

async function handleHostMode(req, res, mode) {
  if (!mode.valid) return hostNotFound(res);
  if (typeof req.url !== "string" || !req.url.startsWith("/")) return json(res, 400, { error: "BAD_REQUEST" });
  // Before any lookup, so a known trip and an unknown name answer identically.
  const internal = internalApiPath(req.url);
  if (internal === "unreadable") return json(res, 400, { error: "BAD_REQUEST" });
  if (internal) return hostNotFound(res);
  let route;
  try { route = await hostRouteFor(mode.host); }
  catch (error) {
    console.error(`runtime_gateway.host_lookup_failed: host=${mode.host} status=${error?.statusCode ?? 503}`);
    return hostFailure(res, 503);
  }
  if (!route) return hostNotFound(res);
  return proxyToHost(req, res, mode.host, route);
}

export function createRuntimeGateway() {
  return http.createServer(async (req, res) => {
    try {
      const hostMode = hostModeFor(req);
      if (hostMode) return await handleHostMode(req, res, hostMode);
      const url = new URL(req.url, RUNTIME_ORIGIN);
      if (url.pathname === "/health") return json(res, 200, { ok: true });
      const internal = url.pathname.match(/^\/internal\/t\/([^/]+)\/participants$/);
      if (internal && req.method === "POST") return await provisionParticipant(req, res, decodeURIComponent(internal[1]));
      const internalChat = url.pathname.match(/^\/internal\/t\/([^/]+)\/chat(\/.*)?$/);
      if (internalChat) return await tripChatRoute(req, res, internalChat[1], internalChat[2] || "", url.searchParams);
      const internalPlanChanges = url.pathname.match(/^\/internal\/t\/([^/]+)\/plan-changes$/);
      if (internalPlanChanges && req.method === "GET") return await planChanges(req, res, decodeURIComponent(internalPlanChanges[1]), url.searchParams);
      const internalFlightChanges = url.pathname.match(/^\/internal\/t\/([^/]+)\/flight-changes$/);
      if (internalFlightChanges && req.method === "GET") return await flightChanges(req, res, decodeURIComponent(internalFlightChanges[1]), url.searchParams);
      const internalFlightWatch = url.pathname.match(/^\/internal\/t\/([^/]+)\/flight-watch\/(wanted|observations)$/);
      if (internalFlightWatch && req.method === (internalFlightWatch[2] === "wanted" ? "GET" : "POST")) return await flightWatchFeed(req, res, decodeURIComponent(internalFlightWatch[1]), internalFlightWatch[2]);
      const internalGroupPhoto = url.pathname.match(/^\/internal\/t\/([^/]+)\/group-photo\/(claim|result)$/);
      if (internalGroupPhoto && req.method === "POST") return await groupPhoto(req, res, decodeURIComponent(internalGroupPhoto[1]), internalGroupPhoto[2]);
      const internalFeatures = url.pathname.match(/^\/internal\/t\/([^/]+)\/features$/);
      if (internalFeatures && req.method === "POST") return await tripFeaturesRoute(req, res, decodeURIComponent(internalFeatures[1]));
      const internalPhotoLibrary = url.pathname.match(/^\/internal\/t\/([^/]+)\/photo-library\/(claim|result)$/);
      if (internalPhotoLibrary && req.method === "POST") return await photoLibrary(req, res, decodeURIComponent(internalPhotoLibrary[1]), internalPhotoLibrary[2]);
      const internalPhotos = url.pathname.match(/^\/internal\/t\/([^/]+)\/(photos|photo-notice|photo-settings|photo-captions)$/);
      if (internalPhotos) {
        const tripArg = decodeURIComponent(internalPhotos[1]);
        if (internalPhotos[2] === "photos" && req.method === "POST") return await tripPhotoRoute(req, res, tripArg, { method: "POST", upstreamPath: "/api/internal/control-plane/photos", bodyLimit: PHOTO_BODY_MAX_BYTES, timeoutMs: PHOTO_UPSTREAM_TIMEOUT_MS });
        if (internalPhotos[2] === "photo-captions" && req.method === "POST") return await tripPhotoRoute(req, res, tripArg, { method: "POST", upstreamPath: "/api/internal/control-plane/photo-captions", bodyLimit: 16384, timeoutMs: UPSTREAM_TIMEOUT_MS });
        if (internalPhotos[2] === "photo-notice" && req.method === "POST") return await tripPhotoRoute(req, res, tripArg, { method: "POST", upstreamPath: "/api/internal/control-plane/photo-notice", bodyLimit: 4096, timeoutMs: UPSTREAM_TIMEOUT_MS });
        if (internalPhotos[2] === "photo-settings" && req.method === "GET") return await tripPhotoRoute(req, res, tripArg, { method: "GET", upstreamPath: "/api/internal/control-plane/photo-settings", timeoutMs: UPSTREAM_TIMEOUT_MS });
      }
      const internalTripDetails = url.pathname.match(/^\/internal\/t\/([^/]+)\/trip-details$/);
      if (internalTripDetails && req.method === "POST") return await tripPhotoRoute(req, res, decodeURIComponent(internalTripDetails[1]), { method: "POST", upstreamPath: "/api/internal/control-plane/trip-details", bodyLimit: 4096, timeoutMs: UPSTREAM_TIMEOUT_MS });
      const internalHero = url.pathname.match(/^\/internal\/t\/([^/]+)\/hero$/);
      if (internalHero && req.method === "GET") return await tripHeroRoute(req, res, decodeURIComponent(internalHero[1]));
      const internalHeroSource = url.pathname.match(/^\/internal\/t\/([^/]+)\/hero-source$/);
      if (internalHeroSource && req.method === "GET") return await tripHeroSourceRoute(req, res, decodeURIComponent(internalHeroSource[1]));
      if (internal && req.method === "GET") return await tripParticipantsRoute(req, res, decodeURIComponent(internal[1]));
      const internalIdentity = url.pathname.match(/^\/internal\/t\/([^/]+)\/participants\/([^/]+)\/telegram$/);
      if (internalIdentity && (req.method === "PUT" || req.method === "DELETE")) {
        return await tripIdentityRoute(req, res, decodeURIComponent(internalIdentity[1]), req.method === "PUT" ? "set" : "clear", decodeURIComponent(internalIdentity[2]));
      }
      const internalWhatsappList = url.pathname.match(/^\/internal\/t\/([^/]+)\/whatsapp-senders$/);
      if (internalWhatsappList && req.method === "GET") return await tripWhatsappSendersRoute(req, res, decodeURIComponent(internalWhatsappList[1]), "list", null);
      const internalWhatsappSender = url.pathname.match(/^\/internal\/t\/([^/]+)\/whatsapp-senders\/([^/]+)$/);
      if (internalWhatsappSender && (req.method === "PUT" || req.method === "DELETE")) {
        return await tripWhatsappSendersRoute(req, res, decodeURIComponent(internalWhatsappSender[1]), req.method === "PUT" ? "set" : "clear", decodeURIComponent(internalWhatsappSender[2]));
      }
      const internalIdentities = url.pathname.match(/^\/internal\/t\/([^/]+)\/identities$/);
      if (internalIdentities && req.method === "PUT") return await tripIdentitiesRoute(req, res, decodeURIComponent(internalIdentities[1]));
      const internalCredit = url.pathname.match(/^\/internal\/t\/([^/]+)\/photos\/credit$/);
      if (internalCredit && req.method === "POST") return await tripIdentityRoute(req, res, decodeURIComponent(internalCredit[1]), "credit", null);
      const internalParticipant = url.pathname.match(/^\/internal\/t\/([^/]+)\/participants\/([^/]+)$/);
      if (internalParticipant && req.method === "GET") return await participantExists(req, res, decodeURIComponent(internalParticipant[1]), decodeURIComponent(internalParticipant[2]));
      const match = url.pathname.match(/^\/t\/([^/]+)(\/.*)?$/);
      if (!match) return json(res, 404, { error: "NOT_FOUND" });
      const tripId = decodeURIComponent(match[1]);
      if (!/^trip_[A-Za-z0-9]{8,64}$/.test(tripId)) return json(res, 404, { error: "NOT_FOUND" });
      const suffix = match[2] || "/";
      if (suffix === "/__launch" && req.method === "POST") {
        try { return await launch(req, res, tripId); }
        catch (error) {
          // A rejected/expired/replayed grant is an authentication failure,
          // anything else is the runtime being away. Never raw JSON: a person
          // is looking at this page.
          const rejected = error?.message === "CONTROL_PLANE_REJECTED" && error.statusCode === 401;
          return launchRefused(res, rejected ? 401 : 503);
        }
      }
      if (suffix === "/__signed_out" && req.method === "GET") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": `default-src 'none'; frame-ancestors 'none'` });
        return res.end("<!doctype html><title>Signed out</title><p>You have signed out of this trip. Return to your personal space to open it again.</p>");
      }
      if (suffix === "/__logout" && req.method === "POST") {
        if (req.headers["x-kinerary-logout"] !== "1" || (req.headers.origin && req.headers.origin !== RUNTIME_ORIGIN)) {
          return json(res, 403, { error: "ORIGIN_REJECTED" });
        }
        res.setHeader("set-cookie", `${cookieName(tripId)}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secureCookie ? "; Secure" : ""}`);
        return json(res, 200, { portalUrl: PORTAL_ORIGIN });
      }
      // Internal identity endpoints are exclusively server-to-server.
      // Express (the trip site) ignores case and decodes escapes, so this asks the same question host mode does (internalApiPath): any
      // spelling of /api/internal, and a path that cannot be read at all, is not found.
      if (internalApiPath(suffix) !== false) return json(res, 404, { error: "NOT_FOUND" });

      let session = decodeSession(cookieValue(req, cookieName(tripId)));
      if (session && session.tripId !== tripId) session = null;
      // A sealed cookie is not enough: the portal must still consider this
      // person signed in and entitled to the trip (logout, removal, disabling).
      if (session && !(await sessionLive(session))) session = null;
      if (!session) {
        // A page navigation without a session goes to the portal, which signs
        // the person in if needed and posts a fresh grant back. The target is
        // fixed: no route lookup first, no query or return path reflected, so
        // existing and nonexistent trips answer identically.
        if (req.method === "GET" && wantsPage(req)) {
          res.writeHead(303, { location: `${PORTAL_ORIGIN}/trips/${tripId}/app`, "cache-control": "no-store", "referrer-policy": "no-referrer" });
          return res.end();
        }
        return json(res, 401, { error: "AUTHENTICATION_REQUIRED" });
      }
      return await proxy(req, res, tripId, suffix, session);
    } catch (error) {
      // A rejected/expired launch grant is an authentication failure. It is
      // not evidence that the runtime is unavailable.
      const controlPlaneError = error && typeof error === "object" ? error : {};
      if (controlPlaneError.message === "CONTROL_PLANE_REJECTED" && controlPlaneError.statusCode === 401) {
        return json(res, 401, { error: "LAUNCH_INVALID" });
      }
      return json(res, 503, { error: "RUNTIME_UNAVAILABLE" });
    }
  });
}

if (process.env.NODE_ENV !== "test") createRuntimeGateway().listen(PORT, BIND_HOST, () => console.log(`Runtime gateway listening on ${BIND_HOST}:${PORT}`));
