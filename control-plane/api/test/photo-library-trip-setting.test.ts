/**
 * A trip's photo-library setting (#699 S2a, AC-9, AC-10 server side): GET and PUT /v1/trips/:id/photo-library, through the
 * portal's own session and CSRF handling. Organizer only (the owner, or an organizer with dashboard access): a member is
 * refused 403, another account's trip and an unknown one are the same 404. The library shown is the trip OWNER's default
 * active connection, never the caller's, and never the credential.
 *
 * Own database: point CONTROL_PLANE_TEST_DATABASE_URL at your own `cptest_<name>`.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, test } from "node:test";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { validateArchitectureProfile } from "../src/config.js";
import { setFeatureSwitch } from "../src/feature-switches.js";
import { applyMigrations } from "../src/migrations.js";
import { encryptCredential, credentialKeyFromSecret } from "../src/photo-credentials.js";
import { sha256, type PortalDependencies } from "../src/portal.js";
import type { PhotoLibrarySettings } from "../src/photo-library.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const databaseUrl = testDatabaseUrl();
const skip = !databaseUrl;
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const ORIGIN = "http://portal.example.test";
const suffix = `${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
const users = { owner: `user_${suffix}own`, organizer: `user_${suffix}org`, member: `user_${suffix}mem`, stranger: `user_${suffix}str`, secondary: `user_${suffix}sec` };
const TRIP = `trip_${suffix}main`;
const OTHER_TRIP = `trip_${suffix}othr`;
const RETIRED_TRIP = `trip_${suffix}gone`;
const KEY_ENV = "KINERARY_TEST_PHOTO_TRIPSET_KEY";
process.env[KEY_ENV] = randomBytes(32).toString("base64");
const SEALING = credentialKeyFromSecret(process.env[KEY_ENV]!);
const CT_MARK = "ciphertext-must-not-appear";

let pool: pg.Pool;
const profile = validateArchitectureProfile({
  version: 1, environment: "test", public_api: { bind_host: "127.0.0.1", port: 4310 },
  worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: 4311 },
  database: { connection_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
  adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" },
  test_resources: { enabled: false },
});
const settings: PhotoLibrarySettings = { credentialKeySecretRef: `env://${KEY_ENV}`, allowedPrivateHosts: [] };
function portalDeps(photoLibrary: PhotoLibrarySettings | undefined): PortalDependencies {
  return {
    db: pool, runtimeAccounts: { participantExists: async () => true, provisionParticipant: async () => {} },
    publicOrigin: ORIGIN, runtimeOrigin: "http://runtime.example.test", runtimeExchangeKey: "exchange-key",
    runtimeUpstreamHostSuffixes: ["internal"], telegramBotUsername: "kinerary_bot", sessionTtlSeconds: 3600,
    enrollmentTtlSeconds: 3600, approvalTtlSeconds: 3600, emailAuthLog: () => {}, ...(photoLibrary ? { photoLibrary } : {}),
  };
}

const sessions: Record<string, { cookie: string; csrf: string }> = {};
async function session(userId: string, label: string) {
  const raw = `session-${label}-${suffix}`, csrf = `csrf-${label}-${suffix}`;
  await pool.query(
    "INSERT INTO control_plane.web_sessions(id, user_id, token_digest, csrf_digest, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 hour')",
    [`wsess_${suffix}${label}`, userId, sha256(raw), sha256(csrf)]);
  return { cookie: `kit_session=${raw}; kit_csrf=${csrf}`, csrf };
}
/** Every request and answer, for the credential scan and for the evidence the boundary review reads. */
const transcript: string[] = [];
type App = ReturnType<typeof buildApp>;
async function call(app: App, who: string | null, method: "GET" | "PUT", url: string, payload?: unknown, withCsrf = true) {
  const s = who ? sessions[who] : undefined;
  const headers: Record<string, string> = { origin: ORIGIN };
  if (s) { headers.cookie = s.cookie; if (withCsrf) headers["x-csrf-token"] = s.csrf; }
  const response = await app.inject({ method, url, headers, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
  transcript.push(`${method} ${url} as ${who ?? "nobody"} ${payload === undefined ? "" : JSON.stringify(payload)} -> ${response.statusCode} ${response.body}`);
  return response;
}
const path = (trip = TRIP) => `/v1/trips/${trip}/photo-library`;
const setting = async (trip = TRIP) => (await pool.query("SELECT * FROM control_plane.trip_photo_library WHERE trip_id = $1", [trip])).rows[0];

async function connection(userId: string, over: { status?: string; isDefault?: boolean; serverUrl?: string } = {}) {
  const id = `phc_${randomBytes(16).toString("hex")}`;
  const sealed = encryptCredential(SEALING, "never-shown", { connectionId: id, userId });
  await pool.query(
    `INSERT INTO control_plane.photo_connections(id, user_id, provider, server_url, public_url, credential_ct, credential_key_id, status, is_default)
     VALUES ($1, $2, 'immich', $3, 'https://photos.example.test', $4, $5, $6, $7)`,
    [id, userId, over.serverUrl ?? "http://immich.lan.test:2283/some/path", `${CT_MARK}-${sealed.ciphertext}`, sealed.keyId, over.status ?? "active", over.isDefault ?? true]);
  return id;
}
async function addMember(trip: string, userId: string, role: "owner" | "organizer" | "member", dashboardAccess = true) {
  await pool.query(
    "INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status, dashboard_access, runtime_access) VALUES ($1, $2, $3, $4, 'active', $5, true)",
    [`mem_${randomBytes(8).toString("hex")}`, trip, userId, role, dashboardAccess]);
}

before(async () => {
  if (skip) return;
  pool = testPool({ max: 4 });
  const client = await pool.connect();
  try { await applyMigrations(client, migrationsDir); } finally { client.release(); }
  await pool.query("INSERT INTO control_plane.users(id, status, display_name) SELECT u, 'active', u FROM unnest($1::text[]) AS u", [Object.values(users)]);
  for (const [label, userId] of Object.entries(users)) sessions[label] = await session(userId, label);
  await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state) VALUES ($1, $2, 'ready_private'), ($3, $4, 'ready_private'), ($5, $6, 'ready_private')",
    [TRIP, `settrip-${suffix}`, OTHER_TRIP, `setother-${suffix}`, RETIRED_TRIP, `retired-settrip-${suffix}`]);
  await addMember(TRIP, users.owner, "owner");
  await addMember(TRIP, users.organizer, "organizer");
  await addMember(TRIP, users.secondary, "organizer", false);
  await addMember(TRIP, users.member, "member");
  await addMember(OTHER_TRIP, users.stranger, "owner");
  await addMember(RETIRED_TRIP, users.owner, "owner");
});
beforeEach(async () => {
  if (skip) return;
  await pool.query("DELETE FROM control_plane.photo_connections WHERE user_id = ANY($1)", [Object.values(users)]);
  await pool.query("DELETE FROM control_plane.trip_photo_library");
  await pool.query("DELETE FROM control_plane.feature_switch_settings");
});
after(async () => {
  if (skip) return;
  await pool.query("DELETE FROM control_plane.photo_connections WHERE user_id = ANY($1)", [Object.values(users)]);
  await pool.query("DELETE FROM control_plane.trip_photo_library");
  await pool.query("DELETE FROM control_plane.feature_switch_settings");
  await pool.query("DELETE FROM control_plane.web_sessions WHERE user_id = ANY($1)", [Object.values(users)]);
  await pool.query("DELETE FROM control_plane.trip_memberships WHERE trip_id = ANY($1)", [[TRIP, OTHER_TRIP, RETIRED_TRIP]]);
  await pool.query("DELETE FROM control_plane.trips WHERE id = ANY($1)", [[TRIP, OTHER_TRIP, RETIRED_TRIP]]);
  await pool.query("DELETE FROM control_plane.users WHERE id = ANY($1)", [Object.values(users)]);
  await pool.end();
});

