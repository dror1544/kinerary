/**
 * The #699 S2 SEAM test: the real control-plane poller, the real runtime gateway and the real trip site, wired together.
 *
 * Every other S2 test runs one half against a stand-in of the other (photo-library-poller.test.ts has a stand-in gateway,
 * tests/photo-library-site.test.js has no poller, the gateway's test has a fake trip). This one has none of those:
 *
 *   poller (in this process, real Postgres, real credential seal, real Immich adapter)
 *     -> real runtime gateway (control-plane/runtime-gateway/server.js, a child process, per-trip derived keys ON)
 *       -> real trip site (server/server.js, a child process, switch `photo_library` on for the trip)
 *   and the library: a stateful stand-in Immich (photo-library-standin.ts), or, opt-in, a REAL Immich (below).
 *
 * The only stub is the gateway's route lookup (`GET /internal/runtime-routes/:id`, which the real API answers from the same
 * `runtimeUpstreamFor` this stub calls), so the gateway finds the site the way production does.
 *
 * Own database: point CONTROL_PLANE_TEST_DATABASE_URL at your own `cptest_<name>`. Skipped, with the reason, when that is unset or
 * when server/node_modules is absent (CI installs it; a fresh worktree does not).
 *
 * OPT-IN REAL IMMICH: with PHOTO_SEAM_IMMICH_URL, PHOTO_SEAM_IMMICH_KEY and PHOTO_SEAM_IMMICH_PUBLIC_URL (an https address) all set,
 * the same flow runs against that instance with ONE small photo and an album named "Kinerary seam test <random>". The asset, album,
 * best-of album (never made here) and shared-link ids it creates are printed on lines starting `SEAM-REAL created`, so they can be
 * removed by hand (Kinerary itself never deletes). The key is never printed, logged or put in an assertion's operands.
 */
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { setFeatureSwitch } from "../src/feature-switches.js";
import { applyMigrations } from "../src/migrations.js";
import { albumMark, connectImmich, type PhotoLibrarySettings } from "../src/photo-library.js";
import {
  createPhotoLibraryReporter, pollPhotoLibrariesOnce, type PhotoLibraryPollerDeps, type PhotoLibraryPollSummary,
} from "../src/photo-library-poller.js";
import { setTripPhotoLibrary } from "../src/photo-library.js";
import { runtimeUpstreamFor } from "../src/runtime-upstream.js";
import { startImmichStandIn, type ImmichStandIn } from "./photo-library-standin.js";
import { seedTrip } from "./support/plan-change-site.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const SERVER_DIR = join(REPO, "server");
const GATEWAY_JS = join(REPO, "control-plane", "runtime-gateway", "server.js");
const FIXTURES = join(REPO, "tests", "fixtures");
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const require = createRequire(import.meta.url);

const databaseUrl = testDatabaseUrl();
const haveSite = existsSync(join(SERVER_DIR, "node_modules", "better-sqlite3"));
const skip = !databaseUrl ? "CONTROL_PLANE_TEST_DATABASE_URL is not set (the seam test needs its own cptest_<name> database)"
  : !haveSite ? "server/node_modules is not installed (run `npm ci` in server/)" : false;

const REAL = {
  url: process.env.PHOTO_SEAM_IMMICH_URL ?? "",
  key: process.env.PHOTO_SEAM_IMMICH_KEY ?? "",
  publicUrl: process.env.PHOTO_SEAM_IMMICH_PUBLIC_URL ?? "",
};
const realSkip = skip || (!REAL.url || !REAL.key || !REAL.publicUrl
  ? "PHOTO_SEAM_IMMICH_URL, PHOTO_SEAM_IMMICH_KEY and PHOTO_SEAM_IMMICH_PUBLIC_URL are not all set (opt-in real-Immich mode)" : false);

const suffix = randomBytes(4).toString("hex");
const EXCHANGE = `seam-exchange-${randomBytes(12).toString("hex")}`;
const MASTER = `seam-master-${randomBytes(12).toString("hex")}`;
const LEGACY_TRIP_KEY = `seam-legacy-${randomBytes(12).toString("hex")}`;
const LEGACY_IMMICH_KEY = `seam-site-own-immich-${randomBytes(12).toString("hex")}`;
const LIB_KEY = `seam-library-${randomBytes(16).toString("hex")}`;
const KEY_ENV = "KINERARY_TEST_SEAM_CREDENTIAL_KEY";
const KEY_REF = `env://${KEY_ENV}`;
process.env[KEY_ENV] = randomBytes(32).toString("base64");
const STAND_IN_PUBLIC = "https://photos.example.test";
const JWT_SECRET = `seam-jwt-${randomBytes(8).toString("hex")}`;
const AGENT_KEY = `seam-agent-${randomBytes(8).toString("hex")}`;
const SQLITE_SECOND = 1100; // SQLite's datetime('now') has one-second resolution: let one whole second pass where it would matter.

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const derive = (tripId: string) => createHmac("sha256", MASTER).update(`kinerary-trip-exchange:v1:${tripId}`).digest("hex");

// A small REAL jpeg (a 1x1 image) with a random COM segment after SOI: still a valid file, but never the same bytes twice, so the
// library's checksum de-duplication cannot make two photos one, and a re-encoder would change them (AC-22).
const BASE_JPEG = Buffer.from("/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=", "base64");
function uniqueJpeg(extra = 2000): Buffer {
  const payload = randomBytes(extra);
  const length = Buffer.alloc(2);
  length.writeUInt16BE(payload.length + 2);
  return Buffer.concat([BASE_JPEG.subarray(0, 2), Buffer.from([0xff, 0xfe]), length, payload, BASE_JPEG.subarray(2)]);
}

const freePort = () => new Promise<number>((resolve, reject) => {
  const probe = createNetServer();
  probe.once("error", reject);
  probe.listen(0, () => { const { port } = probe.address() as AddressInfo; probe.close(() => resolve(port)); });
});

