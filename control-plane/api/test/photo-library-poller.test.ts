/**
 * The photo-library poller (#699 S2a, AC-7 to AC-9, AC-12 to AC-15, AC-21 to AC-23 as they touch the control plane), over a real
 * Postgres, a stand-in gateway (claim and result, as the real gateway's two routes) and a stateful stand-in Immich.
 *
 * The contract with the site (the scratchpad's s2-contract.md, built to by tests/photo-library-site.test.js on the other side):
 * claim answers `{ job: null }` or `{ job, photo? }`; a result is `{ job_id, claim_token, status, library_ref, album_ref,
 * share_url, reason }`. Both producers of a job are exercised: an `upload` (with the photo) and the `update` and `best` jobs
 * (without one, found in the album by their device asset id).
 *
 * Own database: point CONTROL_PLANE_TEST_DATABASE_URL at your own `cptest_<name>`.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { setFeatureSwitch } from "../src/feature-switches.js";
import { applyMigrations } from "../src/migrations.js";
import { connectImmich, type PhotoLibrarySettings } from "../src/photo-library.js";
import {
  claimSchema, createPhotoLibraryReporter, pollPhotoLibrariesOnce, startPhotoLibraryPoller, type PhotoLibraryPollerDeps,
} from "../src/photo-library-poller.js";
import { seedTrip } from "./support/plan-change-site.js";
import { startImmichStandIn, type ImmichStandIn } from "./photo-library-standin.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const databaseUrl = testDatabaseUrl();
const skip = !databaseUrl;
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));

const EXCHANGE = "test-exchange-key-not-a-real-one";
const KEY_ENV = "KINERARY_TEST_PHOTO_POLLER_CREDENTIAL_KEY";
const KEY_REF = `env://${KEY_ENV}`;
process.env[KEY_ENV] = randomBytes(32).toString("base64");
const LIB_KEY = `immich-poller-${randomBytes(16).toString("hex")}`;
const OTHER_KEY = `immich-other-${randomBytes(16).toString("hex")}`;
const PUBLIC_URL = "https://photos.example.test";
const ORIGINAL = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("\r\n--x\r\n"), randomBytes(4096)]);

let pool: pg.Pool;
let immich: ImmichStandIn;
let gateway: StandInGateway;
let logs: string[];
const suffix = randomBytes(4).toString("hex");
const ids = { owner: `user_${suffix}own`, organizer: `user_${suffix}org` };
let tripId: string;
let slugCounter = 0;

// ── the stand-in gateway ─────────────────────────────────────────────────────────────────────────────────────────────────

interface StandInGateway {
  origin: string;
  /** What `/photo-library/claim` answers next, in order; with none queued: `{ job: null }`. */
  claims: unknown[];
  /** Claims for one trip only (by its id in the URL), taken before the shared queue. */
  claimsByTrip: Map<string, unknown[]>;
  requests: Array<{ url: string; apiKey: string | undefined; body: string }>;
  results: Array<Record<string, unknown>>;
  /** Statuses `/result` answers with next, in order; with none queued: 200. */
  resultStatuses: number[];
  claimStatus: number;
  close(): Promise<void>;
}

