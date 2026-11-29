import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { validateArchitectureProfile } from "../src/config.js";
import { applyMigrations } from "../src/migrations.js";
import { HttpRuntimeAccountAdapter, RuntimeIdentityConflictError, sha256, type PortalDependencies } from "../src/portal.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

// Invitation links, both ends: what the organizer is told when a link cannot be made, and what a
// person is told when a link cannot be opened. Every status code here is the request/response
// evidence for the fix/invite-links PR.
const databaseUrl = testDatabaseUrl();
const skip = !databaseUrl;
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 9)}`;
const ids = { owner: `user_${suffix}a`, outsider: `user_${suffix}c`, trip: `trip_${suffix}a` };
let pool: pg.Pool;
let ownerSession: { cookie: string; csrf: string };
let outsiderSession: { cookie: string; csrf: string };
let runtimeMode: "ok" | "conflict" | "down" = "ok";

const profile = validateArchitectureProfile({
  version: 1, environment: "test", public_api: { bind_host: "127.0.0.1", port: 4310 },
  worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: 4311 },
  database: { connection_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
  adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" },
  test_resources: { enabled: false },
});

function deps(db: pg.Pool): PortalDependencies {
  return {
    db,
    google: { clientId: "test-client.apps.googleusercontent.com", verify: async () => ({ subject: "unused", displayName: "Unused", emailVerified: false }) },
    runtimeAccounts: {
      participantExists: async ({ runtimeUsername }) => {
        if (runtimeMode === "down") throw new Error("RUNTIME_PARTICIPANT_LOOKUP_FAILED");
        return runtimeUsername !== "missing-user";
      },
      provisionParticipant: async () => { if (runtimeMode === "conflict") throw new RuntimeIdentityConflictError(); },
    },
    publicOrigin: "http://portal.example.test", runtimeOrigin: "http://runtime.example.test", runtimeExchangeKey: "exchange-key",
    runtimeUpstreamHostSuffixes: ["internal"], telegramBotUsername: "kinerary_bot", sessionTtlSeconds: 3600,
    enrollmentTtlSeconds: 3600, approvalTtlSeconds: 3600, operatorChatId: "operator-chat-1",
  };
}

async function session(userId: string, label: string) {
  const raw = `session-${label}-${suffix}`, csrf = `csrf-${label}-${suffix}`;
  await pool.query(
    `INSERT INTO control_plane.web_sessions(id, user_id, token_digest, csrf_digest, expires_at)
     VALUES ($1, $2, $3, $4, now() + interval '1 hour')`,
    [`wsess_${suffix}${label}`, userId, sha256(raw), sha256(csrf)]);
  return { cookie: `kit_session=${raw}; kit_csrf=${csrf}`, csrf };
}

before(async () => {
  if (skip) return;
  pool = testPool({ max: 3 });
  const client = await pool.connect();
  try { await applyMigrations(client, migrationsDir); } finally { client.release(); }
  await pool.query(`INSERT INTO control_plane.users(id,status,display_name) VALUES ($1,'active','Owner'),($2,'active','Outsider')`, [ids.owner, ids.outsider]);
  for (const [index, id] of [ids.owner, ids.outsider].entries()) {
    await pool.query(`INSERT INTO control_plane.user_identities(id,user_id,provider,provider_subject_digest,verified_at) VALUES ($1,$2,'google',$3,now())`, [`idnt_${suffix}${index}`, id, sha256(`google:${id}`)]);
  }
  await pool.query(`INSERT INTO control_plane.trips(id,slug,lifecycle_state,title,destination_label) VALUES ($1,$2,'draft','Owned','Rome')`, [ids.trip, `invite-links-${suffix}`]);
  await pool.query(`INSERT INTO control_plane.trip_memberships(id,trip_id,user_id,role,status,dashboard_access,runtime_access) VALUES ($1,$2,$3,'owner','active',true,true)`, [`memb_${suffix}a`, ids.trip, ids.owner]);
  ownerSession = await session(ids.owner, "owner");
  outsiderSession = await session(ids.outsider, "outsider");
});

after(async () => {
  if (skip) return;
  await pool.query("DELETE FROM control_plane.site_invites WHERE trip_id = $1", [ids.trip]);
  await pool.query("DELETE FROM control_plane.web_sessions WHERE user_id = ANY($1)", [[ids.owner, ids.outsider]]);
  await pool.query("DELETE FROM control_plane.trip_memberships WHERE trip_id = $1", [ids.trip]);
  await pool.query("DELETE FROM control_plane.trips WHERE id = $1", [ids.trip]);
  await pool.query("DELETE FROM control_plane.user_identities WHERE user_id = ANY($1)", [[ids.owner, ids.outsider]]);
  await pool.query("DELETE FROM control_plane.users WHERE id = ANY($1)", [[ids.owner, ids.outsider]]);
  await pool.end();
});

test("creating a link: every refusal has its own stable code", { skip }, async () => {
  const app = buildApp(profile, { portal: deps(pool) });
  const owner = ownerSession;
  const create = (payload: unknown) => app.inject({ method: "POST", url: `/v1/trips/${ids.trip}/site-invites`, headers: { cookie: owner.cookie, "x-csrf-token": owner.csrf }, payload: payload as object });
  try {
    runtimeMode = "ok";
    const notOnSite = await create({ displayName: "Nobody", runtimeUsername: "missing-user" });
    assert.equal(notOnSite.statusCode, 409);
    assert.deepEqual(notOnSite.json(), { error: "RUNTIME_PARTICIPANT_NOT_FOUND" });
    const badName = await create({ displayName: "Bad", runtimeUsername: "Not A Name!" });
    assert.equal(badName.statusCode, 400);
    assert.deepEqual(badName.json(), { error: "INVALID_REQUEST" });
    runtimeMode = "down";
    const siteDown = await create({ displayName: "Down", runtimeUsername: "someone" });
    assert.equal(siteDown.statusCode, 409);
    assert.deepEqual(siteDown.json(), { error: "RUNTIME_NOT_READY" });
    runtimeMode = "ok";
    const first = await create({ displayName: "Dana", runtimeUsername: "dana" });
    assert.equal(first.statusCode, 201);
    const again = await create({ displayName: "Dana", runtimeUsername: "dana" });
    assert.equal(again.statusCode, 409);
    assert.deepEqual(again.json(), { error: "INVITE_ALREADY_EXISTS" });
  } finally { await app.close(); }
});

test("opening a link: not signed in, the answer is one the page can act on; already on the trip is its own 409", { skip }, async () => {
  const app = buildApp(profile, { portal: deps(pool) });
  const owner = ownerSession;
  const outsider = outsiderSession;
  try {
    runtimeMode = "ok";
    const made = await app.inject({ method: "POST", url: `/v1/trips/${ids.trip}/site-invites`, headers: { cookie: owner.cookie, "x-csrf-token": owner.csrf }, payload: { displayName: "Eli", runtimeUsername: "eli" } });
    assert.equal(made.statusCode, 201);
    const token = new URL(made.json().joinUrl).hash.slice("#token=".length);
    const inviteId = made.json().id;
    const state = async () => (await pool.query<{ state: string }>("SELECT state FROM control_plane.site_invites WHERE id = $1", [inviteId])).rows[0]?.state;

    // Nobody signed in: Google needs a session first.
    const anonymous = await app.inject({ method: "POST", url: "/v1/site-invites/redeem", payload: { token, method: "google" } });
    assert.equal(anonymous.statusCode, 401);
    assert.deepEqual(anonymous.json(), { error: "AUTHENTICATION_REQUIRED" });

    // Already on the trip (the organizer testing their own link): its own 409, and the link is NOT spent.
    runtimeMode = "conflict";
    const own = await app.inject({ method: "POST", url: "/v1/site-invites/redeem", headers: { cookie: owner.cookie, "x-csrf-token": owner.csrf }, payload: { token, method: "google" } });
    assert.equal(own.statusCode, 409);
    assert.deepEqual(own.json(), { error: "ALREADY_ON_TRIP", tripId: ids.trip });
    assert.equal(await state(), "unused");

    // A signed-in account NOT on the trip, whose traveller is bound elsewhere: a different 409, no trip id.
    const elsewhere = await app.inject({ method: "POST", url: "/v1/site-invites/redeem", headers: { cookie: outsider.cookie, "x-csrf-token": outsider.csrf }, payload: { token, method: "google" } });
    assert.equal(elsewhere.statusCode, 409);
    assert.deepEqual(elsewhere.json(), { error: "IDENTITY_CONFLICT" });
    assert.equal(await state(), "unused");
    const noMembership = await pool.query("SELECT 1 FROM control_plane.trip_memberships WHERE trip_id = $1 AND user_id = $2", [ids.trip, ids.outsider]);
    assert.equal(noMembership.rowCount, 0, "a refused redemption leaves no membership behind");

    // A password redemption by a stranger that hits the conflict leaves no half-made account.
    const before = (await pool.query("SELECT count(*)::int AS n FROM control_plane.users")).rows[0].n;
    const stranger = await app.inject({ method: "POST", url: "/v1/site-invites/redeem", payload: { token, method: "password", password: "stranger-secret" } });
    assert.equal(stranger.statusCode, 409);
    assert.deepEqual(stranger.json(), { error: "IDENTITY_CONFLICT" });
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.users")).rows[0].n, before);
    assert.equal(await state(), "unused");

    // CSRF and Telegram-scope protections are unchanged (see portal-scope-db.test.ts for the scoped session).
    runtimeMode = "ok";
    const noCsrf = await app.inject({ method: "POST", url: "/v1/site-invites/redeem", headers: { cookie: owner.cookie }, payload: { token, method: "google" } });
    assert.equal(noCsrf.statusCode, 403);
    assert.deepEqual(noCsrf.json(), { error: "CSRF_INVALID" });
  } finally { runtimeMode = "ok"; await app.close(); }
});

test("the HTTP adapter turns the trip site's 409 into the typed conflict, and nothing else", async () => {
  let status = 409;
  const server = createServer((_req, res) => { res.statusCode = status; res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ error: "IDENTITY_CONFLICT" })); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const adapter = new HttpRuntimeAccountAdapter(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, "key");
    const input = { tripId: "trip_x", inviteId: "invite_abcdefgh", userId: "user_x", runtimeUsername: "eli", displayName: "Eli" };
    await assert.rejects(adapter.provisionParticipant(input), RuntimeIdentityConflictError);
    status = 500;
    await assert.rejects(adapter.provisionParticipant(input), (error: Error) => !(error instanceof RuntimeIdentityConflictError) && error.message === "RUNTIME_PARTICIPANT_PROVISION_FAILED");
  } finally { server.close(); }
});
