/**
 * Google Photos as a photo library (#699 S3a): AC-16 (the authorization-code flow with PKCE and a session-bound state), AC-17 (one
 * album per trip, only app-created content), AC-18 (no link: the photo still lands), AC-6 (a revoked refresh token), AC-3 (nothing
 * secret in a response, a log or a column), and the poller serving a Google connection as it serves an Immich one.
 *
 * Everything runs against a STAND-IN Google (photo-google-standin.ts), through the portal's own session and CSRF handling and a real
 * Postgres. The real Google has never been called: the points where its documented behaviour is uncertain are in the S3a handover.
 *
 * Own database: point CONTROL_PLANE_TEST_DATABASE_URL at your own `cptest_<name>`. The suite drops and recreates the schema.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { photoLibraryPortalSettings, validateArchitectureProfile } from "../src/config.js";
import { setFeatureSwitch } from "../src/feature-switches.js";
import { applyMigrations } from "../src/migrations.js";
import { credentialKeyFromSecret, decryptCredential, encryptCredential } from "../src/photo-credentials.js";
import { createGoogleAdapter, createGoogleMappingStore, type GoogleMappingStore } from "../src/photo-google.js";
import { PHOTO_CONNECT_ATTEMPT_LIMIT } from "../src/photo-attempt-limit.js";
import { guardedFetch } from "../src/photo-library-guard.js";
import { createPhotoLibraryReporter, pollPhotoLibrariesOnce, type PhotoLibraryPollerDeps } from "../src/photo-library-poller.js";
import { PhotoLibraryOpError, type PhotoLibraryAdapter, type PhotoLibrarySettings } from "../src/photo-library.js";
import { sha256, type PortalDependencies } from "../src/portal.js";
import { scopedSessionDigest } from "../src/portal-scope.js";
import { structuredLog } from "../src/redaction.js";
import { startGoogleStandIn, ALL_SCOPES, SCOPE_APPEND, SCOPE_READ, type GoogleStandIn } from "./photo-google-standin.js";
import { seedTrip } from "./support/plan-change-site.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const databaseUrl = testDatabaseUrl();
const skip = !databaseUrl;
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const ORIGIN = "http://portal.example.test";
const EXCHANGE = "test-exchange-key-not-a-real-one";
const suffix = `${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
const ids = { alice: `user_${suffix}a`, bob: `user_${suffix}b` };

const KEY_ENV = "KINERARY_TEST_PHOTO_GOOGLE_CREDENTIAL_KEY";
const CLIENT_SECRET_ENV = "KINERARY_TEST_PHOTO_GOOGLE_CLIENT_SECRET";
const sealingKey = randomBytes(32);
process.env[KEY_ENV] = sealingKey.toString("base64");
const credentialKey = credentialKeyFromSecret(sealingKey.toString("base64"));

const ORIGINAL = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("\r\n--x\r\n"), randomBytes(2048)]);

let pool: pg.Pool;
let google: GoogleStandIn;
let gateway: StandInGateway;
const logs: string[] = [];
/** Every log line of the whole run (`logs` is cleared between tests), for the scan at the end. */
const allLogs: string[] = [];
const sink = (line: string): void => { logs.push(line); allLogs.push(line); };
/** Every result reported to the stand-in gateway, for the same scan. */
const allResults: string[] = [];
/** Every response and log line, for the scan: nothing secret may be in any of them. */
const seen: string[] = [];
/** Every secret a test learned, to look for in `seen` and in the stored rows. */
const secrets = new Set<string>();
/** The `state` values. They are in the redirect to Google by design (that is what a state is for), so they are looked for in logs and stored columns, never in the redirect itself. */
const states = new Set<string>();

const profile = validateArchitectureProfile({
  version: 1, environment: "test", public_api: { bind_host: "127.0.0.1", port: 4310 },
  worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: 4311 },
  database: { connection_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
  adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" },
  test_resources: { enabled: false },
});

function settings(over: Partial<PhotoLibrarySettings> = {}, withGoogle = true): PhotoLibrarySettings {
  return {
    credentialKeySecretRef: `env://${KEY_ENV}`, allowedPrivateHosts: ["127.0.0.1"], timeoutMs: 3000, log: sink,
    ...(withGoogle ? {
      google: { clientId: google.clientId, clientSecretRef: `env://${CLIENT_SECRET_ENV}`, redirectUri: google.redirectUri },
      googleEndpoints: { authorizeUrl: `${google.url}/o/oauth2/v2/auth`, tokenUrl: `${google.url}/token`, apiBase: google.url },
    } : {}),
    ...over,
  };
}
function portalDeps(photoLibrary: PhotoLibrarySettings | undefined): PortalDependencies {
  return {
    db: pool,
    runtimeAccounts: { participantExists: async () => true, provisionParticipant: async () => {} },
    publicOrigin: ORIGIN, runtimeOrigin: "http://runtime.example.test", runtimeExchangeKey: EXCHANGE,
    runtimeUpstreamHostSuffixes: ["internal"], telegramBotUsername: "kinerary_bot", sessionTtlSeconds: 3600,
    enrollmentTtlSeconds: 3600, approvalTtlSeconds: 3600, emailAuthLog: sink,
    ...(photoLibrary ? { photoLibrary } : {}),
  };
}

const sessions: Record<string, { cookie: string; csrf: string }> = {};
async function session(userId: string, label: string, scoped = false) {
  const raw = `session-${label}-${suffix}`, csrf = `csrf-${label}-${suffix}`;
  await pool.query(
    `INSERT INTO control_plane.web_sessions(id, user_id, token_digest, csrf_digest, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 hour')`,
    [`wsess_${suffix}${label}`, userId, scoped ? scopedSessionDigest(raw) : sha256(raw), sha256(csrf)]);
  sessions[label] = { cookie: `kit_session=${raw}; kit_csrf=${csrf}`, csrf };
}

type App = ReturnType<typeof buildApp>;
async function call(app: App, who: string | null, method: "GET" | "POST" | "PUT" | "DELETE", url: string, extraHeaders: Record<string, string> = {}) {
  const s = who ? sessions[who] : undefined;
  const headers: Record<string, string> = { origin: ORIGIN, ...extraHeaders };
  if (s) { headers.cookie = s.cookie; headers["x-csrf-token"] = s.csrf; }
  const response = await app.inject({ method, url, headers });
  // The request's own query (Google's code and state) is the browser's, not an answer of ours; the answer's headers and body are what is scanned.
  // Only the START redirect carries the state to Google, by design: its query is cut. Every other Location is scanned whole.
  const location = String(response.headers.location ?? "");
  const shown = url.startsWith("/v1/photo-connections/google/start") ? location.split("?")[0] : location;
  seen.push(`${method} ${url.split("?")[0]} -> ${response.statusCode} ${JSON.stringify({ ...response.headers, location: shown })} ${response.body}`);
  return response;
}

const rowsOf = async (userId: string) => (await pool.query(
  "SELECT * FROM control_plane.photo_connections WHERE user_id = $1 ORDER BY created_at, id", [userId])).rows;

/** Starts the flow as `who` and returns what Google was sent (the state, the challenge) from the redirect. */
async function start(app: App, who: string) {
  const response = await call(app, who, "GET", "/v1/photo-connections/google/start");
  assert.equal(response.statusCode, 302, `start answered ${response.statusCode} ${response.body}`);
  const location = new URL(String(response.headers.location));
  const state = location.searchParams.get("state")!;
  states.add(state);
  return { location, state, challenge: location.searchParams.get("code_challenge")! };
}
/** The whole happy road: start, "consent" at Google, callback. */
async function connectGoogle(app: App, who: string, over: { scopes?: string[]; omitRefreshToken?: boolean } = {}) {
  const { state, challenge } = await start(app, who);
  const issued = google.issueCode({ challenge, ...over });
  secrets.add(issued.code); secrets.add(issued.refreshToken);
  const response = await call(app, who, "GET", `/v1/photo-connections/google/callback?code=${encodeURIComponent(issued.code)}&state=${encodeURIComponent(state)}`);
  return { response, state, ...issued };
}
const where = (response: { headers: Record<string, unknown> }) => String(response.headers.location);

