/**
 * The Google sign-in captures an organizer's address too (organizer-addresses.ts), and only an organizer's: a Google account that organizes
 * nothing is stored for nobody. DB-backed and offline: Google tokens are signed here with a local RSA key (the fixture of
 * account-given-name-db.test.ts).
 */
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { OAuth2Client } from "google-auth-library";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { validateArchitectureProfile } from "../src/config.js";
import { applyMigrations } from "../src/migrations.js";
import { createOrganizerAddressStore } from "../src/organizer-addresses.js";
import { resolveOrCreateEmailAccount } from "../src/password-identity.js";
import { credentialKeyFromSecret } from "../src/photo-credentials.js";
import { GoogleIdTokenClient, type PortalDependencies } from "../src/portal.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const skip = !testDatabaseUrl();
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const ORIGIN = "http://portal.example.test";
const CLIENT_ID = "123456789012-address.apps.googleusercontent.com";
const KEY = credentialKeyFromSecret(Buffer.alloc(32, 5).toString("base64"));
const suffix = `${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
const KID = "address-key";
const signingKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
function idToken(claims: Record<string, unknown>): string {
  const now = Math.floor(Date.now() / 1000);
  const payload = { iss: "https://accounts.google.com", aud: CLIENT_ID, azp: CLIENT_ID, email_verified: true, iat: now - 5, exp: now + 3600, ...claims };
  const signed = `${b64({ alg: "RS256", kid: KID, typ: "JWT" })}.${b64(payload)}`;
  return `${signed}.${createSign("RSA-SHA256").update(signed).sign(signingKey.privateKey).toString("base64url")}`;
}
function stubbedOAuthClient(): OAuth2Client {
  const client = new OAuth2Client(CLIENT_ID);
  (client as unknown as { getFederatedSignonCertsAsync: () => Promise<unknown> }).getFederatedSignonCertsAsync =
    async () => ({ certs: { [KID]: signingKey.publicKey.export({ type: "spki", format: "pem" }).toString() }, res: undefined });
  return client;
}

let pool: pg.Pool;
const profile = validateArchitectureProfile({
  version: 1, environment: "test", public_api: { bind_host: "127.0.0.1", port: 4310 },
  worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: 4311 }, database: { connection_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
  adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" }, test_resources: { enabled: false },
});

before(async () => {
  if (skip) return;
  pool = testPool({ max: 6 });
  const client = await pool.connect();
  try {
    await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
    await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
    await applyMigrations(client, migrationsDir);
  } finally { client.release(); }
});
after(async () => { if (!skip) await pool.end(); });

async function googleSignIn(app: ReturnType<typeof buildApp>, email: string) {
  const nonce = await app.inject({ method: "GET", url: "/v1/auth/google/nonce" });
  const cookie = ([] as string[]).concat(nonce.headers["set-cookie"] as string[]).find((l) => l.startsWith("kit_gnonce="))!.split(";")[0]!;
  return app.inject({
    method: "POST", url: "/v1/auth/google", payload: JSON.stringify({ credential: idToken({ nonce: nonce.json().nonce, email, sub: `sub-${email}` }) }),
    headers: { "content-type": "application/json", origin: ORIGIN, cookie },
  });
}
const stored = async (userId: string) => (await pool.query("SELECT 1 FROM control_plane.organizer_addresses WHERE user_id = $1", [userId])).rowCount === 1;

test("a Google sign-in stores the address of an account that organizes a trip, and of nobody else", { skip }, async () => {
  const store = createOrganizerAddressStore(pool, async () => KEY, () => {});
  const portal: PortalDependencies = {
    db: pool, google: new GoogleIdTokenClient(CLIENT_ID, stubbedOAuthClient()), captureOrganizerAddress: (u, e) => store.capture(u, e),
    runtimeAccounts: { participantExists: async () => true, provisionParticipant: async () => {} },
    publicOrigin: ORIGIN, runtimeOrigin: "http://runtime.example.test", runtimeExchangeKey: "exchange-key", runtimeUpstreamHostSuffixes: ["internal"],
    telegramBotUsername: "kinerary_bot", sessionTtlSeconds: 3600, enrollmentTtlSeconds: 3600, approvalTtlSeconds: 3600, emailAuthLog: () => {},
  };
  const app = buildApp(profile, { portal });
  try {
    // An organizer who arrives by Google: the account exists (made another way) and runs a trip.
    const organizerEmail = `organizer-${suffix}@gmail.com`;
    const client = await pool.connect();
    let organizerId: string;
    try { await client.query("BEGIN"); organizerId = await resolveOrCreateEmailAccount(client, organizerEmail); await client.query("COMMIT"); } finally { client.release(); }
    const tripId = `trip_${suffix}org`;
    await pool.query("INSERT INTO control_plane.trips(id,slug,lifecycle_state) VALUES ($1,$2,'active')", [tripId, `g-${suffix}`]);
    await pool.query("INSERT INTO control_plane.trip_memberships(id,trip_id,user_id,role,status,dashboard_access,runtime_access) VALUES ($1,$2,$3,'owner','active',true,true)", [`mbr_${randomBytes(8).toString("hex")}`, tripId, organizerId]);
    const newcomerEmail = `newcomer-${suffix}@gmail.com`;

    assert.equal((await googleSignIn(app, organizerEmail)).statusCode, 200);
    assert.equal((await googleSignIn(app, newcomerEmail)).statusCode, 200, "a brand-new Google account signs in, and is an organizer of nothing yet");
    let ok = false;
    for (let i = 0; i < 60 && !ok; i++) { ok = await stored(organizerId); if (!ok) await new Promise((r) => setTimeout(r, 25)); }
    assert.ok(ok, "the organizer's address was stored");
    assert.equal(await store.addressFor(organizerId), organizerEmail);
    const newcomer = (await pool.query("SELECT u.id FROM control_plane.users u JOIN control_plane.user_identities i ON i.user_id = u.id WHERE i.provider = 'password' AND i.provider_subject_digest = $1", [(await import("../src/password-identity.js")).digestEmail(newcomerEmail)])).rows[0]!.id as string;
    assert.equal(await stored(newcomer), false, "an account that organizes nothing is stored for nobody");
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.organizer_addresses")).rows[0].n, 1);
  } finally { await app.close(); }
});
