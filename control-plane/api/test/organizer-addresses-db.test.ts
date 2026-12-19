/**
 * Organizers' email addresses, encrypted (owner decision 2026-12-05; S6 decision 5). The rules under test:
 *   - only an account that organizes a trip is stored, and read back only while it still does; a member's address is never stored;
 *   - the address exists only as ciphertext in the database (a planted marker address is dumped out of EVERY table and is not there),
 *     and never in a log line, an audit row, a delivery row or an owner-API response;
 *   - no key configured: nothing is stored; capture never fails or delays a sign-in; the account's deletion removes the address.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { validateArchitectureProfile } from "../src/config.js";
import { applyMigrations } from "../src/migrations.js";
import { createOwnerAccount, createOwnerKey } from "../src/owner-auth.js";
import { digestEmail, hashPassword, resolveOrCreateEmailAccount } from "../src/password-identity.js";
import { cleanAddress, createOrganizerAddressStore, openAddress, organizerAddressStoreFromRef, sealAddress } from "../src/organizer-addresses.js";
import { credentialKeyFromSecret } from "../src/photo-credentials.js";
import type { PortalDependencies } from "../src/portal.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const skip = !testDatabaseUrl();
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const KEY_A = credentialKeyFromSecret(Buffer.alloc(32, 7).toString("base64"));
const KEY_B = credentialKeyFromSecret(Buffer.alloc(32, 9).toString("base64"));
const MARKER = "marker.q7731zx@example.test";
const suffix = randomBytes(4).toString("hex");
const hex = (n: number) => randomBytes(n).toString("hex");
const PASSWORD = "correct horse battery staple";

let pool: pg.Pool;
const lines: string[] = [];
const made: string[] = [];
async function cleanup(): Promise<void> {
  const ids = made.splice(0);
  if (ids.length === 0) return;
  await pool.query("DELETE FROM control_plane.announcement_deliveries WHERE user_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM control_plane.organizer_addresses WHERE user_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM control_plane.trip_memberships WHERE user_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM control_plane.web_sessions WHERE user_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM control_plane.password_credentials WHERE user_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM control_plane.user_identities WHERE user_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM control_plane.users WHERE id = ANY($1)", [ids]);
}
const store = (key = KEY_A) => createOrganizerAddressStore(pool, async () => key, (l) => lines.push(l));

async function account(email: string, role: "owner" | "organizer" | "member" | "none", opts: { trip?: string; dashboard?: boolean } = {}): Promise<{ userId: string; tripId: string | null }> {
  const client = await pool.connect();
  let userId: string;
  try {
    await client.query("BEGIN");
    userId = await resolveOrCreateEmailAccount(client, email);
    // Every email account holds a credential from birth (an unknown one); give this one a password the test knows.
    await client.query(
      `INSERT INTO control_plane.password_credentials(user_id,email_digest,password_hash) VALUES ($1,$2,$3)
       ON CONFLICT (user_id) DO UPDATE SET password_hash = EXCLUDED.password_hash`, [userId, digestEmail(email), await hashPassword(PASSWORD)]);
    await client.query("COMMIT");
  } finally { client.release(); }
  made.push(userId);
  // The account's display name defaults to the address's local part (password-identity.ts nameFromEmail); a person chooses a real name at
  // sign-up, so the fixture does too, and the marker check below tests the ADDRESS store, not that default.
  await pool.query("UPDATE control_plane.users SET display_name = 'Org' WHERE id = $1", [userId]);
  if (role === "none") return { userId, tripId: null };
  const tripId = `trip_${suffix}${hex(5)}`;
  await pool.query("INSERT INTO control_plane.trips(id,slug,lifecycle_state) VALUES ($1,$2,$3)", [tripId, `addr-${suffix}${hex(3)}`, opts.trip ?? "active"]);
  await pool.query("INSERT INTO control_plane.trip_memberships(id,trip_id,user_id,role,status,dashboard_access,runtime_access) VALUES ($1,$2,$3,$4,'active',$5,true)",
    [`mbr_${hex(10)}`, tripId, userId, role, opts.dashboard ?? role !== "member"]);
  return { userId, tripId };
}
const rowOf = async (userId: string) => (await pool.query("SELECT * FROM control_plane.organizer_addresses WHERE user_id = $1", [userId])).rows[0] as Record<string, string> | undefined;

/** Every row of every table in the schema, as text: what a database dump would hold. */
async function dump(): Promise<string> {
  const tables = (await pool.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = 'control_plane' AND table_type = 'BASE TABLE'")).rows;
  const parts: string[] = [];
  for (const t of tables) parts.push((await pool.query<{ r: string }>(`SELECT row_to_json(x)::text AS r FROM control_plane."${t.table_name}" x`)).rows.map((r) => r.r).join("\n"));
  return parts.join("\n");
}

describe("organizer addresses: the cipher", () => {
  test("seals and opens; binds to the user and the key; two seals of one address differ; it is not the plaintext in any common encoding", () => {
    const a = sealAddress(KEY_A, MARKER, "user_aaaaaaaa11");
    assert.equal(openAddress(KEY_A, { ciphertext: a, keyId: KEY_A.id }, "user_aaaaaaaa11"), MARKER);
    assert.notEqual(sealAddress(KEY_A, MARKER, "user_aaaaaaaa11"), a, "a fresh nonce each time");
    assert.equal(openAddress(KEY_A, { ciphertext: a, keyId: KEY_A.id }, "user_bbbbbbbb22"), null, "copied onto another user it does not open");
    assert.equal(openAddress(KEY_B, { ciphertext: a, keyId: KEY_A.id }, "user_aaaaaaaa11"), null, "the wrong key");
    assert.equal(openAddress(KEY_B, { ciphertext: a, keyId: KEY_B.id }, "user_aaaaaaaa11"), null, "a key id that does not match what sealed it");
    const flipped = a.slice(0, -2) + (a.endsWith("AA") ? "BB" : "AA");
    assert.equal(openAddress(KEY_A, { ciphertext: flipped, keyId: KEY_A.id }, "user_aaaaaaaa11"), null, "a tampered ciphertext");
    for (const form of [MARKER, Buffer.from(MARKER).toString("base64"), Buffer.from(MARKER).toString("base64url"), Buffer.from(MARKER).toString("hex")]) assert.ok(!a.includes(form));
  });
  test("an address is cleaned to one spelling, and anything that is not a single plain address is refused", () => {
    assert.equal(cleanAddress("  Me@Example.TEST "), "me@example.test");
    for (const bad of ["a@b", "a b@c.d", "a@b.c, d@e.f", "<a@b.c>", "", 5, null, `${"x".repeat(250)}@b.cd`]) assert.equal(cleanAddress(bad), null, JSON.stringify(bad));
  });
  test("no key reference: no store and one boot line that says why; an unreadable key is the same, with a code", async () => {
    const out: string[] = [];
    assert.equal(await organizerAddressStoreFromRef({} as pg.Pool, undefined, (l) => out.push(l)), null);
    assert.equal(out.length, 1);
    assert.match(out[0]!, /organizer_address\.off/);
    assert.match(out[0]!, /address_key_secret_ref is not set/);
    const bad = await organizerAddressStoreFromRef({} as pg.Pool, "env://KINERARY_TEST_NO_SUCH_KEY_VARIABLE", (l) => out.push(l));
    assert.equal(bad, null);
    assert.equal(out.length, 2);
    assert.ok(!out.join("").includes("KINERARY_TEST_NO_SUCH"), "the reference's value is not echoed");
  });
});

describe("organizer addresses: storage and use", { skip: skip ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  before(async () => {
    pool = testPool();
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
      await applyMigrations(client, migrationsDir);
    } finally { client.release(); }
  });
  after(async () => { await pool.end(); });
  beforeEach(async () => {
    await cleanup();
    await pool.query("DELETE FROM control_plane.organizer_addresses");
    lines.length = 0;
  });

  test("an organizer's address is stored as ciphertext and read back; a member's, or an account that organizes nothing, is never stored", async () => {
    const organizer = await account(MARKER, "owner");
    const secondary = await account(`second.${MARKER}`, "organizer");
    const member = await account(`member.${MARKER}`, "member");
    const nobody = await account(`nobody.${MARKER}`, "none");
    const noDashboard = await account(`runtime.${MARKER}`, "organizer", { dashboard: false });
    const s = store();
    for (const [who, email] of [[organizer, MARKER], [secondary, `second.${MARKER}`], [member, `member.${MARKER}`], [nobody, `nobody.${MARKER}`], [noDashboard, `runtime.${MARKER}`]] as const) await s.capture(who.userId, email);
    assert.deepEqual((await pool.query("SELECT user_id FROM control_plane.organizer_addresses ORDER BY user_id")).rows.map((r) => r.user_id).sort(), [organizer.userId, secondary.userId].sort());
    const row = (await rowOf(organizer.userId))!;
    assert.equal(row.email_digest, digestEmail(MARKER));
    assert.equal(row.key_id, KEY_A.id);
    assert.ok(!JSON.stringify(row).includes(MARKER), "the row holds no plaintext");
    assert.equal(await s.addressFor(organizer.userId), MARKER);
    assert.equal(await s.addressFor(member.userId), null);
    assert.equal(await s.addressFor(nobody.userId), null);
  });

  test("every sign-up owns a draft trip, and a draft does not make an account an organizer: nothing is stored for it, and a stored address stops being readable", async () => {
    const draftOnly = await account(`draft.${MARKER}`, "owner", { trip: "draft" });
    const s = store();
    await s.capture(draftOnly.userId, `draft.${MARKER}`);
    assert.equal(await rowOf(draftOnly.userId), undefined);
    const real = await account(MARKER, "owner");
    await s.capture(real.userId, MARKER);
    assert.equal(await s.addressFor(real.userId), MARKER);
    await pool.query("UPDATE control_plane.trips SET lifecycle_state = 'draft' WHERE id = $1", [real.tripId]);
    assert.equal(await s.addressFor(real.userId), null, "its only trip went back to being a draft");
  });

  test("an address that is not the account's own (by its identity digest) is not stored, however the call was made", async () => {
    const organizer = await account(MARKER, "owner");
    await store().capture(organizer.userId, `someone.else.${MARKER}`);
    assert.equal(await rowOf(organizer.userId), undefined);
    await store().capture("not a user id", MARKER);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.organizer_addresses")).rows[0].n, 0);
  });

  test("an unchanged address under the same key is not rewritten; a changed key replaces it; a rotated key reads as no address until the next sign-in", async () => {
    const organizer = await account(MARKER, "owner");
    await store().capture(organizer.userId, MARKER);
    const first = (await rowOf(organizer.userId))!;
    await store().capture(organizer.userId, MARKER);
    assert.equal((await rowOf(organizer.userId))!.ciphertext, first.ciphertext, "same address, same key: no write");
    assert.equal(await store(KEY_B).addressFor(organizer.userId), null, "sealed under a key that is no longer configured");
    await store(KEY_B).capture(organizer.userId, MARKER);
    assert.equal((await rowOf(organizer.userId))!.key_id, KEY_B.id);
    assert.equal(await store(KEY_B).addressFor(organizer.userId), MARKER);
  });

  test("an organizer who stops organizing is no longer readable, and an account marked deleted loses its address on the spot; a hard delete cascades", async () => {
    const organizer = await account(MARKER, "owner");
    const s = store();
    await s.capture(organizer.userId, MARKER);
    await pool.query("UPDATE control_plane.trip_memberships SET role = 'member', dashboard_access = false WHERE user_id = $1", [organizer.userId]);
    assert.equal(await s.addressFor(organizer.userId), null, "now only a member: not read, though the row is still there until the next purge");
    await pool.query("UPDATE control_plane.trip_memberships SET role = 'owner', dashboard_access = true WHERE user_id = $1", [organizer.userId]);
    assert.equal(await s.addressFor(organizer.userId), MARKER);
    await pool.query("UPDATE control_plane.users SET status = 'deleted' WHERE id = $1", [organizer.userId]);
    assert.equal(await rowOf(organizer.userId), undefined, "marking the account deleted removes the address");
    const gone = await account(`gone.${MARKER}`, "owner");
    await store().capture(gone.userId, `gone.${MARKER}`);
    assert.ok(await rowOf(gone.userId));
    await pool.query("DELETE FROM control_plane.trip_memberships WHERE user_id = $1", [gone.userId]);
    await pool.query("DELETE FROM control_plane.password_credentials WHERE user_id = $1", [gone.userId]);
    await pool.query("DELETE FROM control_plane.user_identities WHERE user_id = $1", [gone.userId]);
    await pool.query("DELETE FROM control_plane.users WHERE id = $1", [gone.userId]);
    assert.equal(await rowOf(gone.userId), undefined, "a hard delete cascades");
  });

  test("capture never throws and says only a code: a database that fails is one warning line without the address", async () => {
    const organizer = await account(MARKER, "owner");
    const broken = createOrganizerAddressStore({ query: async () => { throw new Error(`boom ${MARKER}`); } } as unknown as pg.Pool, async () => KEY_A, (l) => lines.push(l));
    await broken.capture(organizer.userId, MARKER);
    assert.equal(await broken.addressFor(organizer.userId), null);
    assert.equal(lines.length, 2);
    assert.ok(lines.every((l) => /organizer_address\.(capture|read)_failed/.test(l) && !l.includes(MARKER) && !l.includes("boom")));
  });

  describe("sign-in captures it", () => {
    const profile = validateArchitectureProfile({
      version: 1, environment: "test", public_api: { bind_host: "127.0.0.1", port: 4310 },
      worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: 4311 }, database: { connection_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
      adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" }, test_resources: { enabled: false },
    });
    const portal = (capture?: PortalDependencies["captureOrganizerAddress"]): PortalDependencies => ({
      db: pool, runtimeAccounts: { participantExists: async () => true, provisionParticipant: async () => {} },
      publicOrigin: "https://organizer.example.test", runtimeOrigin: "http://runtime.example.test", runtimeExchangeKey: "exchange-key",
      runtimeUpstreamHostSuffixes: ["internal"], telegramBotUsername: "kinerary_bot", sessionTtlSeconds: 3600, enrollmentTtlSeconds: 3600, approvalTtlSeconds: 3600,
      ...(capture ? { captureOrganizerAddress: capture } : {}),
    } as PortalDependencies);
    const login = (app: ReturnType<typeof buildApp>, email: string, password = PASSWORD) =>
      app.inject({ method: "POST", url: "/v1/auth/email-password", headers: { "content-type": "application/json", host: "organizer.example.test" }, payload: { email, password } });
    const eventually = async (check: () => Promise<boolean>) => { for (let i = 0; i < 60; i++) { if (await check()) return true; await new Promise((r) => setTimeout(r, 25)); } return false; };

    test("a successful email sign-in stores the address of an organizer; a wrong password, and a member's sign-in, store nothing", async () => {
      const organizer = await account(MARKER, "owner");
      const member = await account(`member.${MARKER}`, "member");
      const app = buildApp(profile, { portal: portal(store().capture) });
      try {
        assert.equal((await login(app, MARKER, "wrong password here")).statusCode, 401);
        assert.equal((await login(app, `member.${MARKER}`)).statusCode, 200);
        await new Promise((r) => setTimeout(r, 200));
        assert.equal(await rowOf(organizer.userId), undefined);
        assert.equal(await rowOf(member.userId), undefined, "a member's address is never stored");
        const ok = await login(app, `  ${MARKER.toUpperCase()} `);
        assert.equal(ok.statusCode, 200, ok.body);
        assert.ok(await eventually(async () => (await rowOf(organizer.userId)) !== undefined), "stored after the sign-in");
        assert.equal(await store().addressFor(organizer.userId), MARKER, "in its one lower-cased spelling");
        assert.ok(!ok.body.includes(MARKER) && !JSON.stringify(ok.headers).includes(MARKER), "and not in the response");
      } finally { await app.close(); }
    });

    test("a capture that fails, hangs or throws does not fail or delay the sign-in", async () => {
      await account(MARKER, "owner");
      for (const capture of [async () => { throw new Error("boom"); }, () => { throw new Error("sync boom"); }, () => new Promise<void>(() => {})]) {
        const app = buildApp(profile, { portal: portal(capture as PortalDependencies["captureOrganizerAddress"]) });
        try {
          const started = Date.now();
          const r = await login(app, MARKER);
          assert.equal(r.statusCode, 200);
          assert.ok(Date.now() - started < 3000);
          assert.ok(String(r.headers["set-cookie"]).includes("="), "the session was issued");
        } finally { await app.close(); }
      }
    });

    test("with no capture configured (no key) a sign-in stores nothing", async () => {
      const organizer = await account(MARKER, "owner");
      const app = buildApp(profile, { portal: portal() });
      try {
        assert.equal((await login(app, MARKER)).statusCode, 200);
        await new Promise((r) => setTimeout(r, 150));
        assert.equal(await rowOf(organizer.userId), undefined);
      } finally { await app.close(); }
    });
  });

  describe("the marker address is nowhere but in ciphertext, and in no response, log or row", () => {
    test("send an announcement by email to a stored organizer: the mail goes to the address; the dump of every table, every owner response and every log line hold no trace of it", async () => {
      const { createOwnerSession } = await import("../src/owner-auth.js");
      const { runAnnouncementTick } = await import("../src/announcement-worker.js");
      const organizer = await account(MARKER, "owner");
      const s = store();
      await s.capture(organizer.userId, MARKER);
      assert.equal(await s.addressFor(organizer.userId), MARKER);

      const profile = validateArchitectureProfile({
        version: 1, environment: "test", public_api: { bind_host: "127.0.0.1", port: 4310 },
        worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: 4311 }, database: { connection_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
        adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" }, test_resources: { enabled: false },
      });
      const mailed: Array<{ to: string; text: string }> = [];
      const mailer = { send: async (m: { to: string; text: string }) => { mailed.push(m); } };
      const unsubscribe = { secret: "unsub-key", origin: "https://organizer.example.test" };
      const app = buildApp(profile, { owner: {
        db: pool, origin: "https://owner.example.test", host: "owner.example.test", secureCookies: true, sessionTtlSeconds: 3600, log: (l) => lines.push(l),
        announcements: { mailer, unsubscribe, addressFor: (id) => s.addressFor(id), zoneFor: async () => "UTC", testDestination: { email: "owner@example.test" } },
      } });
      try {
        const owner = (await createOwnerAccount(pool, `addr${suffix}`, PASSWORD)) as { ownerId: string };
        const act = await createOwnerKey(pool, owner.ownerId, "act", "act");
        const read = await createOwnerKey(pool, owner.ownerId, "read", "read");
        await createOwnerSession(pool, owner.ownerId, 3600);
        const h = (k: string) => ({ host: "owner.example.test", "x-kinerary-owner-vhost": "1", authorization: `Bearer ${k.startsWith("kok_") ? k : ""}`, "content-type": "application/json" });
        const responses: string[] = [];
        const call = async (method: "GET" | "POST", url: string, key: string, payload?: unknown) => {
          const r = await app.inject({ method, url, headers: h(key), ...(payload !== undefined ? { payload } : {}) });
          responses.push(r.body, JSON.stringify(r.headers));
          return r;
        };
        const created = await call("POST", "/v1/owner/announcements", act.secret, { textEn: "News.", channels: ["email"], audience: { kind: "organizers", state: null, tripId: null } });
        const id = (created.json() as { announcement: { id: string } }).announcement.id;
        const preview = (await call("GET", `/v1/owner/announcements/${id}/preview`, read.secret)).json() as { email: { recipients: number; excluded: Record<string, number> } };
        assert.equal(preview.email.recipients, 1, "the stored address is what makes the count 1");
        await call("POST", `/v1/owner/announcements/${id}/test`, act.secret, {});
        assert.equal((await call("POST", `/v1/owner/announcements/${id}/send`, act.secret, {})).statusCode, 202);
        await runAnnouncementTick({ db: pool, mailer, addressFor: (u) => s.addressFor(u), unsubscribe, zoneFor: async () => "UTC", now: () => new Date(Date.UTC(2026, 11, 10, 12)), log: (l) => lines.push(l) });
        await call("GET", `/v1/owner/announcements/${id}`, read.secret);
        await call("GET", "/v1/owner/announcements", read.secret);
        await call("GET", "/v1/owner/announcements/consent", read.secret);
        await call("GET", "/v1/owner/accounts", read.secret);
        await call("GET", "/v1/owner/trips", read.secret);

        assert.deepEqual(mailed.map((m) => m.to).filter((to) => to === MARKER), [MARKER], "the mail reached the stored address, decrypted in memory");
        const everything = (text: string) => [MARKER, MARKER.toUpperCase(), Buffer.from(MARKER).toString("base64"), Buffer.from(MARKER).toString("base64url"), Buffer.from(MARKER).toString("hex"), "q7731zx"].filter((form) => text.includes(form));
        assert.deepEqual(everything(responses.join("\n")), [], "no owner response carries the address");
        assert.deepEqual(everything(lines.join("\n")), [], "no log line carries it");
        const database = await dump();
        assert.deepEqual(everything(database), [], "the dump of every table has no plaintext address, in any common encoding");
        assert.ok(database.includes(KEY_A.id), "while the sealed row is there (and says which key sealed it)");
        const audit = (await pool.query("SELECT evidence::text AS e, target_ref FROM control_plane.audit_events WHERE actor_ref = $1", [`owner:${owner.ownerId}`])).rows;
        assert.ok(audit.length >= 3);
        assert.deepEqual(everything(JSON.stringify(audit)), []);
        assert.equal((await pool.query("SELECT result FROM control_plane.announcement_deliveries WHERE channel = 'email'")).rows[0].result, "sent");
      } finally { await app.close(); }
    });
  });
});