async function startGateway(): Promise<StandInGateway> {
  const gw: StandInGateway = {
    origin: "", claims: [], claimsByTrip: new Map(), requests: [], results: [], resultStatuses: [], claimStatus: 200,
    close: async () => { await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }); },
  };
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    const apiKey = req.headers["x-api-key"] as string | undefined;
    gw.requests.push({ url: req.url ?? "", apiKey, body });
    const send = (status: number, payload: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(payload)); };
    if (apiKey !== EXCHANGE) return send(401, { error: "AUTHENTICATION_REQUIRED" });
    if (req.method === "POST" && /^\/internal\/t\/[^/]+\/photo-library\/claim$/.test(req.url ?? "")) {
      if (gw.claimStatus !== 200) return send(gw.claimStatus, { error: "UPSTREAM_ERROR" });
      const own = gw.claimsByTrip.get((req.url ?? "").split("/")[3] ?? "");
      if (own?.length) return send(200, own.shift());
      return send(200, gw.claims.length ? gw.claims.shift() : { job: null });
    }
    if (req.method === "POST" && /^\/internal\/t\/[^/]+\/photo-library\/result$/.test(req.url ?? "")) {
      const status = gw.resultStatuses.length ? gw.resultStatuses.shift()! : 200;
      if (status === 200) gw.results.push(JSON.parse(body) as Record<string, unknown>);
      return send(status, status === 200 ? { ok: true } : { error: status === 409 ? "STALE_CLAIM" : "ERR" });
    }
    return send(404, { error: "NOT_FOUND" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  gw.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return gw;
}

// ── the job a site hands out ─────────────────────────────────────────────────────────────────────────────────────────────

let tokenCounter = 0;
const token = () => (++tokenCounter).toString(16).padStart(24, "0");
/** The id the site gives a photo: `kinerary:<the trip's id>:<the photo's id>` (server/photo-library.js deviceAssetId). */
const asset = (photo: string, trip: string = tripId) => `kinerary:${trip}:${photo}`;
const jobOf = (over: Record<string, unknown> = {}) => ({
  id: 1, attempt: 1, claim_token: token(), op: "upload", photo_id: 11, device_asset_id: asset("photo-11-abc"),
  album_name: "Colmar", best_album_name: "Best of Alsace trip", description: "Sunset over the old town\nBy Noa · Colmar · 3 December 2026",
  filename: "sunset.jpg", taken_at: "2026-12-03T10:00:00Z", best: false, ...over,
});
const uploadClaim = (over: Record<string, unknown> = {}, bytes: Buffer = ORIGINAL) => ({
  job: jobOf(over), photo: { content_type: "image/jpeg", base64: bytes.toString("base64") },
});
const plainClaim = (op: "update" | "best", over: Record<string, unknown> = {}) => ({ job: jobOf({ op, ...over }) });

// ── the fixtures ─────────────────────────────────────────────────────────────────────────────────────────────────────────

function settings(over: Partial<PhotoLibrarySettings> = {}): PhotoLibrarySettings {
  return { credentialKeySecretRef: KEY_REF, allowedPrivateHosts: ["127.0.0.1"], timeoutMs: 3000, log: (line) => logs.push(line), ...over };
}
function deps(over: Partial<PhotoLibraryPollerDeps> = {}): PhotoLibraryPollerDeps {
  return {
    db: pool, settings: settings(), exchangeKey: EXCHANGE, runtimeOrigin: gateway.origin, upstreamHostSuffixes: ["localhost"],
    report: createPhotoLibraryReporter({ exchangeKey: EXCHANGE, runtimeOrigin: gateway.origin, sleep: async () => {}, log: (line) => logs.push(line) }),
    log: (line) => logs.push(line), ...over,
  };
}
const poll = (over: Partial<PhotoLibraryPollerDeps> = {}) => pollPhotoLibrariesOnce(deps(over));
const claimsMade = () => gateway.requests.filter((r) => r.url.endsWith("/photo-library/claim")).length;
const connection = async (userId = ids.owner) => (await pool.query("SELECT * FROM control_plane.photo_connections WHERE user_id = $1", [userId])).rows[0];

async function connect(userId: string, apiKey = LIB_KEY, serverUrl = immich.url) {
  const out = await connectImmich(pool, settings(), userId, { serverUrl, apiKey, publicUrl: PUBLIC_URL });
  assert.ok(out.status === 200 || out.status === 201, `connect answered ${out.status}`);
}
async function member(trip: string, userId: string, role: "owner" | "organizer" | "member") {
  await pool.query(
    "INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status, dashboard_access, runtime_access) VALUES ($1, $2, $3, $4, 'active', true, true)",
    [`mem_${randomBytes(8).toString("hex")}`, trip, userId, role]);
}
const switchOn = async (on = true) => assert.equal((await setFeatureSwitch(pool, { switch: "photo_library", enabled: on, scope: "trip", trip: tripId, live: true, by: "test" })).ok, true);

describe("the photo-library poller", { skip }, () => {
  before(async () => {
    pool = testPool();
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
      await applyMigrations(client, migrationsDir);
    } finally { client.release(); }
    immich = await startImmichStandIn();
    gateway = await startGateway();
  });
  after(async () => {
    await immich?.close(); await gateway?.close();
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
    } finally { client.release(); await pool.end(); }
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE control_plane.trip_photo_library, control_plane.photo_connections, control_plane.trip_memberships, control_plane.runtime_routes, control_plane.jobs, control_plane.plans, control_plane.feature_switch_settings, control_plane.trips, control_plane.users CASCADE");
    await pool.query("INSERT INTO control_plane.users(id, status, display_name) VALUES ($1, 'active', 'Owner'), ($2, 'active', 'Organizer')", [ids.owner, ids.organizer]);
    immich.reset();
    immich.validKeys.add(LIB_KEY); immich.validKeys.add(OTHER_KEY);
    gateway.claims.length = 0; gateway.claimsByTrip.clear(); gateway.requests.length = 0; gateway.results.length = 0; gateway.resultStatuses.length = 0; gateway.claimStatus = 200;
    tripId = await seedTrip(pool, `colmar-library-${++slugCounter}`, "http://localhost:1");
    await member(tripId, ids.owner, "owner");
    await connect(ids.owner);
    await switchOn();
    immich.hits.length = 0; // the connect's own check is not the poller's
    logs = [];
  });

  // ── AC-12: the happy road ────────────────────────────────────────────────────────────────────────────────────────────
  test("AC-12: an upload job is claimed, the original bytes go into the phase album with the description, and the result carries the library's ids and the new share link", async () => {
    gateway.claims.push(uploadClaim());
    assert.deepEqual(await poll(), { polled: 1, done: 1, skipped: 0, failed: 0 });
    assert.ok(gateway.requests.every((r) => r.apiKey === EXCHANGE), "every call to the gateway carried the control-plane key");
    assert.deepEqual(gateway.requests.map((r) => r.url), [
      `/internal/t/${tripId}/photo-library/claim`, `/internal/t/${tripId}/photo-library/result`, `/internal/t/${tripId}/photo-library/claim`,
    ], "claim, result, and a last claim that finds nothing");
    const [asset] = [...immich.assets.values()];
    assert.ok(asset!.bytes.equals(ORIGINAL), "AC-22: byte for byte");
    assert.equal(asset!.description, "Sunset over the old town\nBy Noa · Colmar · 3 December 2026", "AC-21: the site's text, unchanged");
    assert.equal(asset!.deviceId, "kinerary");
    const [album] = [...immich.albums.values()];
    assert.equal(album!.albumName, "Colmar");
    assert.deepEqual(album!.assetIds, [asset!.id]);
    const [link] = immich.links;
    assert.deepEqual([link!.allowDownload, link!.showMetadata], [false, false], "the #508 rules");
    assert.equal(gateway.results.length, 1);
    const result = gateway.results[0]!;
    assert.deepEqual(Object.keys(result).sort(), ["album_ref", "claim_token", "job_id", "library_ref", "reason", "share_url", "status"], "exactly the contract's closed fields");
    assert.deepEqual({ ...result, claim_token: typeof result.claim_token }, {
      job_id: 1, claim_token: "string", status: "done", library_ref: asset!.id, album_ref: album!.id, share_url: `${PUBLIC_URL}/share/${link!.key}`, reason: null,
    });
  });

  test("AC-12: every upload of a phase reports the phase's one share link (the site keeps the first), and jobs run one at a time in the order handed out", async () => {
    gateway.claims.push(uploadClaim({ id: 1, device_asset_id: asset("p-1") }), uploadClaim({ id: 2, device_asset_id: asset("p-2") }, randomBytes(64)));
    assert.deepEqual(await poll(), { polled: 1, done: 2, skipped: 0, failed: 0 });
    assert.deepEqual(gateway.results.map((r) => [r.job_id, r.status, r.share_url === null]), [[1, "done", false], [2, "done", false]]);
    assert.equal(gateway.results[1]!.share_url, gateway.results[0]!.share_url, "the same link, found not made");
    assert.equal(immich.assets.size, 2);
    assert.equal(immich.links.length, 1);
    // claim, result, claim, result, claim (nothing left): never a claim while a job is out.
    assert.deepEqual(gateway.requests.map((r) => r.url.split("/").pop()), ["claim", "result", "claim", "result", "claim"]);
  });

  test("AC-12: a claim lost mid-way is claimed again and never uploads twice; the library's own duplicate answer is success", async () => {
    gateway.claims.push(uploadClaim({ id: 5, attempt: 1 }));
    await poll();
    const first = gateway.results[0]!;
    gateway.results.length = 0;
    // The site never heard: it hands the same job out again with a new token, a higher attempt.
    gateway.claims.push(uploadClaim({ id: 5, attempt: 2 }));
    assert.deepEqual(await poll(), { polled: 1, done: 1, skipped: 0, failed: 0 });
    assert.equal(immich.assets.size, 1, "one asset, however many claims");
    assert.deepEqual([gateway.results[0]!.status, gateway.results[0]!.library_ref], ["done", first.library_ref]);
    assert.equal(gateway.results[0]!.share_url, first.share_url, "the link already exists and is reported again, so a result lost with it cannot leave the site without one");
    assert.equal(immich.links.length, 1);
    assert.equal([...immich.assets.values()][0]!.description, "Sunset over the old town\nBy Noa · Colmar · 3 December 2026");
  });

  test("a result the site will not take (409 stale claim) is not an error; a result that could not be sent is tried again, and an error is loud", async () => {
    gateway.claims.push(uploadClaim());
    gateway.resultStatuses.push(409);
    assert.deepEqual(await poll(), { polled: 1, done: 1, skipped: 0, failed: 0 });
    assert.ok(logs.some((l) => l.includes("photo_library.report_not_taken")));
    gateway.claims.push(uploadClaim({ id: 2 }));
    gateway.resultStatuses.push(503, 503, 200);
    logs.length = 0;
    await poll();
    assert.equal(gateway.requests.filter((r) => r.url.endsWith("/result")).length, 1 + 3, "three tries for the second");
    assert.equal(gateway.results.length, 1);
    gateway.claims.push(uploadClaim({ id: 3 }));
    gateway.resultStatuses.push(503, 503, 503);
    logs.length = 0;
    const summary = await poll();
    assert.equal(summary.done, 1);
    assert.ok(logs.some((l) => l.includes("photo_library_poll.failed") && l.includes("PHOTO_LIBRARY_REPORT_HTTP_503")), "an unsent result is said");
  });

  // ── P2/P3: update and best jobs, which carry no photo ───────────────────────────────────────────────────────────────
  test("AC-21: an update job rewrites the description of the asset Kinerary uploaded, found in the phase album by its device asset id", async () => {
    gateway.claims.push(uploadClaim());
    await poll();
    gateway.results.length = 0;
    gateway.claims.push(plainClaim("update", { id: 2, description: "A new caption\nBy Noa" }));
    assert.deepEqual(await poll(), { polled: 1, done: 1, skipped: 0, failed: 0 });
    assert.equal([...immich.assets.values()][0]!.description, "A new caption\nBy Noa");
    assert.deepEqual([gateway.results[0]!.status, gateway.results[0]!.library_ref], ["done", [...immich.assets.keys()][0]]);
    assert.equal(immich.assets.size, 1, "an update never uploads");
  });

  test("an update for a photo the library does not hold yet is failed (the site retries), with a fixed reason", async () => {
    gateway.claims.push(plainClaim("update", { id: 9, device_asset_id: asset("never-uploaded") }));
    assert.deepEqual(await poll(), { polled: 1, done: 0, skipped: 0, failed: 1 });
    assert.deepEqual([gateway.results[0]!.status, gateway.results[0]!.reason, gateway.results[0]!.library_ref], ["failed", "asset_not_found", null]);
  });

  test("AC-23: a best job adds the asset to the trip's Best-of album and marks the favourite; a best upload does both in one; a best:false job is skipped without touching the library", async () => {
    gateway.claims.push(uploadClaim({ id: 1, best: true }));
    await poll();
    const assetId = [...immich.assets.keys()][0]!;
    const best = [...immich.albums.values()].find((a) => a.albumName === "Best of Alsace trip")!;
    assert.deepEqual(best.assetIds, [assetId]);
    assert.equal(immich.assets.get(assetId)!.isFavorite, true);

    gateway.claims.push(uploadClaim({ id: 2, device_asset_id: asset("p-2") }, randomBytes(32)));
    await poll();
    const second = [...immich.assets.values()].find((a) => a.deviceAssetId === asset("p-2"))!;
    assert.equal(second.isFavorite, false);
    gateway.claims.push(plainClaim("best", { id: 3, device_asset_id: asset("p-2"), best: true }));
    await poll();
    assert.equal(second.isFavorite, true);
    assert.deepEqual(best.assetIds, [assetId, second.id]);

    gateway.results.length = 0;
    immich.hits.length = 0;
    gateway.claims.push(plainClaim("best", { id: 4, device_asset_id: asset("p-2"), best: false }));
    assert.deepEqual(await poll(), { polled: 1, done: 0, skipped: 1, failed: 0 });
    assert.deepEqual([gateway.results[0]!.status, gateway.results[0]!.reason], ["skipped", "not_best"]);
    assert.deepEqual(immich.hits, [], "nothing was asked of the library, and nothing was taken out of the album (that would be a delete)");
    assert.deepEqual(best.assetIds, [assetId, second.id]);
  });

  test("P1: no request in the whole of a trip's sync is a DELETE, and a person's own asset with the same bytes is added to the album but never described or favourited", async () => {
    const theirs = immich.seedAsset({ bytes: ORIGINAL });
    gateway.claims.push(uploadClaim({ best: true }));
    assert.deepEqual(await poll(), { polled: 1, done: 1, skipped: 0, failed: 0 });
    assert.equal(gateway.results[0]!.library_ref, theirs.id);
    assert.equal(immich.assets.get(theirs.id)!.description, "their words");
    assert.equal(immich.assets.get(theirs.id)!.isFavorite, false);
    assert.ok([...immich.albums.values()].find((a) => a.albumName === "Colmar")!.assetIds.includes(theirs.id));
    assert.ok(immich.hits.length > 5 && immich.hits.every((h) => ["GET", "POST", "PUT"].includes(h.method)), "no DELETE of any kind");
    assert.ok(logs.some((l) => l.includes("photo_library.asset_not_ours")));
  });

  test("a share link the key may not make does not fail the photo: it is in the album, the dashboard is told, and the log says so", async () => {
    immich.override = (method, path) => (path === "/api/shared-links" ? 403 : undefined);
    gateway.claims.push(uploadClaim());
    assert.deepEqual(await poll(), { polled: 1, done: 1, skipped: 0, failed: 0 });
    assert.equal(gateway.results[0]!.share_url, null);
    const row = await connection();
    assert.deepEqual([row.status, row.last_error_code], ["active", "key_lacks_share_permission"]);
    assert.ok(logs.some((l) => l.includes("photo_library.share_link_failed")));
  });

  test("a library with no public https address gives no share link, and says why", async () => {
    await pool.query("UPDATE control_plane.photo_connections SET public_url = NULL WHERE user_id = $1", [ids.owner]);
    gateway.claims.push(uploadClaim());
    await poll();
    assert.deepEqual([gateway.results[0]!.status, gateway.results[0]!.share_url], ["done", null]);
    assert.equal(immich.links.length, 0);
    assert.ok(logs.some((l) => l.includes("photo_library.share_link_unavailable")));
    const row = await connection();
    assert.deepEqual([row.status, row.last_error_code], ["active", "no_public_address"], "the dashboard is told, as it is for a missing permission");
  });

  // ── F1: one album per trip ──────────────────────────────────────────────────────────────────────────────────────────
  test("F1: two trips of one owner with the same album names sync into two albums with two share links and no cross-contents", async () => {
    const second = await seedTrip(pool, `colmar-library-${++slugCounter}`, "http://localhost:1");
    await member(second, ids.owner, "owner");
    assert.equal((await setFeatureSwitch(pool, { switch: "photo_library", enabled: true, scope: "trip", trip: second, live: true, by: "test" })).ok, true);
    gateway.claimsByTrip.set(tripId, [uploadClaim({ id: 1, best: true }, randomBytes(64))]);
    gateway.claimsByTrip.set(second, [{ job: jobOf({ id: 1, device_asset_id: asset("photo-11-abc", second), best: true }), photo: { content_type: "image/jpeg", base64: randomBytes(64).toString("base64") } }]);
    assert.deepEqual(await poll(), { polled: 2, done: 2, skipped: 0, failed: 0 });
    const albums = [...immich.albums.values()];
    assert.equal(albums.filter((a) => a.albumName === "Colmar").length, 2, "two albums of the same visible name");
    assert.equal(albums.filter((a) => a.albumName === "Best of Alsace trip").length, 2, "and two Best-of albums");
    assert.deepEqual(new Set(albums.map((a) => a.description)), new Set([`Created by Kinerary for ${tripId}`, `Created by Kinerary for ${second}`]));
    for (const album of albums) {
      assert.equal(album.assetIds.length, 1);
      assert.equal(immich.assets.get(album.assetIds[0]!)!.deviceAssetId.split(":")[1], album.description.split(" for ")[1], "an album holds only its own trip's photo");
    }
    assert.equal(immich.links.length, 2, "two share links");
    assert.equal(new Set(gateway.results.map((r) => r.share_url)).size, 2);
  });

  // ── F2: a claimed job must be this trip's ────────────────────────────────────────────────────────────────────────────
  test("F2: a job whose device_asset_id is not this trip's is failed device_asset_mismatch, never touches the library, and is logged once without the key", async () => {
    const other = `trip_${randomBytes(8).toString("hex")}`;
    const hashed = `kinerary:${randomBytes(32).toString("hex")}`; // what the site makes of an id over 128 characters: it names no trip
    for (const [n, bad] of [`kinerary:${other}:photo-11-abc`, "photo-11-abc", `kinerary:${tripId}`, `kinerary:${tripId}:`, `${tripId}:photo-11-abc`, `Kinerary:${tripId}:x`, ` kinerary:${tripId}:x`, `kinerary:${tripId.slice(0, -1)}:x`, hashed].entries()) {
      gateway.results.length = 0; logs.length = 0; immich.hits.length = 0;
      gateway.claims.push(uploadClaim({ id: 20 + n, device_asset_id: bad, best: true }));
      assert.deepEqual(await poll(), { polled: 1, done: 0, skipped: 0, failed: 1 }, bad);
      assert.deepEqual(gateway.results.map((r) => [r.job_id, r.status, r.reason, r.library_ref, r.album_ref, r.share_url]), [[20 + n, "failed", "device_asset_mismatch", null, null, null]], bad);
      assert.deepEqual(immich.hits, [], `the library heard nothing for ${bad}`);
      assert.equal(immich.assets.size, 0);
      assert.equal(logs.filter((l) => l.includes("photo_library.device_asset_mismatch")).length, 1, "logged once");
      assert.ok(!logs.join("\n").includes(LIB_KEY));
      assert.ok(!logs.join("\n").includes(other), "the foreign trip's id is not repeated into the log");
      gateway.claims.length = 0;
    }
  });

  test("F2: a mismatch comes before the AC-9 hold, and for an update or a best job too; a job of this trip is untouched by the check", async () => {
    await pool.query("INSERT INTO control_plane.trip_photo_library(trip_id, sync_enabled, updated_at) VALUES ($1, true, now())", [tripId]);
    gateway.claims.push(
      uploadClaim({ id: 1, device_asset_id: asset("p-1", "trip_foreign00000000"), created_at: new Date(Date.now() - 3_600_000).toISOString() }),
      plainClaim("update", { id: 2, device_asset_id: "no-prefix-at-all" }),
    );
    assert.deepEqual(await poll(), { polled: 1, done: 0, skipped: 0, failed: 1 }, "a failure ends the trip's turn");
    assert.deepEqual(gateway.results.map((r) => [r.job_id, r.status, r.reason]), [[1, "failed", "device_asset_mismatch"]]);
    gateway.results.length = 0; gateway.claims.length = 0;
    gateway.claims.push(plainClaim("best", { id: 3, device_asset_id: "no-prefix-at-all", best: true }));
    assert.deepEqual(await poll(), { polled: 1, done: 0, skipped: 0, failed: 1 });
    assert.deepEqual(gateway.results.map((r) => [r.job_id, r.reason]), [[3, "device_asset_mismatch"]]);
    assert.deepEqual(immich.hits, []);
    gateway.results.length = 0;
    gateway.claims.push(uploadClaim({ id: 4, device_asset_id: asset("x".repeat(60)), created_at: new Date(Date.now() + 60_000).toISOString() }));
    assert.deepEqual(await poll(), { polled: 1, done: 1, skipped: 0, failed: 0 });
  });

  // ── AC-14, AC-6: a library that fails ────────────────────────────────────────────────────────────────────────────────
  test("AC-14: an unreachable or failing library is reported failed with a fixed reason, ends the trip's turn, and the photo job is left for the site to retry", async () => {
    immich.override = () => 503;
    gateway.claims.push(uploadClaim({ id: 1 }), uploadClaim({ id: 2, device_asset_id: asset("p-2") }));
    assert.deepEqual(await poll(), { polled: 1, done: 0, skipped: 0, failed: 1 });
    assert.deepEqual([gateway.results[0]!.status, gateway.results[0]!.reason], ["failed", "library_error"]);
    assert.equal(claimsMade(), 1, "the second job was not claimed: nothing is asked ten times in a minute of a library that is down");
    assert.equal((await connection()).status, "active", "a library that is down is not a key that is wrong");
    assert.equal(gateway.claims.length, 1, "the second job is still waiting at the site");
  });

  test("AC-6: a 401 makes the connection needs_reconnect, is reported failed once, and the next tick does not ask for a job at all", async () => {
    immich.override = () => 401;
    gateway.claims.push(uploadClaim());
    assert.deepEqual(await poll(), { polled: 1, done: 0, skipped: 0, failed: 1 });
    assert.deepEqual([gateway.results[0]!.status, gateway.results[0]!.reason], ["failed", "library_needs_reconnect"]);
    const row = await connection();
    assert.deepEqual([row.status, row.last_error_code], ["needs_reconnect", "invalid_key"]);
    gateway.requests.length = 0; immich.hits.length = 0;
    for (let tick = 0; tick < 3; tick++) assert.deepEqual(await poll(), { polled: 0, done: 0, skipped: 0, failed: 0 });
    assert.deepEqual(gateway.requests, [], "no claim: nothing loops on a library that needs the person");
    assert.deepEqual(immich.hits, []);
  });

  test("AC-6: a 403 is needs_reconnect too, naming the permission as the connection test does", async () => {
    immich.override = () => 403;
    gateway.claims.push(uploadClaim());
    await poll();
    const row = await connection();
    assert.deepEqual([row.status, row.last_error_code], ["needs_reconnect", "key_lacks_permission"]);
  });

  test("a reconnect that landed while a job ran is not undone by that job's 401 (the guard is the credential the run used)", async () => {
    let reconnected = false;
    immich.override = async (method, path) => {
      if (path === "/api/albums" && method === "GET" && !reconnected) {
        // Mid-job: the person reconnects with a new key, re-sealing the row, and the old key's answer comes back 401.
        reconnected = true;
        await connect(ids.owner, OTHER_KEY);
        return 401;
      }
      return undefined;
    };
    gateway.claims.push(uploadClaim());
    await poll();
    assert.ok(reconnected);
    assert.deepEqual(gateway.results.map((r) => [r.status, r.reason]), [["failed", "library_needs_reconnect"]]);
    const row = await connection();
    assert.deepEqual([row.status, row.last_error_code], ["active", null], "the new key is not marked wrong by the old key's refusal");
  });

  test("a site that cannot answer a claim is a failed trip with a code, and nothing is sent to the library", async () => {
    gateway.claimStatus = 502;
    assert.deepEqual(await poll(), { polled: 1, done: 0, skipped: 0, failed: 1 });
    assert.ok(logs.some((l) => l.includes("SITE_HTTP_502")));
    assert.deepEqual(immich.hits, []);
  });

  test("an upload claim with no photo, or bytes that are not base64, is reported failed with a code and sends nothing", async () => {
    gateway.claims.push({ job: jobOf({ id: 1 }) });
    await poll();
    gateway.claims.push({ job: jobOf({ id: 2 }), photo: { content_type: "image/jpeg", base64: "!!!!not base64!!!!" } });
    await poll();
    assert.deepEqual(gateway.results.map((r) => [r.job_id, r.status, r.reason]), [[1, "failed", "no_photo"], [2, "failed", "bad_photo"]]);
    assert.equal(immich.assets.size, 0);
  });

  test("the claim shape is the contract's: a malformed job is refused as SITE_BODY_INVALID and nothing is sent", async () => {
    for (const bad of [{ job: { ...jobOf(), claim_token: "short" } }, { job: { ...jobOf(), op: "delete" } }, { job: { ...jobOf(), device_asset_id: "" } }, { nope: true }]) {
      assert.equal(claimSchema.safeParse(bad).success, false, JSON.stringify(bad).slice(0, 60));
    }
    assert.equal(claimSchema.safeParse({ job: null }).success, true);
    assert.equal(claimSchema.safeParse(uploadClaim()).success, true);
    gateway.claims.push({ job: { ...jobOf(), op: "delete" } });
    assert.deepEqual(await poll(), { polled: 1, done: 0, skipped: 0, failed: 1 });
    assert.deepEqual(immich.hits, []);
  });

  test("AC-9: a photo stamped in the very second sync was turned on is copied (the site stamps whole seconds); one from the second before is not", async () => {
    await pool.query("INSERT INTO control_plane.trip_photo_library(trip_id, sync_enabled, updated_at) VALUES ($1, true, '2099-01-01T10:00:35.700Z')", [tripId]);
    // The connection is older than that; the later of the two dates is the setting's.
    await pool.query("UPDATE control_plane.photo_connections SET created_at = '2098-01-01T00:00:00Z' WHERE user_id = (SELECT user_id FROM control_plane.trip_memberships WHERE trip_id = $1 AND role = 'owner' LIMIT 1)", [tripId]);
    gateway.claims.push(
      uploadClaim({ id: 1, device_asset_id: asset("second-before"), created_at: "2099-01-01T10:00:34.000Z" }),
      uploadClaim({ id: 2, device_asset_id: asset("same-second"), created_at: "2099-01-01T10:00:35.000Z" }, randomBytes(64)),
    );
    await poll();
    assert.deepEqual(gateway.results.map((r) => [r.job_id, r.status, r.reason]), [[1, "skipped", "before_sync_on"], [2, "done", null]]);
  });

  // ── who is asked, and when ───────────────────────────────────────────────────────────────────────────────────────────
  test("AC-9: sync_enabled off means no claim and no call to the library; on again (or never set) it syncs again", async () => {
    gateway.claims.push(uploadClaim());
    await pool.query("INSERT INTO control_plane.trip_photo_library(trip_id, sync_enabled) VALUES ($1, false)", [tripId]);
    assert.deepEqual(await poll(), { polled: 0, done: 0, skipped: 0, failed: 0 });
    assert.deepEqual(gateway.requests, []);
    assert.deepEqual(immich.hits, []);
    await pool.query("UPDATE control_plane.trip_photo_library SET sync_enabled = true WHERE trip_id = $1", [tripId]);
    assert.deepEqual(await poll(), { polled: 1, done: 1, skipped: 0, failed: 0 });
  });

  test("AC-9: a job queued before sync was turned on (or before the library was connected) is skipped, never copied; a later one syncs; one with no created_at is never held back", async () => {
    const day = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
    // Organizer turned copying off, then on again just now: photos saved while it was off must not appear later.
    await pool.query("INSERT INTO control_plane.trip_photo_library(trip_id, sync_enabled, updated_at) VALUES ($1, true, now())", [tripId]);
    gateway.claims.push(
      uploadClaim({ id: 1, device_asset_id: asset("old"), created_at: day(-3_600_000) }),
      uploadClaim({ id: 2, device_asset_id: asset("new"), created_at: day(+60_000) }, randomBytes(64)),
      uploadClaim({ id: 3, device_asset_id: asset("undated") }, randomBytes(64)),
    );
    assert.deepEqual(await poll(), { polled: 1, done: 2, skipped: 1, failed: 0 });
    assert.deepEqual(gateway.results.map((r) => [r.job_id, r.status, r.reason]), [[1, "skipped", "before_sync_on"], [2, "done", null], [3, "done", null]]);
    assert.deepEqual([...immich.assets.values()].map((a) => a.deviceAssetId).sort(), [asset("new"), asset("undated")], "the old photo never reached the library");
  });

  test("a site that predates the road answers 404 on claim: that is no jobs, said once in the log, not a failure", async () => {
    gateway.claimStatus = 404;
    assert.deepEqual(await poll(), { polled: 1, done: 0, skipped: 0, failed: 0 });
    assert.ok(logs.some((l) => l.includes("photo_library_poll.site_has_no_road")));
    assert.deepEqual(immich.hits, []);
  });

  test("AC-8: with the switch off (or never set) the control plane touches nothing for the trip", async () => {
    gateway.claims.push(uploadClaim());
    await switchOn(false);
    assert.deepEqual(await poll(), { polled: 0, done: 0, skipped: 0, failed: 0 });
    await pool.query("TRUNCATE control_plane.feature_switch_settings");
    assert.deepEqual(await poll(), { polled: 0, done: 0, skipped: 0, failed: 0 });
    assert.deepEqual(gateway.requests, []);
    assert.deepEqual(immich.hits, []);
    // An error reading the switch is off, and is said.
    assert.deepEqual(await poll({ switchOn: async () => { throw new Error("db down"); } }), { polled: 0, done: 0, skipped: 0, failed: 0 });
    assert.ok(logs.some((l) => l.includes("feature_switch.read_failed")));
  });

  test("AC-7: no library (no connection, one that needs reconnecting, one that is not the default) gives no claim and no call", async () => {
    gateway.claims.push(uploadClaim());
    await pool.query("UPDATE control_plane.photo_connections SET status = 'needs_reconnect' WHERE user_id = $1", [ids.owner]);
    assert.equal((await poll()).polled, 0);
    await pool.query("UPDATE control_plane.photo_connections SET status = 'active', is_default = false WHERE user_id = $1", [ids.owner]);
    assert.equal((await poll()).polled, 0);
    await pool.query("DELETE FROM control_plane.photo_connections WHERE user_id = $1", [ids.owner]);
    assert.equal((await poll()).polled, 0);
    assert.deepEqual(gateway.requests, []);
    assert.deepEqual(immich.hits, []);
  });

  test("L1: a trip uses its OWNER's library, never a co-organizer's: an organizer's connection syncs nothing for a trip whose owner has none", async () => {
    await pool.query("DELETE FROM control_plane.photo_connections WHERE user_id = $1", [ids.owner]);
    await member(tripId, ids.organizer, "organizer");
    await connect(ids.organizer, OTHER_KEY);
    immich.hits.length = 0;
    gateway.claims.push(uploadClaim());
    assert.equal((await poll()).polled, 0);
    assert.deepEqual(gateway.requests, []);
    assert.deepEqual(immich.hits, []);
  });

  test("a trip with no ready route, or a retired one, is not asked", async () => {
    gateway.claims.push(uploadClaim());
    await pool.query("UPDATE control_plane.runtime_routes SET state = 'pending' WHERE trip_id = $1", [tripId]);
    assert.equal((await poll()).polled, 0);
    await pool.query("UPDATE control_plane.runtime_routes SET state = 'ready' WHERE trip_id = $1", [tripId]);
    await pool.query("UPDATE control_plane.trips SET slug = 'retired-' || slug WHERE id = $1", [tripId]);
    assert.equal((await poll()).polled, 0);
    assert.deepEqual(gateway.requests, []);
  });

  test("the credential key: one that does not resolve claims nothing and says so loudly; a credential sealed under another key needs reconnect and is not retried", async () => {
    gateway.claims.push(uploadClaim());
    logs.length = 0;
    assert.deepEqual(await poll({ settings: settings({ resolveSecret: async () => { throw new Error("no such secret"); } }) }), { polled: 0, done: 0, skipped: 0, failed: 0 });
    assert.ok(logs.some((l) => l.includes("photo_library_poll.key_unavailable")));
    assert.deepEqual(gateway.requests, []);
    // A different (valid) key: the stored credential cannot be opened.
    const other = randomBytes(32).toString("base64");
    assert.deepEqual(await poll({ settings: settings({ resolveSecret: async () => other }) }), { polled: 0, done: 0, skipped: 0, failed: 0 });
    const row = await connection();
    assert.deepEqual([row.status, row.last_error_code], ["needs_reconnect", "credential_key_rotated"]);
    assert.deepEqual(gateway.requests, [], "no claim was spent on a credential that could not be opened");
    assert.deepEqual(immich.hits, []);
  });

  // ── AC-3: the key is nowhere ─────────────────────────────────────────────────────────────────────────────────────────
  test("AC-3: the library's key (in the clear, base64, hex, url-encoded) is in no log line, no result sent to the site and no request to the gateway, whatever the library answers", async () => {
    // The stand-in echoes the key into every answer and error: any text passed on would leak it.
    const forms = (secret: string) => [secret, encodeURIComponent(secret), Buffer.from(secret).toString("base64"), Buffer.from(secret).toString("base64url"), Buffer.from(secret).toString("hex")];
    gateway.claims.push(uploadClaim({ id: 1 }));
    await poll();                                              // a success
    immich.override = () => 500;
    gateway.claims.push(uploadClaim({ id: 2, device_asset_id: asset("p-2") }, randomBytes(16)));
    await poll();                                              // a failure carrying the key in the library's text
    immich.override = () => 401;
    gateway.claims.push(uploadClaim({ id: 3, device_asset_id: asset("p-3") }, randomBytes(16)));
    await poll();                                              // a revoked key
    const row = await connection();
    const scanned = [logs.join("\n"), JSON.stringify(gateway.results), gateway.requests.map((r) => `${r.url} ${r.body}`).join("\n"), JSON.stringify({ ...row, credential_ct: undefined })].join("\n");
    assert.ok(logs.length > 4 && gateway.results.length === 3 && immich.hits.some((h) => h.key === LIB_KEY), "there was something to scan, and the library did receive the key in its header");
    for (const secret of [LIB_KEY, OTHER_KEY]) for (const form of forms(secret)) assert.ok(!scanned.includes(form), `a key form leaked: ${form.slice(0, 14)}...`);
    assert.ok(!scanned.includes(String(row.credential_ct)), "nor the stored ciphertext");
    for (const result of gateway.results) assert.ok(result.reason === null || /^[a-z0-9_]{1,64}$/.test(String(result.reason)), "a reason is a code, never the library's text");
  });

  test("startPhotoLibraryPoller runs a tick and stops when told", async () => {
    gateway.claims.push(uploadClaim());
    const stop = startPhotoLibraryPoller(deps(), 20);
    try {
      for (let i = 0; i < 100 && gateway.results.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(gateway.results.length, 1);
    } finally { stop(); }
  });
});