test("the owner reads the setting: on by default, and no library until the owner has an active default connection", { skip }, async () => {
  const app = buildApp(profile, { portal: portalDeps(settings) });
  try {
    const none = await call(app, "owner", "GET", path());
    assert.deepEqual([none.statusCode, none.json()], [200, { syncEnabled: true, switchEnabled: false, library: null }]);
    const id = await connection(users.owner);
    const shown = await call(app, "owner", "GET", path());
    assert.equal(shown.statusCode, 200);
    // The host only: no scheme, no path, no key, no stored address, no ciphertext.
    assert.deepEqual(shown.json(), { syncEnabled: true, switchEnabled: false, library: { id, service: "immich", serverHost: "immich.lan.test:2283", ownerName: users.owner } });
    assert.equal(shown.headers["cache-control"], "private, no-store");
    // A connection that needs reconnecting, or is not the default, is no library (AC-7).
    await pool.query("UPDATE control_plane.photo_connections SET status = 'needs_reconnect' WHERE id = $1", [id]);
    assert.equal((await call(app, "owner", "GET", path())).json().library, null);
    await pool.query("UPDATE control_plane.photo_connections SET status = 'active', is_default = false WHERE id = $1", [id]);
    assert.equal((await call(app, "owner", "GET", path())).json().library, null);
  } finally { await app.close(); }
});