// ── the transcript ───────────────────────────────────────────────────────────────────────────────────────────────────────
interface Exchange { who: string; method: string; path: string; status: number | "unreachable"; request: unknown; answer: unknown }
const squash = (value: unknown): unknown => {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const copy: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (key === "base64" && typeof item === "string") copy[key] = `<${item.length} chars, sha256 ${createHash("sha256").update(item).digest("hex").slice(0, 12)}>`;
      else copy[key] = squash(item);
    }
    return copy;
  }
  return value;
};
const parseMaybe = (text: string): unknown => { try { return squash(JSON.parse(text)); } catch { return text.length > 200 ? `${text.slice(0, 200)}...` : text; } };

/** A fetch that records what it sent and what came back; the api-key header is never recorded. */
function recordingFetch(who: string, into: Exchange[], gate?: (path: string) => boolean): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (gate && gate(url.pathname)) {
      into.push({ who, method: init?.method ?? "GET", path: url.pathname, status: "unreachable", request: parseMaybe(String(init?.body ?? "")), answer: "dropped before it left (test)" });
      throw new TypeError("fetch failed (dropped by the seam test)");
    }
    const response = await fetch(input, init);
    const answer = await response.clone().text();
    into.push({ who, method: init?.method ?? "GET", path: url.pathname, status: response.status, request: parseMaybe(String(init?.body ?? "")), answer: parseMaybe(answer) });
    return response;
  }) as typeof fetch;
}

// ── the real trip site ───────────────────────────────────────────────────────────────────────────────────────────────────
interface Site {
  base: string; port: number; dataDir: string; logs: string[]; db: any; alice: string; bob: string; proc: ChildProcess;
  stop(): Promise<void>;
}
const Database = haveSite ? require(join(SERVER_DIR, "node_modules", "better-sqlite3")) : null;

async function startSite(o: {
  tripId: string; ownerUserId: string; features: Record<string, boolean>; port?: number; immichUrl: string;
  brand?: string; phaseTitle?: string;
}): Promise<Site> {
  const dataDir = mkdtempSync(join(tmpdir(), "seam-site-"));
  const tripDir = join(dataDir, "trip");
  cpSync(FIXTURES, tripDir, { recursive: true });
  const configPath = join(tripDir, "trip.config.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  config.features = o.features;
  if (o.brand) { config.meta.brand = o.brand; config.meta.title = o.brand; }
  if (o.phaseTitle) for (const phase of config.phases) { phase.title = { he: o.phaseTitle, en: o.phaseTitle }; }
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  const siteDir = join(dataDir, "site");
  mkdirSync(join(siteDir, "confirmations"), { recursive: true });
  const manifest = join(dataDir, "identity.json");
  writeFileSync(manifest, JSON.stringify({ version: 1, tripId: o.tripId, owner: { userId: o.ownerUserId, username: "alice" } }));
  const port = o.port ?? await freePort();
  const logs: string[] = [];
  const proc = spawn("node", [join(SERVER_DIR, "server.js")], {
    cwd: SERVER_DIR,
    env: {
      ...process.env, NODE_OPTIONS: "", TRIP_DIR: tripDir, DATA_DIR: dataDir, SITE_DIR: siteDir, AVATARS_DIR: join(dataDir, "avatars"),
      HOST: "127.0.0.1", PORT: String(port), JWT_SECRET, HERMES_API_KEY: AGENT_KEY, SEED_PASSWORD: "1234",
      // The key the GATEWAY will send for this trip (route.tripKey = "derived"): nothing else opens the site's internal routes.
      CONTROL_PLANE_EXCHANGE_KEY: derive(o.tripId), CONTROL_PLANE_IDENTITY_FILE: manifest,
      // The site's OWN legacy Immich road. With the switch on it must never be called ("one upload, never two").
      IMMICH_URL: o.immichUrl, IMMICH_API_KEY: LEGACY_IMMICH_KEY,
    },
  });
  proc.stdout?.on("data", (chunk) => logs.push(String(chunk)));
  proc.stderr?.on("data", (chunk) => logs.push(String(chunk)));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`site did not start in 15s: ${logs.join("").slice(-500)}`)), 15_000);
    proc.once("exit", (code) => { clearTimeout(timer); reject(new Error(`site exited ${code} before it was ready: ${logs.join("").slice(-500)}`)); });
    const watch = () => { if (logs.join("").includes("Trip server running on")) { clearTimeout(timer); resolve(); } else setTimeout(watch, 50); };
    watch();
  });
  const base = `http://localhost:${port}`;
  const login = async (username: string): Promise<string> => {
    for (let attempt = 0; attempt < 60; attempt++) {
      const response = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password: "1234" }) });
      if (response.ok) return ((await response.json()) as { token: string }).token;
      await sleep(100);
    }
    throw new Error(`login as ${username} never succeeded`);
  };
  const alice = await login("alice");
  const bob = await login("bob");
  const db = new Database(join(dataDir, "trip.db"));
  return {
    base, port, dataDir, logs, db, alice, bob, proc,
    async stop() {
      db.close();
      const exited = new Promise((resolve) => proc.once("exit", resolve));
      proc.kill("SIGTERM");
      await exited;
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

// ── the real runtime gateway + its route lookup ──────────────────────────────────────────────────────────────────────────
interface Gateway { origin: string; logs: string[]; stop(): Promise<void> }
async function startGateway(pool: pg.Pool): Promise<Gateway> {
  // The control plane's route lookup, answered from the same function the real API's route calls.
  const lookup: Server = createServer(async (req, res) => {
    const match = /^\/internal\/runtime-routes\/([^/]+)$/.exec(req.url ?? "");
    const send = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (req.headers["x-api-key"] !== EXCHANGE) return send(401, { error: "AUTHENTICATION_REQUIRED" });
    if (!match) return send(404, { error: "NOT_FOUND" });
    const upstream = await runtimeUpstreamFor(pool, decodeURIComponent(match[1]!), ["localhost"]);
    if (!upstream.ok) return send(upstream.status, { error: upstream.error });
    return send(200, { routeRef: upstream.routeRef, upstreamOrigin: upstream.upstreamOrigin, upstreamBasePath: upstream.upstreamBasePath, tripKey: upstream.tripKey });
  });
  await new Promise<void>((resolve) => lookup.listen(0, "127.0.0.1", () => resolve()));
  const lookupOrigin = `http://127.0.0.1:${(lookup.address() as AddressInfo).port}`;
  const port = await freePort();
  const logs: string[] = [];
  const proc = spawn("node", [GATEWAY_JS], {
    env: {
      PATH: process.env.PATH ?? "", NODE_ENV: "production", PORT: String(port), BIND_HOST: "127.0.0.1",
      CONTROL_PLANE_INTERNAL_ORIGIN: lookupOrigin, RUNTIME_EXCHANGE_KEY: EXCHANGE, RUNTIME_TRIP_KEY_MASTER: MASTER, RUNTIME_LEGACY_TRIP_KEY: LEGACY_TRIP_KEY,
      RUNTIME_COOKIE_SECRET: `seam-cookie-${randomBytes(8).toString("hex")}`, PORTAL_ORIGIN: "https://app.example.test", RUNTIME_ORIGIN: "https://runtime.example.test",
      RUNTIME_UPSTREAM_TIMEOUT_MS: "5000", RUNTIME_PHOTO_TIMEOUT_MS: "30000",
    },
  });
  proc.stdout?.on("data", (chunk) => logs.push(String(chunk)));
  proc.stderr?.on("data", (chunk) => logs.push(String(chunk)));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`gateway did not start in 10s: ${logs.join("").slice(-500)}`)), 10_000);
    proc.once("exit", (code) => { clearTimeout(timer); reject(new Error(`gateway exited ${code}: ${logs.join("").slice(-500)}`)); });
    const watch = () => { if (logs.join("").includes("Runtime gateway listening")) { clearTimeout(timer); resolve(); } else setTimeout(watch, 50); };
    watch();
  });
  return {
    origin: `http://127.0.0.1:${port}`, logs,
    async stop() {
      const exited = new Promise((resolve) => proc.once("exit", resolve));
      proc.kill("SIGTERM");
      await exited;
      await new Promise<void>((resolve) => { lookup.closeAllConnections(); lookup.close(() => resolve()); });
    },
  };
}