async function setUpTrip(owner: string, title = "Alsace family trip"): Promise<string> {
  const tripId = await seedTrip(pool, `alsace-${randomBytes(4).toString("hex")}`, "http://localhost:1");
  await pool.query("UPDATE control_plane.trips SET title = $2 WHERE id = $1", [tripId, title]);
  await pool.query(
    "INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status, dashboard_access, runtime_access) VALUES ($1, $2, $3, 'owner', 'active', true, true)",
    [`mem_${randomBytes(8).toString("hex")}`, tripId, owner]);
  assert.equal((await setFeatureSwitch(pool, { switch: "photo_library", enabled: true, scope: "trip", trip: tripId, live: true, by: "test" })).ok, true);
  return tripId;
}

// ── the stand-in gateway (claim and result, as the real gateway's two routes) ───────────────────────────────────────────────────

interface StandInGateway {
  origin: string;
  claims: unknown[];
  requests: Array<{ url: string }>;
  results: Array<Record<string, unknown>>;
  close(): Promise<void>;
}
async function startGateway(): Promise<StandInGateway> {
  const gw: StandInGateway = { origin: "", claims: [], requests: [], results: [], close: async () => { await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }); } };
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    gw.requests.push({ url: req.url ?? "" });
    const send = (status: number, payload: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(payload)); };
    if (req.headers["x-api-key"] !== EXCHANGE) return send(401, { error: "AUTHENTICATION_REQUIRED" });
    if (/\/photo-library\/claim$/.test(req.url ?? "")) return send(200, gw.claims.length ? gw.claims.shift() : { job: null });
    if (/\/photo-library\/result$/.test(req.url ?? "")) { const text = Buffer.concat(chunks).toString("utf8"); allResults.push(text); gw.results.push(JSON.parse(text) as Record<string, unknown>); return send(200, { ok: true }); }
    return send(404, { error: "NOT_FOUND" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  gw.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return gw;
}

let tokenCounter = 0;
const claimToken = () => (++tokenCounter).toString(16).padStart(24, "0");
const jobOf = (tripId: string, over: Record<string, unknown> = {}) => ({
  id: 1, attempt: 1, claim_token: claimToken(), op: "upload", photo_id: 11, device_asset_id: `kinerary:${tripId}:photo-11-abc`,
  album_name: "Colmar", best_album_name: "Best of Alsace family trip", description: "Sunset over the old town\nBy Noa · Colmar · 3 December 2026",
  filename: "sunset.jpg", taken_at: "2026-12-03T10:00:00Z", best: false, ...over,
});
const uploadClaim = (tripId: string, over: Record<string, unknown> = {}, bytes: Buffer = ORIGINAL) => ({
  job: jobOf(tripId, over), photo: { content_type: "image/jpeg", base64: bytes.toString("base64") },
});

/** A Google connection as the OAuth flow leaves it, with a refresh token Google honours. */
async function seedGoogleConnection(userId: string): Promise<{ id: string; refreshToken: string }> {
  const refreshToken = `1//0g${randomBytes(24).toString("base64url")}`;
  secrets.add(refreshToken);
  google.refreshTokens.add(refreshToken);
  const id = `phc_${randomBytes(16).toString("hex")}`;
  const sealed = encryptCredential(credentialKey, refreshToken, { connectionId: id, userId });
  await pool.query(
    `INSERT INTO control_plane.photo_connections (id, user_id, provider, credential_ct, credential_key_id, status, is_default, last_checked_at)
     VALUES ($1, $2, 'google_photos', $3, $4, 'active', true, now())`, [id, userId, sealed.ciphertext, sealed.keyId]);
  return { id, refreshToken };
}

const secretForms = (secret: string): string[] => {
  const bytes = Buffer.from(secret, "utf8");
  return [secret, encodeURIComponent(secret), bytes.toString("base64"), bytes.toString("base64url"), bytes.toString("hex")];
};
function assertNoSecret(text: string, label: string): void {
  for (const secret of secrets) for (const form of secretForms(secret)) assert.ok(!text.includes(form), `${label} holds a secret (${form.slice(0, 14)}...)`);
}

describe("Google Photos, the control-plane half", { skip }, () => {
  before(async () => {
    pool = testPool({ max: 6 });
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
      await applyMigrations(client, migrationsDir);
    } finally { client.release(); }
    google = await startGoogleStandIn();
    gateway = await startGateway();
    process.env[CLIENT_SECRET_ENV] = google.clientSecret;
    secrets.add(google.clientSecret);
    await pool.query("INSERT INTO control_plane.users(id,status,display_name) VALUES ($1,'active','Alice'),($2,'active','Bob')", [ids.alice, ids.bob]);
    await session(ids.alice, "alice"); await session(ids.alice, "alice2"); await session(ids.bob, "bob");
    await session(ids.alice, "aliceScoped", true);
  });
  after(async () => {
    await google?.close(); await gateway?.close();
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
    } finally { client.release(); await pool.end(); }
  });
  beforeEach(async () => {
    google.reset();
    gateway.claims.length = 0; gateway.requests.length = 0; gateway.results.length = 0;
    await pool.query("DELETE FROM control_plane.photo_connections WHERE user_id = ANY($1)", [Object.values(ids)]);
    await pool.query("DELETE FROM control_plane.photo_oauth_states");
    logs.length = 0;
  });
  afterEach(() => {
    assert.deepEqual(google.forbiddenHits(), [], "Google was never asked to list albums or photos, share, or delete");
  });

  // ── dark ────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  test("without the three google_photos_* values Google is dark: 503 google_photos_not_configured, nothing stored, providers.google false", async () => {
    const app = buildApp(profile, { portal: portalDeps(settings({}, false)) });
    try {
      const listed = await call(app, "alice", "GET", "/v1/photo-connections");
      assert.equal(listed.statusCode, 200);
      assert.deepEqual(listed.json(), { connections: [], providers: { immich: true, google: false } });
      for (const url of ["/v1/photo-connections/google/start", "/v1/photo-connections/google/callback?code=x&state=y"]) {
        const response = await call(app, "alice", "GET", url);
        assert.deepEqual([response.statusCode, response.json().error], [503, "google_photos_not_configured"], url);
      }
      assert.deepEqual(await rowsOf(ids.alice), []);
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.photo_oauth_states")).rows[0].n, 0);
      assert.equal(google.hits.length, 0, "Google was never contacted");
    } finally { await app.close(); }
    // No photo_library block at all: the existing answer, not a Google one.
    const none = buildApp(profile, { portal: portalDeps(undefined) });
    try {
      const response = await call(none, "alice", "GET", "/v1/photo-connections/google/start");
      assert.deepEqual([response.statusCode, response.json().error], [503, "photo_library_not_configured"]);
    } finally { await none.close(); }
  });

  test("the profile's three values: all three light Google, one or two leave it dark and say so at boot, a redirect address that is not https is refused", () => {
    const base = { version: 1, environment: "test", public_api: { bind_host: "127.0.0.1", port: 4310 }, worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: 4311 },
      database: { connection_secret_ref: "env://X" }, adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" }, test_resources: { enabled: false } };
    const block = { credential_key_secret_ref: "env://K", google_photos_client_id: "123-abc.apps.googleusercontent.com", google_photos_client_secret_ref: "env://S", google_photos_redirect_uri: "https://portal.example.test/v1/photo-connections/google/callback" };
    const lines: string[] = [];
    assert.deepEqual(photoLibraryPortalSettings(validateArchitectureProfile({ ...base, photo_library: block }), (l) => lines.push(l))?.google,
      { clientId: block.google_photos_client_id, clientSecretRef: "env://S", redirectUri: block.google_photos_redirect_uri });
    assert.equal(lines.length, 0);
    const { google_photos_client_secret_ref: _drop, ...partial } = block;
    const dark = photoLibraryPortalSettings(validateArchitectureProfile({ ...base, photo_library: partial }), (l) => lines.push(l));
    assert.equal(dark?.google, undefined);
    assert.equal(dark?.credentialKeySecretRef, "env://K", "Immich is not affected");
    assert.ok(lines.some((l) => l.includes("photo_library.google_incomplete") && l.includes("google_photos_client_secret_ref")), "loud, naming what is missing");
    assert.doesNotMatch(lines.join(""), /env:\/\/S|apps\.googleusercontent/, "no value in the line");
    // A bad redirect address sets the whole block aside (the existing rule for an invalid photo_library block): Google dark, said once.
    const set: string[] = [];
    const aside = photoLibraryPortalSettings(validateArchitectureProfile({ ...base, photo_library: { ...block, google_photos_redirect_uri: "http://portal.example.test/cb" } }), (l) => set.push(l));
    assert.equal(aside, undefined);
    assert.ok(set.some((l) => l.includes("photo_library.disabled") && l.includes("google_photos_redirect_uri")));
  });

  // ── AC-16: the flow ─────────────────────────────────────────────────────────────────────────────────────────────────────
  test("AC-16: start redirects to Google with PKCE S256, offline access, the three narrow scopes and the profile's own redirect address; the state is kept as a digest", async () => {
    const app = buildApp(profile, { portal: portalDeps(settings()) });
    try {
      // The request tries to choose the redirect address: it is ignored.
      const response = await call(app, "alice", "GET", "/v1/photo-connections/google/start?redirect_uri=https://evil.example.test/steal&state=chosen");
      assert.equal(response.statusCode, 302);
      const location = new URL(String(response.headers.location));
      assert.equal(`${location.origin}${location.pathname}`, `${google.url}/o/oauth2/v2/auth`);
      const q = location.searchParams;
      assert.equal(q.get("client_id"), google.clientId);
      assert.equal(q.get("redirect_uri"), google.redirectUri, "fixed in the profile, never the request's");
      assert.equal(q.get("response_type"), "code");
      assert.equal(q.get("code_challenge_method"), "S256");
      assert.equal(q.get("access_type"), "offline");
      assert.equal(q.get("prompt"), "consent");
      assert.deepEqual(q.get("scope")!.split(" ").sort(), [...ALL_SCOPES].sort(), "exactly the three app-created scopes, nothing of the user's own library");
      assert.match(q.get("state")!, /^[A-Za-z0-9_-]{43}$/);
      assert.notEqual(q.get("state"), "chosen");
      assert.match(q.get("code_challenge")!, /^[A-Za-z0-9_-]{43}$/);
      assert.match(String(response.headers["cache-control"]), /no-store/);
      const state = q.get("state")!;
      states.add(state);
      const [row] = (await pool.query("SELECT * FROM control_plane.photo_oauth_states")).rows;
      assert.equal(row.user_id, ids.alice);
      assert.equal(row.session_id, `wsess_${suffix}alice`, "bound to the session that asked");
      assert.ok(row.expires_at.getTime() - Date.now() <= 600_000 && row.expires_at.getTime() - Date.now() > 590_000, "ten minutes");
      assertNoSecret(JSON.stringify(row), "the stored state row");
      assert.ok(!JSON.stringify(row).includes(state), "the state itself is not stored, only its digest");
      assert.notEqual(row.state_digest, state);
      // Nothing is stored as a connection by starting.
      assert.deepEqual(await rowsOf(ids.alice), []);
      // A second start replaces the first: one pending flow per user.
      await start(app, "alice");
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.photo_oauth_states WHERE user_id = $1", [ids.alice])).rows[0].n, 1);
    } finally { await app.close(); }
  });

  test("AC-16: the whole road makes an active default connection with the refresh token sealed, and every response says only a fixed code", async () => {
    const app = buildApp(profile, { portal: portalDeps(settings()) });
    try {
      const { response, refreshToken, state } = await connectGoogle(app, "alice");
      assert.equal(response.statusCode, 302);
      assert.equal(where(response), "/trips?photo=google_connected");
      const [row] = await rowsOf(ids.alice);
      assert.deepEqual([row.provider, row.status, row.is_default, row.server_url, row.public_url, row.last_error_code], ["google_photos", "active", true, null, null, null]);
      assert.equal(decryptCredential(credentialKey, { ciphertext: row.credential_ct, keyId: row.credential_key_id }, { connectionId: row.id, userId: ids.alice }), refreshToken,
        "the refresh token is what is sealed");
      assertNoSecret(JSON.stringify(row), "the stored connection row");
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.photo_oauth_states")).rows[0].n, 0, "the state was spent");
      const listed = await call(app, "alice", "GET", "/v1/photo-connections");
      assert.deepEqual(listed.json(), {
        connections: [{ id: row.id, service: "google_photos", serverUrl: null, publicUrl: null, state: "active", isDefault: true, lastCheckedAt: listed.json().connections[0].lastCheckedAt, lastErrorCode: null }],
        providers: { immich: true, google: true },
      });
      // The state is spent: replaying the same callback does nothing.
      const replay = await call(app, "alice", "GET", `/v1/photo-connections/google/callback?code=anything&state=${state}`);
      assert.equal(where(replay), "/trips?photo=google_error&code=state_invalid");
      assert.equal((await rowsOf(ids.alice)).length, 1);
      // Connecting again replaces it in place: same id, one connection.
      const again = await connectGoogle(app, "alice");
      assert.equal(where(again.response), "/trips?photo=google_connected");
      const rows = await rowsOf(ids.alice);
      assert.deepEqual(rows.map((r) => r.id), [row.id]);
      assert.equal(decryptCredential(credentialKey, { ciphertext: rows[0].credential_ct, keyId: rows[0].credential_key_id }, { connectionId: row.id, userId: ids.alice }), again.refreshToken);
    } finally { await app.close(); }
  });

  test("AC-16: a state that does not match is refused and nothing is stored: unknown, malformed, another user's, another session's, expired, replayed", async () => {
    const app = buildApp(profile, { portal: portalDeps(settings()) });
    try {
      const refused = async (who: string, state: string, code = "x") => {
        const response = await call(app, who, "GET", `/v1/photo-connections/google/callback?code=${code}&state=${encodeURIComponent(state)}`);
        assert.equal(where(response), "/trips?photo=google_error&code=state_invalid", `${who} with ${state.slice(0, 8)}`);
      };
      await refused("alice", "A".repeat(43)); // well formed, never issued
      await refused("alice", "short");
      await refused("alice", "");
      // Alice's state, finished in BOB's session: refused, and spent, so Alice cannot finish it afterwards either.
      const a = await start(app, "alice");
      const forAlice = google.issueCode({ challenge: a.challenge });
      secrets.add(forAlice.code); secrets.add(forAlice.refreshToken);
      await refused("bob", a.state, forAlice.code);
      await refused("alice", a.state, forAlice.code);
      assert.deepEqual(await rowsOf(ids.bob), []);
      assert.deepEqual(await rowsOf(ids.alice), []);
      assert.equal(google.codes.size, 1, "Google's code was never even presented");
      // The same USER in another session is refused too: the state is bound to the session.
      const b = await start(app, "alice");
      const forB = google.issueCode({ challenge: b.challenge });
      await refused("alice2", b.state, forB.code);
      assert.deepEqual(await rowsOf(ids.alice), []);
      // Expired.
      const c = await start(app, "alice");
      await pool.query("UPDATE control_plane.photo_oauth_states SET expires_at = now() - interval '1 second'");
      await refused("alice", c.state, google.issueCode({ challenge: c.challenge }).code);
      assert.deepEqual(await rowsOf(ids.alice), []);
      // Not signed in: the dashboard with a code, never JSON, and the state is untouched.
      const d = await start(app, "alice");
      const anonymous = await call(app, null, "GET", `/v1/photo-connections/google/callback?code=x&state=${d.state}`);
      assert.equal(where(anonymous), "/trips?photo=google_error&code=not_signed_in");
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.photo_oauth_states")).rows[0].n, 1);
    } finally { await app.close(); }
  });

  test("AC-16: PKCE is enforced: a code issued against another challenge is refused by Google and nothing is stored", async () => {
    const app = buildApp(profile, { portal: portalDeps(settings()) });
    try {
      const { state } = await start(app, "alice");
      const other = google.issueCode({ challenge: "x".repeat(43) });
      secrets.add(other.code); secrets.add(other.refreshToken);
      const response = await call(app, "alice", "GET", `/v1/photo-connections/google/callback?code=${encodeURIComponent(other.code)}&state=${state}`);
      assert.equal(where(response), "/trips?photo=google_error&code=code_rejected");
      assert.deepEqual(await rowsOf(ids.alice), []);
      // The token request carried the verifier, the code, the fixed redirect address and the client's own secret.
      const exchange = google.hits.find((hit) => hit.path === "/token")!;
      const form = new URLSearchParams(exchange.body);
      assert.deepEqual([form.get("grant_type"), form.get("redirect_uri"), form.get("client_id")], ["authorization_code", google.redirectUri, google.clientId]);
      assert.match(form.get("code_verifier")!, /^[A-Za-z0-9_-]{43}$/);
    } finally { await app.close(); }
  });

  test("a user who unticks a scope, a Google answer without a refresh token, a refused consent and Google's own error text each store nothing and show a fixed code", async () => {
    const app = buildApp(profile, { portal: portalDeps(settings()) });
    try {
      const noEdit = await connectGoogle(app, "alice", { scopes: [SCOPE_APPEND, SCOPE_READ] });
      assert.equal(where(noEdit.response), "/trips?photo=google_error&code=scope_missing");
      const noRefresh = await connectGoogle(app, "alice", { omitRefreshToken: true });
      assert.equal(where(noRefresh.response), "/trips?photo=google_error&code=no_refresh_token");
      const denied = await start(app, "alice");
      assert.equal(where(await call(app, "alice", "GET", `/v1/photo-connections/google/callback?error=access_denied&state=${denied.state}`)), "/trips?photo=google_error&code=access_denied");
      const odd = await start(app, "alice");
      const text = encodeURIComponent("<script>alert(1)</script> refresh_token=1//SECRET");
      const oddResponse = await call(app, "alice", "GET", `/v1/photo-connections/google/callback?error=${text}&error_description=${text}&state=${odd.state}`);
      assert.equal(where(oddResponse), "/trips?photo=google_error&code=google_refused", "Google's words are never echoed");
      assert.doesNotMatch(oddResponse.body + JSON.stringify(oddResponse.headers), /script|SECRET/);
      assert.deepEqual(await rowsOf(ids.alice), []);
    } finally { await app.close(); }
  });

  test("a client secret Google refuses is the deployment's fault: a fixed code for the person, a loud log for the operator, no connection changed", async () => {
    const app = buildApp(profile, { portal: portalDeps(settings({ resolveSecret: async (ref) => (ref.endsWith(CLIENT_SECRET_ENV) ? "wrong-client-secret" : process.env[KEY_ENV]!) })) });
    try {
      logs.length = 0;
      const { response } = await connectGoogle(app, "alice");
      assert.equal(where(response), "/trips?photo=google_error&code=exchange_failed");
      assert.ok(logs.some((l) => l.includes("photo_library.google_client_rejected") && l.includes('"level":"error"')));
      assert.deepEqual(await rowsOf(ids.alice), []);
    } finally { await app.close(); }
  });

  test("a Telegram-minted session can neither start nor finish the connection (403), like the Immich routes", async () => {
    const app = buildApp(profile, { portal: portalDeps(settings()) });
    try {
      for (const url of ["/v1/photo-connections/google/start", "/v1/photo-connections/google/callback?code=x&state=y"]) {
        const response = await call(app, "aliceScoped", "GET", url);
        assert.equal(response.statusCode, 403, url);
      }
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.photo_oauth_states")).rows[0].n, 0);
      assert.deepEqual(await rowsOf(ids.alice), []);
    } finally { await app.close(); }
    // The scope is judged BEFORE the configuration: even with Google dark, or no photo library at all, the answer is the 403.
    for (const photoLibrary of [settings({}, false), undefined]) {
      const dark = buildApp(profile, { portal: portalDeps(photoLibrary) });
      try {
        for (const url of ["/v1/photo-connections/google/start", "/v1/photo-connections/google/callback?code=x&state=y"]) {
          assert.equal((await call(dark, "aliceScoped", "GET", url)).statusCode, 403, `${url} with ${photoLibrary ? "Google dark" : "no library"}`);
        }
      } finally { await dark.close(); }
    }
  });

  test("F1: start refuses a cross-site request (Sec-Fetch-Site) before it spends the rate limit or touches the pending state; same-origin, same-site, none and an absent header go through", async () => {
    const app = buildApp(profile, { portal: portalDeps(settings()) });
    try {
      const pending = await start(app, "bob"); // a connect the user has under way
      const rows = async () => (await pool.query("SELECT state_digest FROM control_plane.photo_oauth_states WHERE user_id = $1", [ids.bob])).rows;
      assert.equal((await rows()).length, 1);
      for (let n = 0; n < PHOTO_CONNECT_ATTEMPT_LIMIT * 2; n++) {
        const response = await call(app, "bob", "GET", "/v1/photo-connections/google/start", { "sec-fetch-site": "cross-site" });
        assert.deepEqual([response.statusCode, response.json().error], [403, "CROSS_SITE_REFUSED"]);
        assert.equal(response.headers.location, undefined, "no redirect to Google");
      }
      const intact = await rows();
      assert.deepEqual(intact, [{ state_digest: createHash("sha256").update(pending.state).digest("hex") }], "the pending connect was not cancelled");
      // The legitimate navigations all still work, and the refusals above did not use up the allowance: with the first start these are the account's whole limit of five.
      const allowed: Array<Record<string, string>> = [{ "sec-fetch-site": "same-origin" }, { "sec-fetch-site": "same-site" }, { "sec-fetch-site": "none" }, {}];
      assert.equal(allowed.length + 1, PHOTO_CONNECT_ATTEMPT_LIMIT);
      for (const headers of allowed) assert.equal((await call(app, "bob", "GET", "/v1/photo-connections/google/start", headers)).statusCode, 302, JSON.stringify(headers));
      assert.equal((await rows()).length, 1, "one pending state per user, replaced by the legitimate start");
      assert.notDeepEqual(await rows(), intact);
      assert.equal((await call(app, "bob", "GET", "/v1/photo-connections/google/start", { "sec-fetch-site": " Cross-Site " })).statusCode, 403, "case and padding do not get past it");
    } finally { await app.close(); }
  });

  test("F1: a cross-site request to start is refused for an anonymous caller too (401 first), and a Telegram-minted session still gets its 403 first", async () => {
    const app = buildApp(profile, { portal: portalDeps(settings()) });
    try {
      assert.equal((await call(app, null, "GET", "/v1/photo-connections/google/start", { "sec-fetch-site": "cross-site" })).statusCode, 401);
      assert.equal((await call(app, "aliceScoped", "GET", "/v1/photo-connections/google/start", { "sec-fetch-site": "cross-site" })).statusCode, 403);
    } finally { await app.close(); }
  });

  test("F2: an anonymous callback answers the same 302 not_signed_in whether Google is lit, dark, or the photo library absent; a Telegram-minted session still gets 403 first", async () => {
    const url = "/v1/photo-connections/google/callback?code=x&state=y";
    for (const photoLibrary of [settings(), settings({}, false), undefined]) {
      const label = photoLibrary ? (photoLibrary.google ? "lit" : "dark") : "no library";
      const app = buildApp(profile, { portal: portalDeps(photoLibrary) });
      try {
        const anonymous = await call(app, null, "GET", url);
        assert.deepEqual([anonymous.statusCode, where(anonymous)], [302, "/trips?photo=google_error&code=not_signed_in"], label);
        assert.equal((await call(app, "aliceScoped", "GET", url)).statusCode, 403, label);
        // A signed-in caller still learns that Google is dark.
        if (label !== "lit") assert.equal((await call(app, "alice", "GET", url)).statusCode, 503, label);
      } finally { await app.close(); }
    }
  });

  test("OPEN RISK (documented, not fixed): connecting again, possibly as ANOTHER Google account, keeps the connection id and the album mapping of the first; the stale mapping is only dropped when Google answers 404 for it", async () => {
    const app = buildApp(profile, { portal: portalDeps(settings()) });
    try {
      const first = await connectGoogle(app, "alice");
      assert.equal(where(first.response), "/trips?photo=google_connected");
      const [connection] = await rowsOf(ids.alice);
      const tripId = await setUpTrip(ids.alice);
      await pool.query("INSERT INTO control_plane.photo_google_albums(connection_id, trip_id, kind, album_id) VALUES ($1, $2, 'trip', 'alb_of_the_first_account')", [connection.id, tripId]);
      // The stand-in has no notion of two Google accounts, so "another account" is shown only as far as Kinerary can see it: a second
      // consent, with a different refresh token, on the same Kinerary user.
      const second = await connectGoogle(app, "alice");
      assert.notEqual(second.refreshToken, first.refreshToken);
      assert.deepEqual((await rowsOf(ids.alice)).map((r) => r.id), [connection.id], "replaced in place: one connection, the same id");
      const kept = await pool.query("SELECT album_id FROM control_plane.photo_google_albums WHERE connection_id = $1", [connection.id]);
      assert.deepEqual(kept.rows, [{ album_id: "alb_of_the_first_account" }],
        "OPEN RISK: nothing clears the first account's album mapping on a reconnect. What protects the second account is Google: with only app-created scopes an id from the first account answers 404 and the adapter makes a fresh album (see the 404 tests below). Revisit if Google ever resolves it.");
    } finally { await app.close(); }
  });

  test("start is rate-limited per account like the other photo-library attempts", async () => {
    const app = buildApp(profile, { portal: portalDeps(settings()) });
    try {
      for (let n = 0; n < PHOTO_CONNECT_ATTEMPT_LIMIT; n++) assert.equal((await call(app, "bob", "GET", "/v1/photo-connections/google/start")).statusCode, 302);
      const over = await call(app, "bob", "GET", "/v1/photo-connections/google/start");
      assert.equal(over.statusCode, 429);
      assert.match(String(over.headers["retry-after"]), /^\d+$/);
      assert.deepEqual(over.json(), { error: "RATE_LIMITED" });
    } finally { await app.close(); }
  });

  // ── AC-6 and the test button ────────────────────────────────────────────────────────────────────────────────────────────
  test("AC-6: testing a Google connection works, and once the refresh token is revoked it becomes needs_reconnect (invalid_grant) without a retry loop", async () => {
    const app = buildApp(profile, { portal: portalDeps(settings()) });
    try {
      const { refreshToken } = await connectGoogle(app, "alice");
      const [row] = await rowsOf(ids.alice);
      const ok = await call(app, "alice", "POST", `/v1/photo-connections/${row.id}/test`);
      assert.equal(ok.statusCode, 200);
      assert.deepEqual([ok.json().check, ok.json().connection.state], [{ ok: true }, "active"]);
      google.refreshTokens.delete(refreshToken); // the user revoked Kinerary at Google
      const before = google.hits.length;
      const bad = await call(app, "alice", "POST", `/v1/photo-connections/${row.id}/test`);
      assert.deepEqual([bad.json().check.ok, bad.json().check.error, bad.json().connection.state, bad.json().connection.lastErrorCode], [false, "invalid_grant", "needs_reconnect", "invalid_grant"]);
      assert.equal(google.hits.length - before, 1, "one token call, no loop");
      // Reconnecting (same row, new token) makes it active again.
      await connectGoogle(app, "alice");
      assert.deepEqual((await rowsOf(ids.alice)).map((r) => [r.id, r.status, r.last_error_code]), [[row.id, "active", null]]);
    } finally { await app.close(); }
    // Google dark while a Google connection exists: the test says so (503), it does not flip the connection.
    const dark = buildApp(profile, { portal: portalDeps(settings({}, false)) });
    try {
      const [row] = await rowsOf(ids.alice);
      const response = await call(dark, "alice", "POST", `/v1/photo-connections/${row.id}/test`);
      assert.deepEqual([response.statusCode, response.json().error], [503, "google_photos_not_configured"]);
      assert.equal((await rowsOf(ids.alice))[0].status, "active");
    } finally { await dark.close(); }
  });

  test("disconnecting a Google connection deletes the row and its album and item maps, and touches nothing at Google", async () => {
    const app = buildApp(profile, { portal: portalDeps(settings()) });
    try {
      await connectGoogle(app, "alice");
      const [row] = await rowsOf(ids.alice);
      const tripId = await setUpTrip(ids.alice);
      await pool.query("INSERT INTO control_plane.photo_google_albums(connection_id, trip_id, kind, album_id) VALUES ($1, $2, 'trip', 'alb_x')", [row.id, tripId]);
      await pool.query("INSERT INTO control_plane.photo_google_items(connection_id, device_asset_id, media_item_id) VALUES ($1, 'kinerary:t:p', 'mi_x')", [row.id]);
      const before = google.hits.length;
      const gone = await call(app, "alice", "DELETE", `/v1/photo-connections/${row.id}`);
      assert.equal(gone.statusCode, 200);
      assert.deepEqual(await rowsOf(ids.alice), []);
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.photo_google_albums")).rows[0].n, 0);
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.photo_google_items")).rows[0].n, 0);
      assert.equal(google.hits.length, before, "Google was not called");
    } finally { await app.close(); }
  });

  // ── the adapter (AC-17, AC-18, P1, P2) ──────────────────────────────────────────────────────────────────────────────────
  describe("the adapter", () => {
    let tripId: string;
    let connectionId: string;
    let refreshToken: string;
    let store: GoogleMappingStore;
    const adapterOf = (over: Partial<Parameters<typeof createGoogleAdapter>[0]> = {}): PhotoLibraryAdapter => createGoogleAdapter({
      refreshToken, clientId: google.clientId, clientSecret: google.clientSecret,
      endpoints: { authorizeUrl: `${google.url}/o/oauth2/v2/auth`, tokenUrl: `${google.url}/token`, apiBase: google.url },
      guard: { allowedPrivateHosts: ["127.0.0.1"], timeoutMs: 3000 }, store, tripTitle: "Alsace family trip", ...over,
    });
    beforeEach(async () => {
      await pool.query("DELETE FROM control_plane.trip_memberships WHERE user_id = ANY($1)", [Object.values(ids)]);
      const seeded = await seedGoogleConnection(ids.alice);
      connectionId = seeded.id; refreshToken = seeded.refreshToken;
      tripId = await setUpTrip(ids.alice);
      store = createGoogleMappingStore(pool, connectionId);
    });

    test("AC-17: ONE album per trip, named like the trip, created once; \"Best of\" is a second; another trip of the same name gets its own; the user's own albums are never read", async () => {
      const own = google.seedForeignAlbum("Alsace family trip");
      const adapter = adapterOf();
      const first = await adapter.ensureAlbum({ tripId, name: "Colmar", kind: "trip" });
      assert.equal(google.albums.get(first.albumRef)!.title, "Alsace family trip", "named like the trip, not like the phase");
      assert.notEqual(first.albumRef, own.id, "a person's album of the same name is not Kinerary's");
      assert.deepEqual((await adapter.ensureAlbum({ tripId, name: "Strasbourg", kind: "trip" })).albumRef, first.albumRef, "a second phase uses the same album");
      assert.equal([...google.albums.values()].filter((a) => a.appCreated).length, 1);
      const best = await adapter.ensureAlbum({ tripId, name: "Best of Alsace family trip", kind: "best" });
      assert.equal(google.albums.get(best.albumRef)!.title, "Best of Alsace family trip");
      assert.notEqual(best.albumRef, first.albumRef);
      const otherTrip = await setUpTrip(ids.alice);
      const second = await adapter.ensureAlbum({ tripId: otherTrip, name: "Colmar", kind: "trip" });
      assert.notEqual(second.albumRef, first.albumRef, "two trips with one title never share an album");
      assert.equal(google.hits.filter((h) => h.method === "POST" && h.path === "/v1/albums").length, 3);
      assert.deepEqual(google.albums.get(own.id)!.mediaItemIds, [], "the user's own album was not touched");
    });

    test("F4: the album's productUrl is stored only when it is an https address on photos.google.com or photos.app.goo.gl; anything else is stored as null", async () => {
      const storedFor = async (productUrl: string | undefined, n: number): Promise<string | null> => {
        google.albumProductUrl = productUrl;
        const trip = await setUpTrip(ids.alice, `Pinned ${n}`);
        const { albumRef } = await adapterOf().ensureAlbum({ tripId: trip, name: "Colmar", kind: "trip" });
        const rows = await pool.query("SELECT product_url FROM control_plane.photo_google_albums WHERE connection_id = $1 AND trip_id = $2 AND album_id = $3", [connectionId, trip, albumRef]);
        assert.equal(rows.rows.length, 1, `the album is stored whatever the address (${productUrl})`);
        return rows.rows[0].product_url as string | null;
      };
      const kept = ["https://photos.google.com/lr/album/AF1Qip-abc", "https://photos.app.goo.gl/abc123", "https://PHOTOS.GOOGLE.COM/lr/album/x"];
      const dropped = [
        "https://evil.example.test/phish", "https://photos.google.com.evil.example.test/lr/album/x", "https://evilphotos.google.com/x",
        "https://photos.google.com@evil.example.test/x", "https://user:pw@photos.google.com/x", "https://photos.google.com:8443/x",
        "http://photos.google.com/lr/album/x", "javascript:alert(1)", "https://example.test/https://photos.google.com/", "https://google.com/x",
        "https://photos.google.com/has space", "https://photos.google.com/" + "a".repeat(2100), "", "not a url",
      ];
      let n = 0;
      for (const url of kept) assert.equal(await storedFor(url, n++), url, url);
      for (const url of dropped) assert.equal(await storedFor(url, n++), null, url.slice(0, 80));
      assert.equal(await storedFor(undefined, n++), null, "none given");
    });

    test("AC-17/AC-22/P2: the original bytes go into the trip's album untouched, the description follows by PATCH (cut to Google's limit), and a re-run does not upload twice", async () => {
      const adapter = adapterOf();
      const { albumRef } = await adapter.ensureAlbum({ tripId, name: "Colmar", kind: "trip" });
      const done = await adapter.upload({ albumRef, deviceAssetId: `kinerary:${tripId}:p1`, filename: "sunset é.jpg", contentType: "image/jpeg", bytes: ORIGINAL, takenAt: null });
      assert.deepEqual([done.duplicate, done.ours], [false, true]);
      const item = google.items.get(done.assetRef)!;
      assert.ok(item.bytes.equals(ORIGINAL), "byte for byte");
      assert.equal(item.mimeType, "image/jpeg");
      assert.deepEqual(item.albumIds, [albumRef]);
      assert.match(item.fileName, /^sunset _\.jpg$/);
      await adapter.describe({ assetRef: done.assetRef, description: "Sunset over the old town\nBy Noa · Colmar · 3 December 2026" });
      assert.equal(item.description, "Sunset over the old town\nBy Noa · Colmar · 3 December 2026");
      await adapter.describe({ assetRef: done.assetRef, description: "é".repeat(4000) });
      assert.ok(item.description.length < 1000 && item.description.endsWith("…"), "cut under Google's limit, with an ellipsis");
      // A lost claim runs the job again: the mapping answers, and Google gets no second upload.
      const uploads = () => google.hits.filter((h) => h.path === "/v1/uploads").length;
      const before = uploads();
      const again = await adapter.upload({ albumRef, deviceAssetId: `kinerary:${tripId}:p1`, filename: "sunset.jpg", contentType: "image/jpeg", bytes: ORIGINAL, takenAt: null });
      assert.deepEqual([again.assetRef, again.duplicate], [done.assetRef, true]);
      assert.equal(uploads(), before);
      assert.equal(google.items.size, 1);
      // findAsset is the mapping, and finds only what Kinerary uploaded.
      assert.deepEqual(await adapter.findAsset({ albumRef, deviceAssetId: `kinerary:${tripId}:p1` }), { assetRef: done.assetRef });
      assert.equal(await adapter.findAsset({ albumRef, deviceAssetId: `kinerary:${tripId}:never` }), null);
      // The mapped item is gone for this account (a reconnect with another Google account): the photo is sent afresh.
      google.items.delete(done.assetRef);
      const fresh = await adapter.upload({ albumRef, deviceAssetId: `kinerary:${tripId}:p1`, filename: "sunset.jpg", contentType: "image/jpeg", bytes: ORIGINAL, takenAt: null });
      assert.notEqual(fresh.assetRef, done.assetRef);
      assert.equal(uploads(), before + 1);
    });

    test("a 200 from batchCreate that carries a failed item is a failure, and nothing is mapped", async () => {
      const adapter = adapterOf();
      const { albumRef } = await adapter.ensureAlbum({ tripId, name: "Colmar", kind: "trip" });
      google.failItems = true; // Google answers 200 with `status: { code: 13 }` on the item
      await assert.rejects(
        () => adapter.upload({ albumRef, deviceAssetId: `kinerary:${tripId}:bad`, filename: "x.jpg", contentType: "image/jpeg", bytes: ORIGINAL, takenAt: null }),
        (error: unknown) => error instanceof PhotoLibraryOpError && error.code === "rejected");
      assert.equal(await adapter.findAsset({ albumRef, deviceAssetId: `kinerary:${tripId}:bad` }), null);
      assert.equal(google.items.size, 0);
    });

    test("batchCreate gets the upload's long deadline: an answer slower than the short default is waited for, not abandoned after Google created the item", async () => {
      // No explicit timeout in the guard, as in production: the short default (5 s) is for token calls; photo calls get the long one.
      const adapter = adapterOf({ guard: { allowedPrivateHosts: ["127.0.0.1"] } });
      const { albumRef } = await adapter.ensureAlbum({ tripId, name: "Colmar", kind: "trip" });
      google.batchCreateDelayMs = 5_500;
      const done = await adapter.upload({ albumRef, deviceAssetId: `kinerary:${tripId}:slow`, filename: "a.jpg", contentType: "image/jpeg", bytes: ORIGINAL, takenAt: null });
      assert.deepEqual(await adapter.findAsset({ albumRef, deviceAssetId: `kinerary:${tripId}:slow` }), { assetRef: done.assetRef }, "mapped, so a retry cannot upload it twice");
      assert.equal(google.items.size, 1);
    });

    test("AC-23-shaped: \"Best of\" gets the photo once, a repeat sends nothing (Google's answer to a second add is undocumented), and there is no favourite", async () => {
      const adapter = adapterOf();
      const { albumRef } = await adapter.ensureAlbum({ tripId, name: "Colmar", kind: "trip" });
      const done = await adapter.upload({ albumRef, deviceAssetId: `kinerary:${tripId}:p2`, filename: "a.jpg", contentType: "image/jpeg", bytes: ORIGINAL, takenAt: null });
      const bestAlbum = await adapter.ensureAlbum({ tripId, name: "Best of Alsace family trip", kind: "best" });
      assert.deepEqual(await adapter.addToBest({ assetRef: done.assetRef, albumRef: bestAlbum.albumRef }), { favourite: false });
      assert.deepEqual(google.albums.get(bestAlbum.albumRef)!.mediaItemIds, [done.assetRef]);
      const adds = () => google.hits.filter((h) => h.path.endsWith(":batchAddMediaItems")).length;
      const before = adds();
      await adapter.addToBest({ assetRef: done.assetRef, albumRef: bestAlbum.albumRef }); // would be a 409 from the stand-in
      assert.equal(adds(), before);
    });

    test("AC-18: there is no share link, and Google is never asked for one (albums:share is gone from its API), whatever the stand-in would answer", async () => {
      const adapter = adapterOf();
      const { albumRef } = await adapter.ensureAlbum({ tripId, name: "Colmar", kind: "trip" });
      for (const mode of ["refuse", "link"] as const) {
        google.shareMode = mode;
        assert.equal(await adapter.shareLink({ albumRef, publicUrl: "https://photos.example.test" }), null);
      }
      assert.equal(google.hits.some((h) => h.path.includes(":share")), false);
    });

    test("AC-6: a revoked refresh token is `unauthorized` (and check says invalid_grant); a 401 or 403 on a call is too; a wrong client secret is the client's, not the user's", async () => {
      const adapter = adapterOf();
      assert.deepEqual(await adapter.check(), { ok: true });
      google.refreshTokens.delete(refreshToken);
      assert.deepEqual(await adapter.check(), { ok: false, code: "invalid_grant" });
      await assert.rejects(() => adapterOf().ensureAlbum({ tripId, name: "x", kind: "best" }), (e: unknown) => e instanceof PhotoLibraryOpError && e.code === "unauthorized");
      google.refreshTokens.add(refreshToken);
      const wrong = adapterOf({ clientSecret: "not-the-secret" });
      assert.deepEqual(await wrong.check(), { ok: false, code: "client_rejected" });
      await assert.rejects(() => wrong.ensureAlbum({ tripId, name: "y", kind: "best" }), (e: unknown) => e instanceof PhotoLibraryOpError && e.code === "client_rejected");
      google.override = (_method, path) => (path === "/v1/albums" ? 403 : undefined);
      await assert.rejects(() => adapterOf().ensureAlbum({ tripId, name: "z", kind: "best" }), (e: unknown) => e instanceof PhotoLibraryOpError && e.code === "unauthorized" && e.status === 403);
      google.override = (_method, path) => (path === "/v1/albums" ? 401 : undefined);
      await assert.rejects(() => adapterOf().ensureAlbum({ tripId, name: "z", kind: "best" }), (e: unknown) => e instanceof PhotoLibraryOpError && e.code === "unauthorized" && e.status === 401);
      google.override = () => undefined;
    });

    test("a check that finds a scope unticked says which; an unreachable Google is not the user's fault", async () => {
      const adapter = adapterOf({ endpoints: { authorizeUrl: "", tokenUrl: `${google.url}/token`, apiBase: google.url } });
      google.override = () => undefined;
      assert.deepEqual(await adapter.check(), { ok: true });
      google.override = (_method, path) => (path === "/token" ? 503 : undefined);
      assert.deepEqual(await adapter.check(), { ok: false, code: "unreachable" });
      google.override = () => undefined;
      google.refreshScopes = [SCOPE_APPEND, SCOPE_READ];
      assert.deepEqual(await adapter.check(), { ok: false, code: "scope_missing", permission: "photoslibrary.edit.appcreateddata" });
    });

    test("an album Google no longer knows is forgotten on the 404, so the next try makes a fresh one", async () => {
      const adapter = adapterOf();
      const { albumRef } = await adapter.ensureAlbum({ tripId, name: "Colmar", kind: "trip" });
      google.albums.delete(albumRef);
      await assert.rejects(
        () => adapter.upload({ albumRef, deviceAssetId: `kinerary:${tripId}:p3`, filename: "a.jpg", contentType: "image/jpeg", bytes: ORIGINAL, takenAt: null }),
        (e: unknown) => e instanceof PhotoLibraryOpError && e.code === "not_found");
      const fresh = await adapter.ensureAlbum({ tripId, name: "Colmar", kind: "trip" });
      assert.notEqual(fresh.albumRef, albumRef);
    });

    test("P1: Google's calls go only through the guard, PATCH is allowed for this adapter alone, and DELETE can never be sent", async () => {
      const resolve = async () => [{ address: "127.0.0.1", family: 4 as const }];
      const url = new URL(`${google.url}/v1/albums`);
      await assert.rejects(() => guardedFetch(url, { method: "PATCH" }, { allowedPrivateHosts: ["127.0.0.1"], resolve }), { code: "method_not_allowed" });
      await assert.rejects(() => guardedFetch(url, { method: "DELETE" as "GET" }, { allowedPrivateHosts: ["127.0.0.1"], resolve, allowPatch: true }), { code: "method_not_allowed" });
      await assert.rejects(() => guardedFetch(url, { method: "delete" as "GET" }, { allowedPrivateHosts: ["127.0.0.1"], resolve, allowPatch: true }), { code: "method_not_allowed" });
      assert.equal(google.hits.some((h) => h.method === "DELETE"), false);
      const patched = await guardedFetch(new URL(`${google.url}/v1/mediaItems/none?updateMask=description`), { method: "PATCH", headers: { authorization: "Bearer x" }, body: "{}" }, { allowedPrivateHosts: ["127.0.0.1"], resolve, allowPatch: true });
      assert.equal(patched.status, 401, "with the opt-in it reached Google");
    });
  });

  // ── the poller treats a Google default connection like an Immich one ────────────────────────────────────────────────────
  describe("the poller", () => {
    let tripId: string;
    let owner: { id: string; refreshToken: string };
    const deps = (over: Partial<PhotoLibraryPollerDeps> = {}): PhotoLibraryPollerDeps => ({
      db: pool, settings: settings(), exchangeKey: EXCHANGE, runtimeOrigin: gateway.origin, upstreamHostSuffixes: ["localhost"],
      report: createPhotoLibraryReporter({ exchangeKey: EXCHANGE, runtimeOrigin: gateway.origin, sleep: async () => {}, log: sink }),
      log: sink, ...over,
    });
    beforeEach(async () => {
      await pool.query("DELETE FROM control_plane.trip_memberships WHERE user_id = ANY($1)", [Object.values(ids)]);
      owner = await seedGoogleConnection(ids.alice);
      tripId = await setUpTrip(ids.alice);
      logs.length = 0;
    });

    test("AC-12/AC-17/AC-18/AC-21: an upload lands in the trip's ONE album (named like the trip, not the phase) with its description, the job is done with no link, then update and best jobs find it by the mapping", async () => {
      gateway.claims.push(uploadClaim(tripId));
      assert.deepEqual(await pollPhotoLibrariesOnce(deps()), { polled: 1, done: 1, skipped: 0, failed: 0 });
      const [item] = [...google.items.values()];
      assert.ok(item!.bytes.equals(ORIGINAL));
      assert.equal(item!.description, "Sunset over the old town\nBy Noa · Colmar · 3 December 2026");
      const [album] = [...google.albums.values()];
      assert.equal(album!.title, "Alsace family trip");
      assert.deepEqual(album!.mediaItemIds, [item!.id]);
      const result = gateway.results[0]!;
      assert.deepEqual({ ...result, claim_token: typeof result.claim_token }, {
        job_id: 1, claim_token: "string", status: "done", library_ref: item!.id, album_ref: album!.id, share_url: null, reason: null,
      });
      // Another phase of the same trip: the same album.
      gateway.claims.push(uploadClaim(tripId, { id: 2, album_name: "Strasbourg", device_asset_id: `kinerary:${tripId}:photo-12`, photo_id: 12 }, randomBytes(64)));
      await pollPhotoLibrariesOnce(deps());
      assert.equal([...google.albums.values()].length, 1);
      assert.equal(album!.mediaItemIds.length, 2);
      // update: the description is rewritten; best: into "Best of".
      gateway.claims.push({ job: jobOf(tripId, { id: 3, op: "update", description: "A new caption" }) });
      gateway.claims.push({ job: jobOf(tripId, { id: 4, op: "best", best: true }) });
      assert.deepEqual(await pollPhotoLibrariesOnce(deps()), { polled: 1, done: 2, skipped: 0, failed: 0 });
      assert.equal(item!.description, "A new caption");
      const best = [...google.albums.values()].find((a) => a.title === "Best of Alsace family trip")!;
      assert.deepEqual(best.mediaItemIds, [item!.id]);
      assert.ok(!logs.some((l) => l.includes("favourite_denied")), "no key is blamed for a favourite Google has no call for");
      // A best job for a photo no longer best needs nothing at all.
      gateway.claims.push({ job: jobOf(tripId, { id: 5, op: "best", best: false }) });
      await pollPhotoLibrariesOnce(deps());
      assert.deepEqual([gateway.results.at(-1)!.status, gateway.results.at(-1)!.reason], ["skipped", "not_best"]);
    });

    test("AC-6: a revoked token fails the job once with a fixed reason, makes the connection needs_reconnect, and the next tick claims nothing", async () => {
      google.refreshTokens.delete(owner.refreshToken);
      gateway.claims.push(uploadClaim(tripId));
      assert.deepEqual(await pollPhotoLibrariesOnce(deps()), { polled: 1, done: 0, skipped: 0, failed: 1 });
      assert.deepEqual([gateway.results[0]!.status, gateway.results[0]!.reason], ["failed", "library_needs_reconnect"]);
      const [row] = await rowsOf(ids.alice);
      assert.deepEqual([row.status, row.last_error_code], ["needs_reconnect", "invalid_grant"]);
      const claimsBefore = gateway.requests.filter((r) => r.url.endsWith("/claim")).length;
      assert.deepEqual(await pollPhotoLibrariesOnce(deps()), { polled: 0, done: 0, skipped: 0, failed: 0 });
      assert.equal(gateway.requests.filter((r) => r.url.endsWith("/claim")).length, claimsBefore, "no retry loop");
    });

    test("Google dark (the profile's values removed) while the owner has a Google connection: nothing is claimed, the operator is told, the connection is left alone", async () => {
      gateway.claims.push(uploadClaim(tripId));
      const summary = await pollPhotoLibrariesOnce(deps({ settings: settings({}, false) }));
      assert.deepEqual(summary, { polled: 0, done: 0, skipped: 0, failed: 0 });
      assert.equal(gateway.requests.filter((r) => r.url.endsWith("/claim")).length, 0);
      assert.ok(logs.some((l) => l.includes("photo_library_poll.google_unavailable") && l.includes('"level":"error"')));
      assert.equal((await rowsOf(ids.alice))[0].status, "active");
      assert.equal(gateway.claims.length, 1, "the job is still waiting");
    });

    test("the settings of the trip decide as for Immich: sync off, or the switch off, claims nothing", async () => {
      await pool.query("INSERT INTO control_plane.trip_photo_library(trip_id, sync_enabled, updated_by) VALUES ($1, false, $2)", [tripId, ids.alice]);
      gateway.claims.push(uploadClaim(tripId));
      assert.equal((await pollPhotoLibrariesOnce(deps())).polled, 0);
      await pool.query("DELETE FROM control_plane.trip_photo_library");
      assert.equal((await setFeatureSwitch(pool, { switch: "photo_library", enabled: false, scope: "trip", trip: tripId, live: true, by: "test" })).ok, true);
      assert.equal((await pollPhotoLibrariesOnce(deps())).polled, 0);
      assert.equal(gateway.requests.length, 0);
    });
  });

  // ── AC-3: the scan ──────────────────────────────────────────────────────────────────────────────────────────────────────
  test("AC-3: no refresh token, access token, client secret, code, state or verifier is in any response, any log line or any stored column", async () => {
    // Run the failure paths too, so the adversarial stand-in's echoes are in `seen`.
    const app = buildApp(profile, { portal: portalDeps(settings()) });
    try {
      const { refreshToken } = await connectGoogle(app, "alice");
      const [row] = await rowsOf(ids.alice);
      google.refreshTokens.delete(refreshToken);
      await call(app, "alice", "POST", `/v1/photo-connections/${row.id}/test`);
      await connectGoogle(app, "alice", { scopes: [SCOPE_APPEND] });
      const { state } = await start(app, "alice");
      const [stateRow] = (await pool.query("SELECT * FROM control_plane.photo_oauth_states WHERE user_id = $1", [ids.alice])).rows;
      const verifier = decryptCredential(credentialKey, { ciphertext: stateRow.verifier_ct, keyId: stateRow.credential_key_id }, { connectionId: stateRow.state_digest, userId: ids.alice });
      secrets.add(verifier);
      assert.notEqual(stateRow.verifier_ct, verifier);
      assertNoSecret(JSON.stringify(stateRow), "the stored state row");
      assert.ok(!JSON.stringify(stateRow).includes(state));
      const rows = (await pool.query("SELECT * FROM control_plane.photo_connections")).rows;
      assertNoSecret(JSON.stringify(rows), "photo_connections");
      assertNoSecret(JSON.stringify((await pool.query("SELECT * FROM control_plane.photo_google_albums")).rows), "photo_google_albums");
      assertNoSecret(JSON.stringify((await pool.query("SELECT * FROM control_plane.photo_google_items")).rows), "photo_google_items");
    } finally { await app.close(); }
    for (const token of google.issuedAccessTokens) secrets.add(token);
    assert.ok(google.issuedAccessTokens.size > 0 && secrets.size > 10, "there was something to look for");
    for (const [index, line] of seen.entries()) assertNoSecret(line, `response ${index}`);
    for (const line of allLogs) assertNoSecret(line, "a log line");
    for (const line of allResults) assertNoSecret(line, "a result reported to a trip's site");
    assert.ok(allLogs.length > 0 && allResults.length > 0, "the scan saw the poller's logs and results");
    for (const state of states) {
      for (const line of [...allLogs, ...seen, ...allResults]) assert.ok(!line.includes(state), "a state value is in a log line or an answer");
    }
  });

  test("redaction: the OAuth names, in a field or quoted as form text, never reach a log line; ordinary fields are not blanked", () => {
    const line = structuredLog("warn", "x", {
      code_verifier: "V1", oauthState: "S1", authorization_code: "C1", refresh_token: "R1", access_token: "A1", client_secret: "K1",
      text: "code_verifier=VVV&refresh_token=RRR client_secret=KKK", lifecycle_state: "active", safe_error_code: "invalid_grant",
    });
    for (const leaked of ["V1", "S1", "C1", "R1", "A1", "K1", "VVV", "RRR", "KKK"]) assert.ok(!line.includes(`"${leaked}"`) && !line.includes(`=${leaked}`), leaked);
    assert.match(line, /"lifecycle_state":"active"/);
    assert.match(line, /"safe_error_code":"invalid_grant"/);
  });
});