const flip = async (trip: string, enabled: boolean) => assert.equal((await setFeatureSwitch(pool, { switch: "photo_library", enabled, scope: "trip", trip, live: true, by: "test" })).ok, true);

test("L4: GET and PUT answer switchEnabled: true only when the photo_library switch is on for THIS trip, and the other fields are unchanged", { skip }, async () => {
  const app = buildApp(profile, { portal: portalDeps(settings) });
  try {
    const id = await connection(users.owner);
    const library = { id, service: "immich", serverHost: "immich.lan.test:2283", ownerName: users.owner };
    assert.deepEqual((await call(app, "owner", "GET", path())).json(), { syncEnabled: true, switchEnabled: false, library }, "never set is off");
    await flip(OTHER_TRIP, true);
    assert.equal((await call(app, "owner", "GET", path())).json().switchEnabled, false, "another trip's switch is not this trip's");
    await flip(TRIP, true);
    assert.deepEqual((await call(app, "owner", "GET", path())).json(), { syncEnabled: true, switchEnabled: true, library });
    assert.deepEqual((await call(app, "organizer", "GET", path())).json().switchEnabled, true, "whoever asks");
    const put = await call(app, "organizer", "PUT", path(), { syncEnabled: false });
    assert.deepEqual(put.json(), { syncEnabled: false, switchEnabled: true, library }, "the PUT answer carries it too");
    await flip(TRIP, false);
    assert.deepEqual((await call(app, "owner", "PUT", path(), { syncEnabled: true })).json(), { syncEnabled: true, switchEnabled: false, library });
    // With every setting row gone the switch is off again.
    await pool.query("DELETE FROM control_plane.feature_switch_settings");
    assert.equal((await call(app, "owner", "GET", path())).json().switchEnabled, false);
  } finally { await app.close(); }
});

test("L4: a refusal carries no switchEnabled: a member's 403 and a stranger's 404 say nothing about the trip's switch", { skip }, async () => {
  const app = buildApp(profile, { portal: portalDeps(settings) });
  try {
    await flip(TRIP, true);
    const forbidden = await call(app, "member", "GET", path());
    const missing = await call(app, "stranger", "GET", path());
    assert.deepEqual([forbidden.statusCode, forbidden.json()], [403, { error: "NOT_ORGANIZER" }]);
    assert.deepEqual([missing.statusCode, Object.keys(missing.json())], [404, ["error"]]);
  } finally { await app.close(); }
});