// ── the rig: one trip, wired end to end ──────────────────────────────────────────────────────────────────────────────────
interface Rig {
  tripId: string; ownerId: string; site: Site; gateway: Gateway; transcript: Exchange[];
  /** Result posts the reporter loses (the request never leaves), as a count to spend. */
  dropResults: { n: number };
  tick: () => Promise<PhotoLibraryPollSummary>;
  connectionId: string;
  stop(): Promise<void>;
}

async function startRig(pool: pg.Pool, library: { url: string; key: string; publicUrl: string; allowHosts: string[]; timeoutMs: number }, o: {
  slug: string; features: Record<string, boolean>; legacyImmichUrl: string; brand?: string; phaseTitle?: string; logSink: string[];
}): Promise<Rig> {
  const port = await freePort();
  const ownerId = `user_${suffix}${randomBytes(3).toString("hex")}`;
  await pool.query("INSERT INTO control_plane.users(id, status, display_name) VALUES ($1, 'active', 'Owner')", [ownerId]);
  // A trip with a ready runtime route to the site (a NAME, not an IP literal: the route lookup refuses a loopback literal).
  const tripId = await seedTrip(pool, o.slug, `http://localhost:${port}`);
  await pool.query("UPDATE control_plane.runtime_routes SET trip_key = 'derived' WHERE trip_id = $1", [tripId]);
  await pool.query(
    "INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status, dashboard_access, runtime_access) VALUES ($1, $2, $3, 'owner', 'active', true, true)",
    [`mem_${randomBytes(8).toString("hex")}`, tripId, ownerId]);
  const settings: PhotoLibrarySettings = {
    credentialKeySecretRef: KEY_REF, allowedPrivateHosts: library.allowHosts, timeoutMs: library.timeoutMs, log: (line) => o.logSink.push(line),
  };
  // The REAL credential seal, through the real connect route's own function (it calls the library once to check the key).
  const connected = await connectImmich(pool, settings, ownerId, { serverUrl: library.url, apiKey: library.key, publicUrl: library.publicUrl });
  assert.ok(connected.status === 200 || connected.status === 201, `connect answered ${connected.status}`);
  const connection = (await pool.query<{ id: string }>("SELECT id FROM control_plane.photo_connections WHERE user_id = $1", [ownerId])).rows[0]!;
  assert.equal((await setFeatureSwitch(pool, { switch: "photo_library", enabled: true, scope: "trip", trip: tripId, live: true, by: "seam-test" })).ok, true);
  assert.equal((await setTripPhotoLibrary(pool, ownerId, tripId, { syncEnabled: true })).status, 200);

  const site = await startSite({ tripId, ownerUserId: ownerId, features: o.features, port, immichUrl: o.legacyImmichUrl, ...(o.brand ? { brand: o.brand } : {}), ...(o.phaseTitle ? { phaseTitle: o.phaseTitle } : {}) });
  const gateway = await startGateway(pool);
  const transcript: Exchange[] = [];
  const dropResults = { n: 0 };
  const log = (line: string) => o.logSink.push(line);
  const deps: PhotoLibraryPollerDeps = {
    db: pool, settings, exchangeKey: EXCHANGE, runtimeOrigin: gateway.origin, upstreamHostSuffixes: ["localhost"],
    fetchImpl: recordingFetch("poller->gateway", transcript),
    report: createPhotoLibraryReporter({
      exchangeKey: EXCHANGE, runtimeOrigin: gateway.origin, sleep: async () => {}, log,
      fetchImpl: recordingFetch("poller->gateway", transcript, (path) => path.endsWith("/photo-library/result") && dropResults.n > 0 && (dropResults.n--, true)),
    }),
    log,
  };
  return {
    tripId, ownerId, site, gateway, transcript, dropResults, connectionId: connection.id,
    tick: () => pollPhotoLibrariesOnce(deps),
    async stop() { await site.stop(); await gateway.stop(); },
  };
}

// ── helpers on a rig ─────────────────────────────────────────────────────────────────────────────────────────────────────
async function uploadPhoto(rig: Rig, o: { caption?: string; phase?: string; bytes?: Buffer; name?: string; token?: string } = {}): Promise<{ id: string; bytes: Buffer }> {
  const bytes = o.bytes ?? uniqueJpeg();
  const form = new FormData();
  form.append("photo", new Blob([new Uint8Array(bytes)], { type: "image/jpeg" }), o.name ?? "beach.jpg");
  form.append("phase", o.phase ?? "ny");
  if (o.caption) form.append("caption", o.caption);
  const response = await fetch(`${rig.site.base}/api/photos/upload`, { method: "POST", headers: { authorization: `Bearer ${o.token ?? rig.site.bob}` }, body: form });
  assert.equal(response.status, 200, `photo upload answered ${response.status}`);
  const body = await response.json() as { photo: { id: string } };
  return { id: body.photo.id, bytes };
}
const site = (rig: Rig, path: string, o: { method?: string; token?: string | null; body?: unknown; agent?: boolean } = {}) => fetch(`${rig.site.base}${path}`, {
  method: o.method ?? "GET",
  headers: {
    ...(o.token === null ? {} : { authorization: `Bearer ${o.token ?? rig.site.bob}` }),
    ...(o.agent ? { "x-api-key": AGENT_KEY } : {}),
    ...(o.body !== undefined ? { "content-type": "application/json" } : {}),
  },
  ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
});
const jobsOf = (rig: Rig, photoId: string) => rig.site.db.prepare("SELECT * FROM photo_library_jobs WHERE photo_id = ? ORDER BY id").all(photoId) as Array<Record<string, any>>;
const albumRows = (rig: Rig) => rig.site.db.prepare("SELECT phase_id, album_ref, share_url FROM photo_library_albums ORDER BY phase_id").all() as Array<Record<string, any>>;
/** The claim answers the poller received, in order (the photo's bytes squashed to a length and a hash). */
const claims = (rig: Rig) => rig.transcript.filter((e) => e.path.endsWith("/photo-library/claim") && e.status === 200).map((e) => e.answer as { job: null | Record<string, any> });
const claimJobs = (rig: Rig) => claims(rig).filter((a) => a.job).map((a) => a.job!);
const results = (rig: Rig) => rig.transcript.filter((e) => e.path.endsWith("/photo-library/result"));
const claimRequests = (rig: Rig) => rig.transcript.filter((e) => e.path.endsWith("/photo-library/claim")).length;
const gatewayPost = (rig: Rig, action: "claim" | "result", body: unknown, key = EXCHANGE) => fetch(`${rig.gateway.origin}/internal/t/${rig.tripId}/photo-library/${action}`, {
  method: "POST", headers: { "x-api-key": key, "content-type": "application/json" }, body: JSON.stringify(body),
});
/** Wait until the wall clock is a few tens of ms into a second, so what follows lands in the same second as the clock it is compared with. */
async function alignToSecondStart() { const ms = Date.now() % 1000; await sleep(ms < 100 ? 100 - ms : 1100 - ms); }

const printed = new Set<number>();
function print(rig: Rig, label: string) {
  console.log(`SEAM transcript ${label}`);
  rig.transcript.forEach((e, index) => {
    if (printed.has(index)) return;
    printed.add(index);
    console.log(`  ${index} ${e.who} ${e.method} ${e.path} -> ${e.status}\n     request: ${JSON.stringify(e.request)}\n     answer:  ${JSON.stringify(e.answer)}`);
  });
}

// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
describe("the #699 S2 seam: real poller + real gateway + real site", { skip }, () => {
  let pool: pg.Pool;
  let immich: ImmichStandIn;
  let rig: Rig;
  let offSite: Site | undefined;
  const logs: string[] = [];
  let healthOn = "";
  const photos: Record<string, { id: string; bytes: Buffer }> = {};

  before(async () => {
    pool = testPool();
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
      await applyMigrations(client, migrationsDir);
    } finally { client.release(); }
    immich = await startImmichStandIn();
    immich.validKeys.add(LIB_KEY);
    rig = await startRig(pool, { url: immich.url, key: LIB_KEY, publicUrl: STAND_IN_PUBLIC, allowHosts: ["127.0.0.1"], timeoutMs: 5000 }, {
      slug: `seam-colmar-${suffix}`, features: { photo_library: true, trip_moments_capture: true }, legacyImmichUrl: immich.url, logSink: logs,
    });
    // The control plane's connect check is not the poller's, and a photo queued in the same second as the connection (or as the
    // setting) would carry a `created_at` that SQLite truncated to the second, i.e. earlier than the connection: see the finding
    // test at the end. This wait is the named, commented one; nothing is backdated.
    await sleep(SQLITE_SECOND);
    immich.hits.length = 0;
    offSite = await startSite({ tripId: rig.tripId, ownerUserId: rig.ownerId, features: { trip_moments_capture: true }, immichUrl: immich.url });
  });
  after(async () => {
    print(rig, "(all remaining)");
    await rig?.stop();
    await offSite?.stop();
    await immich?.close();
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
    } finally { client.release(); await pool.end(); }
  });

  test("wiring: the switch is on in all three places, the gateway reaches the site with the trip's derived key, and the old upload road is shut", async () => {
    const enabled = await pool.query<{ enabled: unknown }>("SELECT control_plane.feature_enabled($1, 'photo_library') AS enabled", [rig.tripId]);
    assert.equal(enabled.rows[0]!.enabled, true, "control plane: the switch is on for the trip");
    // The site: the old Immich-bound upload road answers 409 only when `photo_library` is on for this trip.
    const form = new FormData();
    form.append("files", new Blob([new Uint8Array(uniqueJpeg())], { type: "image/jpeg" }), "x.jpg");
    const old = await fetch(`${rig.site.base}/api/upload`, { method: "POST", headers: { authorization: `Bearer ${rig.site.bob}` }, body: form });
    assert.equal(old.status, 409);
    assert.deepEqual(await old.json(), { error: "photo_library_managed" });
    // The gateway, with the control plane's key: a claim with nothing queued is { job: null } AT THE SITE (not a 404: the road exists).
    const empty = await gatewayPost(rig, "claim", {});
    assert.equal(empty.status, 200);
    assert.deepEqual(await empty.json(), { job: null });
    // Keys: none of the other keys opens the gateway's route, and the site's own key opens nothing at the gateway.
    for (const key of [derive(rig.tripId), LEGACY_TRIP_KEY, "nope"]) assert.equal((await gatewayPost(rig, "claim", {}, key)).status, 401);
    // The site's internal route is closed to the control-plane key itself (the gateway holds a different key per trip).
    const direct = await fetch(`${rig.site.base}/api/internal/control-plane/photo-library/claim`, {
      method: "POST", headers: { "x-api-key": EXCHANGE, "content-type": "application/json" }, body: JSON.stringify({ tripId: rig.tripId }),
    });
    assert.equal(direct.status, 401, "the exchange key reaches the site only as the trip's derived key");
    const tick = await rig.tick();
    assert.deepEqual(tick, { polled: 1, done: 0, skipped: 0, failed: 0 }, "an eligible trip, an empty queue");
    assert.deepEqual(immich.hits, [], "an empty queue touches the library not at all");
  });

  test("/api/health is byte-identical with the switch on and off", async () => {
    const on = await (await fetch(`${rig.site.base}/api/health`)).text();
    const off = await (await fetch(`${offSite!.base}/api/health`)).text();
    healthOn = on;
    assert.equal(on, off, "the unauthenticated health route says nothing of the switch");
    assert.equal(on.includes("photo_library"), false);
    console.log(`SEAM health (switch on == off, byte for byte): ${on}`);
  });

  test("a member's upload becomes a library asset: original bytes, phase album with the per-trip marker, description, one shared link; the site records it", async () => {
    photos.a = await uploadPhoto(rig, { caption: "Sunset on the pier", phase: "ny" });
    const [row] = jobsOf(rig, photos.a.id);
    assert.deepEqual([row!.op, row!.status, row!.phase_id], ["upload", "pending", "ny"], "AC-11: one pending upload job, written with the photo");
    const hitsBefore = immich.hits.length;
    const summary = await rig.tick();
    assert.deepEqual(summary, { polled: 1, done: 1, skipped: 0, failed: 0 });

    const claimed = claimJobs(rig)[0]!;
    assert.equal(claimed.op, "upload");
    assert.equal(claimed.device_asset_id, `kinerary:${rig.tripId}:${photos.a.id}`);
    // The library side.
    assert.equal(immich.assets.size, 1);
    const asset = [...immich.assets.values()][0]!;
    assert.ok(asset.bytes.equals(photos.a.bytes), "AC-22: exactly the original bytes, nothing re-encoded");
    assert.equal(asset.originalFileName, "beach.jpg");
    assert.equal(asset.deviceId, "kinerary");
    assert.equal(asset.deviceAssetId, claimed.device_asset_id);
    assert.equal(asset.description, claimed.description, "the description is the site's text, unchanged");
    assert.match(asset.description, /^Sunset on the pier\nPhoto by Bob · New York · \d{1,2} [A-Z][a-z]+ \d{4}$/, "caption, author, place, date");
    assert.equal(new Date(asset.fileCreatedAt).toISOString(), claimed.taken_at, "the photo's own time reaches the library");
    const albums = [...immich.albums.values()];
    assert.equal(albums.length, 1, "one album, the phase's");
    const album = albums[0]!;
    assert.equal(album.albumName, claimed.album_name);
    assert.match(album.albumName, /^TEST — /, "the site's own name for the phase album (sectionName)");
    assert.equal(album.description, albumMark(rig.tripId), "the per-trip marker, the only way Kinerary recognises its own album");
    assert.deepEqual(album.assetIds, [asset.id]);
    assert.equal(immich.links.length, 1);
    const link = immich.links[0]!;
    assert.deepEqual([link.type, link.albumId, link.allowDownload, link.showMetadata, link.allowUpload], ["ALBUM", album.id, false, false, false], "the #508 rules");
    assert.equal(immich.hits.slice(hitsBefore).some((hit) => hit.method === "DELETE"), false);
    // The site side: the true result, with the library's own ids.
    const [done] = jobsOf(rig, photos.a.id);
    assert.deepEqual([done!.status, done!.library_ref, done!.detail, done!.attempt, done!.claim_token], ["done", asset.id, null, 1, done!.claim_token]);
    assert.equal(done!.claim_token, done!.claim_token);
    assert.deepEqual(albumRows(rig), [{ phase_id: "ny", album_ref: album.id, share_url: `${STAND_IN_PUBLIC}/share/${link.key}` }], "AC-15: the link was stored on the site");
    // The exchange as it went over the wire.
    const result = results(rig)[0]!;
    assert.equal(result.status, 200);
    assert.deepEqual(Object.keys(result.request as object).sort(), ["album_ref", "claim_token", "job_id", "library_ref", "reason", "share_url", "status"]);
  });

  test("AC-15: GET /api/album-share/<phase> returns the stored link and calls no library; another phase has none", async () => {
    const hits = immich.hits.length;
    const response = await site(rig, "/api/album-share/ny");
    assert.equal(response.status, 200);
    const link = immich.links[0]!;
    assert.deepEqual(await response.json(), { url: `${STAND_IN_PUBLIC}/share/${link.key}` });
    assert.equal((await site(rig, "/api/album-share/colorado")).status, 404);
    assert.equal(immich.hits.length, hits, "no call to any library");
    assert.deepEqual(await (await site(rig, "/api/photo-album/capabilities")).json(), { album: true, upload: false });
    assert.equal(await (await fetch(`${rig.site.base}/api/health`)).text(), healthOn, "a stored link changes nothing on the health route");
  });

  test("a second tick uploads nothing again", async () => {
    const hits = immich.hits.length;
    const claimsBefore = claimRequests(rig);
    assert.deepEqual(await rig.tick(), { polled: 1, done: 0, skipped: 0, failed: 0 });
    assert.equal(claimRequests(rig), claimsBefore + 1, "one claim, which found nothing");
    assert.equal(immich.hits.length, hits, "the library was not touched");
    assert.equal(immich.assets.size, 1);
    assert.equal(immich.hits.filter((hit) => hit.method === "POST" && hit.path === "/api/assets").length, 1, "one upload in all");
  });

  test("a moment published on the photo produces an `update` job that rewrites the description; so does editing it", async () => {
    const make = await site(rig, "/api/moments", { method: "POST", body: { caption: "Pier day", body: "Warm light", photo_ids: [photos.a!.id], visibility: "published" } });
    assert.equal(make.status, 201);
    const moment = await make.json() as { id: string };
    const queued = jobsOf(rig, photos.a!.id).filter((job) => job.op === "update");
    assert.equal(queued.length, 1);
    assert.equal(queued[0]!.status, "pending");
    const uploads = immich.hits.filter((hit) => hit.method === "POST" && hit.path === "/api/assets").length;
    assert.deepEqual(await rig.tick(), { polled: 1, done: 1, skipped: 0, failed: 0 });
    const job = claimJobs(rig).at(-1)!;
    assert.equal(job.op, "update");
    const asset = [...immich.assets.values()][0]!;
    assert.match(asset.description, /^Sunset on the pier\nMoment: Pier day\nWarm light\nPhoto by Bob · New York/);
    assert.equal(asset.description, job.description, "the library holds the site's text for the update");
    assert.equal(immich.assets.size, 1);
    assert.equal(immich.hits.filter((hit) => hit.method === "POST" && hit.path === "/api/assets").length, uploads, "an update uploads nothing");
    assert.equal(jobsOf(rig, photos.a!.id).find((row) => row.op === "update")!.status, "done");

    assert.equal((await site(rig, `/api/moments/${moment.id}`, { method: "PATCH", body: { body: "Golden light" } })).status, 200);
    assert.deepEqual(await rig.tick(), { polled: 1, done: 1, skipped: 0, failed: 0 });
    assert.match([...immich.assets.values()][0]!.description, /Golden light/);
    assert.doesNotMatch([...immich.assets.values()][0]!.description, /Warm light/);
    assert.equal(immich.assets.size, 1);
  });

  test("marking best (organizer): the photo is added to the trip's `Best of` album and favourited; a member's mark is refused", async () => {
    assert.equal((await site(rig, `/api/photos/${photos.a!.id}/best`, { method: "PUT", body: { best: true } })).status, 403, "bob is not an organizer");
    const mark = await site(rig, `/api/photos/${photos.a!.id}/best`, { method: "PUT", token: rig.site.alice, body: { best: true } });
    assert.equal(mark.status, 200);
    assert.deepEqual(await rig.tick(), { polled: 1, done: 1, skipped: 0, failed: 0 });
    const job = claimJobs(rig).at(-1)!;
    assert.equal(job.op, "best");
    assert.equal(job.best, true);
    const asset = [...immich.assets.values()][0]!;
    const bestAlbum = [...immich.albums.values()].find((album) => album.albumName === job.best_album_name);
    assert.ok(bestAlbum, "the Best of album exists");
    assert.match(bestAlbum!.albumName, /^Best of /);
    assert.equal(bestAlbum!.description, albumMark(rig.tripId));
    assert.deepEqual(bestAlbum!.assetIds, [asset.id]);
    assert.equal(asset.isFavorite, true, "favourited");
    assert.equal(immich.assets.size, 1, "the same asset, not a copy");
    assert.equal(jobsOf(rig, photos.a!.id).find((row) => row.op === "best")!.status, "done");
    assert.equal(albumRows(rig).some((row) => row.album_ref === bestAlbum!.id), false, "the best-of album is no phase's album: it never overwrites a phase's share link");
  });

  test("deleting a photo on the site leaves the library asset in place and records removed_from_trip", async () => {
    photos.b = await uploadPhoto(rig, { caption: "to be deleted", phase: "ny" });
    assert.deepEqual(await rig.tick(), { polled: 1, done: 1, skipped: 0, failed: 0 });
    const assetsBefore = immich.assets.size;
    assert.equal(assetsBefore, 2);
    assert.equal((await site(rig, `/api/photos/${photos.b.id}`, { method: "DELETE" })).status, 200);
    assert.deepEqual(await rig.tick(), { polled: 1, done: 0, skipped: 0, failed: 0 });
    assert.equal(immich.assets.size, assetsBefore, "the library copy stays");
    assert.equal(immich.hits.some((hit) => hit.method === "DELETE"), false, "the library never saw a DELETE");
    const rows = jobsOf(rig, photos.b.id);
    assert.ok(rows.length >= 1 && rows.every((row) => row.removed_from_trip === 1), "the job rows say the photo left the trip");
    assert.equal(rig.site.db.prepare("SELECT COUNT(*) AS n FROM photos WHERE id = ?").get(photos.b.id).n, 0);
  });

  test("a stale claim_token answers STALE_CLAIM through the gateway; the same answer said twice is fine", async () => {
    const last = results(rig).at(-1)!.request as Record<string, unknown>;
    // The poller's own result for photo B's job, replayed: the job is `done` already.
    const again = await gatewayPost(rig, "result", { ...last });
    assert.equal(again.status, 200, "the same word for a finished job is idempotent");
    const different = await gatewayPost(rig, "result", { ...last, status: "failed", library_ref: null, reason: "x" });
    assert.equal(different.status, 409);
    assert.deepEqual(await different.json(), { error: "STALE_CLAIM" });
    const forged = await gatewayPost(rig, "result", { ...last, claim_token: "0".repeat(24) });
    assert.equal(forged.status, 409);
    assert.deepEqual(await forged.json(), { error: "STALE_CLAIM" });
    const unknown = await gatewayPost(rig, "result", { ...last, job_id: 99999 });
    assert.equal(unknown.status, 409);
  });

  test("a result lost on the wire once is recovered by the reporter's retry; no second upload", async () => {
    photos.c = await uploadPhoto(rig, { caption: "one drop", phase: "ny" });
    const assetsBefore = immich.assets.size;
    rig.dropResults.n = 1;
    assert.deepEqual(await rig.tick(), { polled: 1, done: 1, skipped: 0, failed: 0 });
    assert.equal(rig.dropResults.n, 0, "the drop was spent");
    assert.equal(jobsOf(rig, photos.c.id)[0]!.status, "done", "the retry delivered it");
    assert.equal(immich.assets.size, assetsBefore + 1);
    const posts = rig.transcript.filter((e) => e.path.endsWith("/photo-library/result"));
    assert.equal(posts.filter((e) => e.status === "unreachable").length, 1, "one attempt was lost");
  });

  let lostToken = "";
  let lostJobId = 0;
  test("a result lost for good (all three attempts): the job stays `sending`, is re-handed out after ten minutes, and the library is not uploaded to twice", async () => {
    rig.dropResults.n = 0;
    photos.d = await uploadPhoto(rig, { caption: "lost answer", phase: "colorado" });
    const assetsBefore = immich.assets.size;
    const uploadsBefore = immich.hits.filter((hit) => hit.method === "POST" && hit.path === "/api/assets").length;
    rig.dropResults.n = 3;
    const first = await rig.tick();
    assert.deepEqual(first, { polled: 1, done: 1, skipped: 0, failed: 0 }, "the poller did the work and could not say so");
    rig.dropResults.n = 0;
    const [row] = jobsOf(rig, photos.d!.id);
    assert.equal(row!.status, "sending", "the site never heard");
    lostToken = row!.claim_token;
    lostJobId = row!.id;
    assert.equal(immich.assets.size, assetsBefore + 1, "the library has it");
    // Meanwhile the site hands out nothing: one job is out at a time.
    assert.deepEqual(await rig.tick(), { polled: 1, done: 0, skipped: 0, failed: 0 });
    assert.equal(jobsOf(rig, photos.d!.id)[0]!.status, "sending");
    // Ten minutes pass at the site (the site's own sweep re-hands it out).
    rig.site.db.prepare("UPDATE photo_library_jobs SET claimed_at = datetime('now', '-11 minutes') WHERE id = ?").run(lostJobId);
    const second = await rig.tick();
    assert.deepEqual(second, { polled: 1, done: 1, skipped: 0, failed: 0 });
    const [after] = jobsOf(rig, photos.d!.id);
    assert.deepEqual([after!.status, after!.attempt], ["done", 2], "re-claimed (second attempt) and reported");
    assert.notEqual(after!.claim_token, lostToken);
    assert.equal(immich.assets.size, assetsBefore + 1, "NOT uploaded twice: still one asset for the photo");
    assert.equal([...immich.assets.values()].filter((a) => a.deviceAssetId === `kinerary:${rig.tripId}:${photos.d!.id}`).length, 1);
    assert.equal(immich.hits.filter((hit) => hit.method === "POST" && hit.path === "/api/assets").length, uploadsBefore + 2, "the second POST was sent and answered `duplicate` by the library");
    assert.equal(after!.library_ref, [...immich.assets.values()].find((a) => a.deviceAssetId === `kinerary:${rig.tripId}:${photos.d!.id}`)!.id);
    // The old claim's answer is stale now.
    const stale = await gatewayPost(rig, "result", { job_id: lostJobId, claim_token: lostToken, status: "done", library_ref: after!.library_ref, album_ref: null, share_url: null, reason: null });
    assert.equal(stale.status, 409);
    assert.deepEqual(await stale.json(), { error: "STALE_CLAIM" });
  });

  test("the phase's share link, made by the first upload whose result was lost, still reaches the site", async () => {
    const response = await site(rig, "/api/album-share/colorado");
    assert.equal(response.status, 200, `the colorado album's link, after a lost first result, answers ${response.status} ${JSON.stringify(await response.clone().json().catch(() => null))}`);
  });

  test("sync_enabled false: the poller claims nothing and the site's jobs stay pending; photos queued before sync is turned back on are skipped `before_sync_on`", async () => {
    assert.equal((await setTripPhotoLibrary(pool, rig.ownerId, rig.tripId, { syncEnabled: false })).status, 200);
    photos.e = await uploadPhoto(rig, { caption: "while sync was off", phase: "ny" });
    const hits = immich.hits.length;
    const claimsBefore = claimRequests(rig);
    const assetsBefore = immich.assets.size;
    assert.deepEqual(await rig.tick(), { polled: 0, done: 0, skipped: 0, failed: 0 });
    assert.equal(claimRequests(rig), claimsBefore, "no claim is spent on a trip that is switched off");
    assert.equal(jobsOf(rig, photos.e.id)[0]!.status, "pending");
    assert.equal(immich.hits.length, hits);

    // The site stamps jobs to the whole second and the poller compares to the whole second, so "before" means an earlier second.
    await sleep(SQLITE_SECOND);
    assert.equal((await setTripPhotoLibrary(pool, rig.ownerId, rig.tripId, { syncEnabled: true })).status, 200);
    assert.deepEqual(await rig.tick(), { polled: 1, done: 0, skipped: 1, failed: 0 });
    const [row] = jobsOf(rig, photos.e.id);
    assert.deepEqual([row!.status, row!.detail], ["skipped", "before_sync_on"]);
    assert.equal(immich.assets.size, assetsBefore, "AC-9: never copied");
    assert.equal(immich.hits.length, hits, "and the library was not touched for it");
    assert.equal((results(rig).at(-1)!.request as any).reason, "before_sync_on");
    // A photo saved a whole second after sync was turned on does sync.
    await sleep(SQLITE_SECOND);
    photos.f = await uploadPhoto(rig, { caption: "after sync was on", phase: "ny" });
    assert.deepEqual(await rig.tick(), { polled: 1, done: 1, skipped: 0, failed: 0 });
    assert.equal(immich.assets.size, assetsBefore + 1);
  });

  test("a photo saved in the same second sync was turned on is still synced (AC-9: only photos from BEFORE are skipped)", async () => {
    assert.equal((await setTripPhotoLibrary(pool, rig.ownerId, rig.tripId, { syncEnabled: false })).status, 200);
    await alignToSecondStart(); // the next two lines land inside one clock second
    assert.equal((await setTripPhotoLibrary(pool, rig.ownerId, rig.tripId, { syncEnabled: true })).status, 200);
    photos.g = await uploadPhoto(rig, { caption: "same second as turning sync on", phase: "ny" });
    const assetsBefore = immich.assets.size;
    const summary = await rig.tick();
    const [row] = jobsOf(rig, photos.g.id);
    console.log(`SEAM same-second probe: summary ${JSON.stringify(summary)}, job ${row!.status}/${row!.detail}, created_at ${row!.created_at}`);
    assert.equal(row!.status, "done", `a photo saved AFTER sync was turned on must sync; it was ${row!.status}/${row!.detail}`);
    assert.equal(immich.assets.size, assetsBefore + 1);
  });

  test("end: health unchanged, no key in any child's output, the legacy Immich road never called, nothing deleted, no secret in the transcript", async () => {
    assert.equal(await (await fetch(`${rig.site.base}/api/health`)).text(), healthOn);
    const all = [...rig.site.logs, ...rig.gateway.logs, ...logs, JSON.stringify(rig.transcript)].join("\n");
    for (const secret of [EXCHANGE, MASTER, LEGACY_TRIP_KEY, LEGACY_IMMICH_KEY, LIB_KEY, derive(rig.tripId), AGENT_KEY, JWT_SECRET]) {
      assert.equal(all.includes(secret), false, "a key appeared in an output, a log or the transcript");
    }
    assert.equal(immich.hits.some((hit) => hit.key === LEGACY_IMMICH_KEY), false, "AC-8: the site's own Immich road never ran with the switch on");
    assert.equal(immich.hits.some((hit) => hit.method === "DELETE"), false);
    print(rig, "stand-in run");
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// Opt-in: the same road against a REAL Immich, one small photo. Run by a person, never by CI.
describe("the #699 S2 seam against a REAL Immich (opt-in)", { skip: realSkip }, () => {
  let pool: pg.Pool;
  let rig: Rig;
  let legacySink: ImmichStandIn;
  const logs: string[] = [];
  const name = `Kinerary seam test ${randomBytes(3).toString("hex")}`;
  const library = (path: string, init: RequestInit = {}) => fetch(`${REAL.url.replace(/\/$/, "")}${path}`, { ...init, headers: { "x-api-key": REAL.key, accept: "application/json", ...(init.headers ?? {}) } });

  before(async () => {
    pool = testPool();
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
      await applyMigrations(client, migrationsDir);
    } finally { client.release(); }
    legacySink = await startImmichStandIn(); // only the site's OWN legacy road points here, to prove it stays unused
    let host = "";
    try { host = new URL(REAL.url).hostname; } catch { host = ""; }
    rig = await startRig(pool, { url: REAL.url, key: REAL.key, publicUrl: REAL.publicUrl, allowHosts: ["127.0.0.1", ...(host ? [host] : [])], timeoutMs: 30_000 }, {
      slug: `seam-real-${suffix}`, features: { photo_library: true }, legacyImmichUrl: legacySink.url, brand: name, phaseTitle: name, logSink: logs,
    });
    await sleep(SQLITE_SECOND);
  });
  after(async () => {
    await rig?.stop();
    await legacySink?.close();
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
    } finally { client.release(); await pool.end(); }
  });

  test(`ONE small photo reaches the real library in an album named "${name}", with its description and a share link`, async () => {
    const photo = await uploadPhoto(rig, { caption: `${name} caption`, phase: "ny", name: "seam-test.jpg" });
    const summary = await rig.tick();
    const [job] = jobsOf(rig, photo.id);
    // Say what was made BEFORE asserting on it, so a failure still leaves the ids to remove by hand.
    const albumRef = albumRows(rig)[0]?.album_ref ?? null;
    const assetRef = job?.library_ref ?? null;
    let linkId: string | null = null;
    if (albumRef) {
      const links = await library(`/api/shared-links?albumId=${encodeURIComponent(albumRef)}`);
      if (links.ok) linkId = ((await links.json()) as Array<{ id: string }>)[0]?.id ?? null;
    }
    console.log(`SEAM-REAL created: album ${albumRef ?? "(none)"} asset ${assetRef ?? "(none)"} shared-link ${linkId ?? "(none)"} (remove by hand; Kinerary never deletes; album "${name} — ..." is the one named for the phase)`);
    print(rig, "real Immich run");
    assert.equal(summary.done, 1, `the tick reported ${JSON.stringify(summary)}; job ${job?.status}/${job?.detail}`);
    assert.equal(job!.status, "done");
    assert.ok(assetRef && albumRef);
    // Read back through the library's own API.
    const album = await library(`/api/albums/${encodeURIComponent(albumRef!)}`);
    assert.equal(album.status, 200);
    const albumBody = await album.json() as { albumName: string; description: string; assets: Array<{ id: string }> };
    assert.ok(albumBody.albumName.includes(name), "the album is named for the phase, with the seam-test name");
    assert.equal(albumBody.description, albumMark(rig.tripId), "the per-trip marker");
    assert.deepEqual(albumBody.assets.map((asset) => asset.id), [assetRef]);
    // Reading a photo needs asset.read, which a key may lack (the copy does not need it). Without it the story is not read back
    // here: the stand-in run checks its exact text, and the real run says so instead of failing on a key that cannot read it.
    const assetResponse = await library(`/api/assets/${encodeURIComponent(assetRef!)}`);
    if (assetResponse.status === 403) {
      console.log(`SEAM-REAL readback: the key cannot read photos (403 on asset read); the photo's text was not read back. Check the album by eye.`);
    } else {
      assert.equal(assetResponse.status, 200);
      const assetBody = await assetResponse.json() as { exifInfo?: { description?: string }; originalFileName?: string };
      assert.equal(assetBody.exifInfo?.description, claimJobs(rig)[0]!.description, "caption/author/place/date as the site wrote it");
      assert.equal(assetBody.originalFileName, "seam-test.jpg");
    }
    // The share link, stored on the site and served with no call to the library.
    const share = await site(rig, "/api/album-share/ny");
    assert.equal(share.status, 200);
    const url = ((await share.json()) as { url: string }).url;
    assert.ok(url.startsWith(`${REAL.publicUrl.replace(/\/$/, "")}/share/`), "the link is on the connection's public address");
    // A second tick uploads nothing again.
    assert.deepEqual(await rig.tick(), { polled: 1, done: 0, skipped: 0, failed: 0 });
    const again = await (await library(`/api/albums/${encodeURIComponent(albumRef!)}`)).json() as { assets: unknown[] };
    assert.equal(again.assets.length, 1);
    assert.equal(legacySink.hits.length, 0, "the site's own Immich road never ran");
    const everything = [...rig.site.logs, ...rig.gateway.logs, ...logs, JSON.stringify(rig.transcript)].join("\n");
    assert.equal(everything.includes(REAL.key), false, "the library key appeared in an output, a log or the transcript");
  });
});