test("AC-9: an organizer turns the trip's copying off and on; the answer shows the OWNER's library, never the organizer's own", { skip }, async () => {
  const app = buildApp(profile, { portal: portalDeps(settings) });
  try {
    const ownerLibrary = await connection(users.owner);
    await connection(users.organizer, { serverUrl: "http://organizers-own.example.test" });
    const off = await call(app, "organizer", "PUT", path(), { syncEnabled: false });
    assert.equal(off.statusCode, 200);
    assert.deepEqual(off.json(), { syncEnabled: false, switchEnabled: false, library: { id: ownerLibrary, service: "immich", serverHost: "immich.lan.test:2283", ownerName: users.owner } });
    const row = await setting();
    assert.deepEqual([row.sync_enabled, row.updated_by], [false, users.organizer]);
    assert.deepEqual((await call(app, "owner", "GET", path())).json().syncEnabled, false);
    const on = await call(app, "owner", "PUT", path(), { syncEnabled: true });
    assert.deepEqual([on.statusCode, on.json().syncEnabled], [200, true]);
    assert.deepEqual([(await setting()).sync_enabled, (await setting()).updated_by], [true, users.owner]);
  } finally { await app.close(); }
});

test("AC-9: the setting is dated when it last CHANGED: a first \"on\" and a repeated one move nothing, off and on again move it", { skip }, async () => {
  const app = buildApp(profile, { portal: portalDeps(settings) });
  try {
    const at = async () => new Date((await setting()).updated_at).getTime();
    await call(app, "owner", "PUT", path(), { syncEnabled: true });
    assert.equal(await at(), 0, "no row already meant on: photos saved before are still due");
    await call(app, "owner", "PUT", path(), { syncEnabled: false });
    const off = await at();
    assert.ok(off > Date.now() - 60_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await call(app, "owner", "PUT", path(), { syncEnabled: false });
    assert.equal(await at(), off, "off again changes nothing");
    await new Promise((resolve) => setTimeout(resolve, 20));
    await call(app, "organizer", "PUT", path(), { syncEnabled: true });
    assert.ok(await at() > off, "back on: only photos saved from now sync");
  } finally { await app.close(); }
});

test("PUT takes exactly { syncEnabled: boolean }: anything else is refused and changes nothing", { skip }, async () => {
  const app = buildApp(profile, { portal: portalDeps(settings) });
  try {
    for (const bad of [{}, { syncEnabled: "false" }, { syncEnabled: 0 }, { syncEnabled: true, libraryId: "phc_x" }, { syncEnabled: false, updatedBy: "x" }, [true], null]) {
      const response = await call(app, "owner", "PUT", path(), bad);
      assert.equal(response.statusCode, 400, JSON.stringify(bad));
    }
    assert.equal(await setting(), undefined);
  } finally { await app.close(); }
});

test("AC-10: a member is refused 403 (read and write) and changes nothing; an organizer without dashboard access is refused the same way", { skip }, async () => {
  const app = buildApp(profile, { portal: portalDeps(settings) });
  try {
    for (const who of ["member", "secondary"]) {
      const read = await call(app, who, "GET", path());
      assert.deepEqual([read.statusCode, read.json()], [403, { error: "NOT_ORGANIZER" }], who);
      const write = await call(app, who, "PUT", path(), { syncEnabled: false });
      assert.deepEqual([write.statusCode, write.json()], [403, { error: "NOT_ORGANIZER" }], who);
    }
    assert.equal(await setting(), undefined, "nothing was written");
  } finally { await app.close(); }
});

test("AC-10 / AC-19: another account's trip, an unknown trip, a retired trip and a malformed id are all the same 404, for read and write", { skip }, async () => {
  const app = buildApp(profile, { portal: portalDeps(settings) });
  try {
    const answers = new Set<string>();
    for (const [who, trip] of [["stranger", TRIP], ["owner", OTHER_TRIP], ["owner", `trip_${suffix}nope`], ["owner", RETIRED_TRIP], ["owner", "not-a-trip"]] as const) {
      const read = await call(app, who, "GET", path(trip));
      const write = await call(app, who, "PUT", path(trip), { syncEnabled: false });
      assert.deepEqual([read.statusCode, write.statusCode], [404, 404], `${who} ${trip}`);
      answers.add(read.body); answers.add(write.body);
    }
    assert.equal(answers.size, 1, "one body for every way of not being entitled: nothing says which trips exist");
    assert.equal(await setting(), undefined);
    assert.equal(await setting(OTHER_TRIP), undefined);
  } finally { await app.close(); }
});

test("no session is 401, a write without the CSRF token is refused, and without photo_library in the profile both answer 503", { skip }, async () => {
  const app = buildApp(profile, { portal: portalDeps(settings) });
  try {
    assert.equal((await call(app, null, "GET", path())).statusCode, 401);
    assert.equal((await call(app, null, "PUT", path(), { syncEnabled: false })).statusCode, 401);
    const noCsrf = await call(app, "owner", "PUT", path(), { syncEnabled: false }, false);
    assert.equal(noCsrf.statusCode, 403);
    assert.equal(noCsrf.json().error, "CSRF_INVALID");
    assert.equal(await setting(), undefined);
  } finally { await app.close(); }
  const bare = buildApp(profile, { portal: portalDeps(undefined) });
  try {
    for (const method of ["GET", "PUT"] as const) {
      const response = await call(bare, "owner", method, path(), method === "PUT" ? { syncEnabled: false } : undefined);
      assert.deepEqual([response.statusCode, response.json().error], [503, "photo_library_not_configured"]);
    }
  } finally { await bare.close(); }
});

test("no response or error carries the credential, the stored ciphertext or the server's full address", { skip }, async () => {
  const app = buildApp(profile, { portal: portalDeps(settings) });
  try {
    await connection(users.owner);
    for (const [who, method, body] of [["owner", "GET"], ["organizer", "PUT", { syncEnabled: false }], ["member", "GET"], ["stranger", "PUT", { syncEnabled: true }]] as const) {
      await call(app, who, method, path(), body);
    }
    const all = transcript.join("\n");
    assert.ok(all.length > 200);
    assert.ok(!all.includes(CT_MARK) && !all.includes("never-shown") && !all.includes("/some/path") && !all.includes("http://immich.lan.test"), "only a host is ever shown");
  } finally { await app.close(); }
});

// The evidence the boundary review reads: every request and its answer, printed when asked for.
after(() => { if (process.env.PHOTO_SETTING_TRANSCRIPT) process.stdout.write(`\n${transcript.join("\n")}\n`); });

test("L5 (dashboard notice): the library names its OWNER by its display name, whoever asks, and a refusal names nobody", { skip }, async () => {
  const app = buildApp(profile, { portal: portalDeps(settings) });
  try {
    await pool.query("UPDATE control_plane.users SET display_name = $2 WHERE id = $1", [users.owner, "Dana Owner"]);
    await pool.query("UPDATE control_plane.users SET display_name = $2 WHERE id = $1", [users.organizer, "Olive Organizer"]);
    await connection(users.organizer, { serverUrl: "http://organizers-own.example.test" });
    // No owner connection yet: no library, so no name either.
    assert.equal((await call(app, "organizer", "GET", path())).json().library, null);
    const id = await connection(users.owner);
    const asOrganizer = (await call(app, "organizer", "GET", path())).json();
    assert.deepEqual(asOrganizer.library, { id, service: "immich", serverHost: "immich.lan.test:2283", ownerName: "Dana Owner" }, "the owner's name, never the asker's");
    assert.deepEqual((await call(app, "owner", "GET", path())).json().library, asOrganizer.library);
    assert.deepEqual((await call(app, "organizer", "PUT", path(), { syncEnabled: false })).json().library, asOrganizer.library, "the PUT answer carries it too");
    // Nothing else about the owner: no id, no email, no other member's name.
    const body = JSON.stringify(asOrganizer);
    for (const secret of [users.owner, users.organizer, "Olive Organizer", "organizers-own", "never-shown", CT_MARK, "credential"]) assert.equal(body.includes(secret), false, `${secret} must not be in the answer`);
    // A member (403) and a stranger (404) learn nobody's name.
    for (const [who, status] of [["member", 403], ["stranger", 404], ["secondary", 403]] as const) {
      const refused = await call(app, who, "GET", path());
      assert.equal(refused.statusCode, status);
      assert.equal(refused.body.includes("Dana Owner"), false);
    }
    assert.equal((await call(app, null, "GET", path())).body.includes("Dana Owner"), false);
  } finally { await app.close(); }
});
