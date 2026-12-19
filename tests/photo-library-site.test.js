/**
 * photo-library-site.test.js — the trip site's half of "a photo library per user" (#699 S2,
 * docs/specs/sprint-9/699-user-photo-library.md): AC-8, 11, 13, 15, 20, 21, 22, 23, 24 and the contract with the control plane
 * (docs/specs/sprint-9/699-user-photo-library.md "Contracts"; the claim/result JSON the poller reads).
 *
 * The REAL trip server over HTTP, with a stand-in Immich that COUNTS every request (the site's own IMMICH_* path must not touch it
 * once the switch is on, and must touch it exactly as before while the switch is off). The control plane's half is
 * control-plane/api/test/photo-library-poller.test.ts.
 *
 * The switch `photo_library` is registered in shared/feature-switches.js by the control-plane half of S2. This file turns it on
 * for the trip through the real `features` block; where the registry in THIS tree does not hold the name yet, a preload (written
 * to a temp directory, a no-op once the real entry exists) adds it for the child process only. The first test asserts the switch
 * is really on, so a dead stub cannot make every "off" test pass vacuously.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import http from 'node:http';
import crypto from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startTestServer, stopTestServer, api, loginAsAlice, testDataDir } from './helpers/server.js';
import { freePort } from './helpers/port-guard.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const Database = require('../server/node_modules/better-sqlite3');

const APIKEY = 'test-hermes-key';
const EXCHANGE_KEY = 'test-photo-library-exchange-key';
const TRIP_ID = 'trip_photolibrary01';
const LEGACY_KEY = 'legacy-immich-key-do-not-leak';
const INTERNAL = '/api/internal/control-plane/photo-library';
const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64');
// A photo with bytes that a re-encoder would change: AC-22 compares the whole file.
const ORIGINAL = Buffer.concat([JPEG, crypto.randomBytes(6000)]);

// ── the preload that registers the switch when this tree's registry lacks it ──────────────────────────────────────────────
const stubDir = mkdtempSync(join(tmpdir(), 'photo-library-stub-'));
const stubFile = join(stubDir, 'register-switch.cjs');
writeFileSync(stubFile, `
const registry = require(${JSON.stringify(join(HERE, '..', 'shared', 'feature-switches.js'))});
if (!registry.findSwitch('photo_library')) {
  const entry = Object.freeze({ name: 'photo_library', summary: 'test stand-in', surfaces: Object.freeze(['site']), memberVisible: false });
  const real = registry.findSwitch;
  registry.findSwitch = (name) => (name === 'photo_library' ? entry : real(name));
  registry.isRegisteredSwitch = (name) => registry.findSwitch(name) !== null;
}
`);

// ── a stand-in Immich that counts ─────────────────────────────────────────────────────────────────────────────────────────
function standInImmich() {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push(`${req.method} ${req.url}`);
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET' && req.url.startsWith('/api/albums')) return res.end('[]');
      if (req.method === 'POST' && req.url === '/api/albums') return res.end(JSON.stringify({ id: 'legacy-album' }));
      if (req.method === 'POST' && req.url === '/api/assets') return res.end(JSON.stringify({ id: 'legacy-asset', status: 'created' }));
      if (req.method === 'GET' && req.url.startsWith('/api/shared-links')) return res.end('[]');
      if (req.method === 'POST' && req.url === '/api/shared-links') return res.end(JSON.stringify({ key: 'legacy-share-key' }));
      res.end('{}');
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}` })));
}

const settle = (ms = 400) => new Promise((resolve) => setTimeout(resolve, ms));
let base;
let db;
let immich;
let alice;
let bob;
let healthOn; // the anonymous health answer with the switch on: the switch-off run must equal it
const login = async (username) => (await (await api('/api/auth/login', { method: 'POST', body: { username, password: '1234' } })).json()).token;

// Each upload has its own bytes unless a test passes them: the same image is one photo in the album, whoever sends it.
async function upload({ caption = '', phase = 'ny', bytes = Buffer.concat([ORIGINAL, crypto.randomBytes(8)]), name = 'beach.jpg', token = bob } = {}) {
  const form = new FormData();
  form.append('photo', new Blob([bytes], { type: 'image/jpeg' }), name);
  form.append('phase', phase);
  if (caption) form.append('caption', caption);
  const res = await api('/api/photos/upload', { method: 'POST', body: form, token });
  return { res, body: res.status === 200 ? await res.clone().json() : null };
}
// The exchange key's routes: the trip id rides in the body, as the gateway builds it.
const internal = (path, { key = EXCHANGE_KEY, trip = TRIP_ID, body = {} } = {}) => fetch(`${base}${INTERNAL}${path}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(key ? { 'x-api-key': key } : {}) },
  body: JSON.stringify({ ...(trip ? { tripId: trip } : {}), ...body }),
});
const claim = async () => (await internal('/claim')).json();
const result = (claimed, status, extra = {}) => internal('/result', { body: { job_id: claimed.job.id, claim_token: claimed.job.claim_token, status, library_ref: null, album_ref: null, share_url: null, reason: null, ...extra } });
const jobs = () => db.prepare('SELECT * FROM photo_library_jobs ORDER BY id').all();
const jobsFor = (photoId) => db.prepare('SELECT * FROM photo_library_jobs WHERE photo_id = ? ORDER BY id').all(photoId);
const finishAll = async () => { for (let i = 0; i < 50; i += 1) { const c = await claim(); if (!c.job) return; await result(c, 'done', { library_ref: `a${i}` }); } };

async function boot(features) {
  immich = await standInImmich();
  const manifestDir = mkdtempSync(join(tmpdir(), 'photo-library-id-'));
  const manifest = join(manifestDir, 'identity.json');
  writeFileSync(manifest, JSON.stringify({ version: 1, tripId: TRIP_ID, owner: { userId: 'user_photolib0001', username: 'alice' } }));
  const port = await freePort();
  base = `http://localhost:${port}`;
  await startTestServer(
    {
      HOST: '127.0.0.1', PORT: port, CONTROL_PLANE_EXCHANGE_KEY: EXCHANGE_KEY, CONTROL_PLANE_IDENTITY_FILE: manifest,
      IMMICH_URL: immich.url, IMMICH_API_KEY: LEGACY_KEY, NODE_OPTIONS: `--require=${stubFile}`,
    },
    { configure: (config) => { config.features = features; } },
  );
  alice = await loginAsAlice();
  bob = await login('bob');
  db = new Database(join(testDataDir(), 'trip.db'));
  return manifestDir;
}

describe('the switch on: photos go to the control plane, never to the site\'s own Immich', () => {
  let manifestDir;
  before(async () => { manifestDir = await boot({ photo_library: true, chat_photos_to_album: true, trip_moments_capture: true }); });
  after(() => { db?.close(); immich?.server.close(); stopTestServer(); rmSync(manifestDir, { recursive: true, force: true }); });

  let first;
  test('the switch is really on, and the unauthenticated health route says nothing of it (boundary review F3)', async () => {
    const health = await (await api('/api/health')).json();
    healthOn = health;
    assert.equal(health.immich, true, 'the legacy value, whatever the switch: the site has a key configured');
    assert.equal('photo_library' in health, false, 'no switch state on an unauthenticated route');
    assert.doesNotMatch(JSON.stringify(health), /photo_library|control_plane|album_link/);
    assert.doesNotMatch(JSON.stringify(health), new RegExp(LEGACY_KEY));
    assert.doesNotMatch(JSON.stringify(health), /127\.0\.0\.1/, 'no address of any library on an unauthenticated route');
    // What the album button needs comes from a member-only route.
    assert.equal((await api('/api/photo-album/capabilities')).status, 401, 'anonymous: nothing');
    const status = await api('/api/photo-album/capabilities', { token: bob });
    assert.equal(status.status, 200);
    const capabilities = await status.json();
    assert.deepEqual(capabilities, { album: false, upload: false }, 'capabilities, never the switch: no link yet, and no upload to make');
    console.log(`EVIDENCE GET /api/photo-album/capabilities (switch on, anonymous / member) -> 401 / 200 ${JSON.stringify(capabilities)}`);
    console.log(`EVIDENCE GET /api/health (switch on, anonymous) -> ${JSON.stringify(health)}`);
  });

  test('AC-11 + AC-8: a member upload writes the photo and ONE upload job together, and the site\'s own Immich is not called', async () => {
    const { res, body } = await upload({ caption: 'Sunset on the pier' });
    assert.equal(res.status, 200);
    first = body.photo;
    const rows = jobsFor(first.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].op, 'upload');
    assert.equal(rows[0].status, 'pending');
    assert.equal(rows[0].phase_id, 'ny');
    await settle();
    assert.deepEqual(immich.seen, [], 'one upload, never two: the site\'s own road did not run');
    assert.equal(db.prepare('SELECT immich_id FROM photos WHERE id = ?').get(first.id).immich_id, null);
  });

  test('AC-11: if the job cannot be written, the photo is not written either (one transaction)', async () => {
    const before = db.prepare('SELECT COUNT(*) AS n FROM photos').get().n;
    db.exec("CREATE TRIGGER refuse_job BEFORE INSERT ON photo_library_jobs BEGIN SELECT RAISE(ABORT, 'no job'); END");
    try {
      const { res } = await upload({ caption: 'never saved' });
      assert.equal(res.status, 500);
      assert.deepEqual(await res.json(), { error: 'save_failed' });
    } finally { db.exec('DROP TRIGGER refuse_job'); }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM photos').get().n, before, 'no photo row without its job');
  });

  test('the claim: the contract\'s fields, the stored ORIGINAL bytes (AC-22), and the story written by the site (AC-21)', async () => {
    const claimed = await claim();
    const { job, photo } = claimed;
    assert.deepEqual(Object.keys(job).sort(), ['album_name', 'attempt', 'best', 'best_album_name', 'claim_token', 'created_at', 'description', 'device_asset_id', 'filename', 'id', 'op', 'photo_id', 'taken_at']);
    assert.equal(job.op, 'upload');
    assert.equal(job.attempt, 1);
    assert.match(job.claim_token, /^[0-9a-f]{24}$/);
    assert.match(job.created_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/); // AC-9: the control plane compares it with when sync was turned on
    assert.ok(Number.isInteger(job.photo_id) && job.photo_id >= 1, 'photo_id is an integer the site owns');
    assert.equal(job.device_asset_id, `kinerary:${TRIP_ID}:${first.id}`);
    assert.match(job.album_name, /ניו יורק/, 'the album is named as the site names it today (sectionName)');
    assert.match(job.best_album_name, /^Best of /);
    assert.equal(job.filename, 'beach.jpg');
    assert.equal(job.best, false);
    assert.equal(new Date(job.taken_at).toISOString(), job.taken_at);
    assert.match(job.description, /^Sunset on the pier\nPhoto by Bob · New York · \d{1,2} [A-Z][a-z]+ \d{4}$/);
    assert.ok(job.description.length <= 4000 && job.album_name.length <= 200);
    assert.equal(photo.content_type, 'image/jpeg');
    assert.ok(Buffer.from(photo.base64, 'base64').subarray(0, ORIGINAL.length).equals(ORIGINAL), 'byte for byte what was uploaded (the helper adds a few bytes after the picture so no two uploads are the same image)');
    assert.doesNotMatch(JSON.stringify(claimed), new RegExp(LEGACY_KEY));
    assert.equal(claimed.job.id, jobsFor(first.id)[0].id);
    first.job = job;
  });

  test('one job is out at a time: a second claim while one is out hands out nothing', async () => {
    assert.deepEqual(await claim(), { job: null });
  });

  test('the result: a wrong token, an unknown job and a bad shape change nothing', async () => {
    const wrong = await internal('/result', { body: { job_id: first.job.id, claim_token: 'f'.repeat(24), status: 'done' } });
    assert.equal(wrong.status, 409);
    assert.deepEqual(await wrong.json(), { error: 'STALE_CLAIM' });
    const unknown = await internal('/result', { body: { job_id: 99999, claim_token: first.job.claim_token, status: 'done' } });
    assert.equal(unknown.status, 409);
    for (const bad of [{ status: 'done', job_id: 'x' }, { status: 'weird', job_id: first.job.id }, { status: 'done', job_id: first.job.id, claim_token: 'short' },
      { status: 'done', job_id: first.job.id, claim_token: first.job.claim_token, share_url: 'http://plain.example/x' },
      { status: 'done', job_id: first.job.id, claim_token: first.job.claim_token, share_url: 'javascript:alert(1)' },
      { status: 'failed', job_id: first.job.id, claim_token: first.job.claim_token, reason: 'The library said: <b>no</b>' },
      { status: 'done', job_id: first.job.id, claim_token: first.job.claim_token, library_ref: 'x'.repeat(129) }]) {
      assert.equal((await internal('/result', { body: bad })).status, 400, JSON.stringify(bad).slice(0, 80));
    }
    assert.equal(jobsFor(first.id)[0].status, 'sending');
  });

  test('AC-15: before any link is stored, the album route says none exists and calls no library', async () => {
    const res = await api('/api/album-share/ny', { token: bob });
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'no_album_link' });
    assert.deepEqual(immich.seen, []);
  });

  test('the result `done` is recorded with the library\'s ids; AC-15: the stored link is served with no call to any library', async () => {
    const shareUrl = 'https://photos.example.org/share/abc123';
    const done = await result({ job: first.job }, 'done', { library_ref: 'asset-1', album_ref: 'album-ny', share_url: shareUrl });
    assert.equal(done.status, 200);
    assert.deepEqual(await done.json(), { ok: true });
    assert.equal((await result({ job: first.job }, 'done', { library_ref: 'asset-1' })).status, 200, 'said twice is fine');
    assert.equal((await result({ job: first.job }, 'failed')).status, 409, 'a different word for a finished job is not');
    const row = jobsFor(first.id)[0];
    assert.equal(row.status, 'done');
    assert.equal(row.library_ref, 'asset-1');
    assert.deepEqual(db.prepare('SELECT phase_id, album_ref, share_url FROM photo_library_albums').all(), [{ phase_id: 'ny', album_ref: 'album-ny', share_url: shareUrl }]);
    const link = await api('/api/album-share/ny', { token: bob });
    assert.equal(link.status, 200);
    assert.deepEqual(await link.json(), { url: shareUrl });
    assert.equal((await api('/api/album-share/colorado', { token: bob })).status, 404, 'another phase has no link');
    assert.equal((await api('/api/album-share/constructor', { token: bob })).status, 404, 'a prototype name is a phase nobody has');
    assert.equal((await api('/api/album-share/ny')).status, 401);
    assert.deepEqual(immich.seen, [], 'AC-15: no call to any library');
    assert.deepEqual(await (await api('/api/health')).json(), healthOn, 'a stored share link changes nothing on the unauthenticated health route');
    assert.deepEqual(await (await api('/api/photo-album/capabilities', { token: bob })).json(), { album: true, upload: false });
  });

  test('AC-21: a DRAFT moment never reaches the description; once published, its caption and body do', async () => {
    const make = await api('/api/moments', { method: 'POST', token: bob, body: { caption: 'Secret surprise', body: 'Do not tell Eve', photo_ids: [first.id], visibility: 'draft' } });
    assert.equal(make.status, 201);
    const moment = await make.json();
    // A draft is no part of any description, so it queues nothing at all (no no-op job ahead of real uploads).
    assert.deepEqual(await claim(), { job: null });
    assert.equal(jobsFor(first.id).filter((j) => j.op === 'update').length, 0);
    const draftEdit = await api(`/api/moments/${moment.id}`, { method: 'PATCH', token: bob, body: { body: 'Still secret' } });
    assert.equal(draftEdit.status, 200);
    assert.equal(jobsFor(first.id).filter((j) => j.op === 'update').length, 0, 'editing a draft queues nothing');

    assert.equal((await api(`/api/moments/${moment.id}`, { method: 'PATCH', token: bob, body: { visibility: 'published' } })).status, 200);
    const published = await claim();
    assert.equal(published.job.op, 'update');
    assert.equal(published.job.device_asset_id, first.job.device_asset_id, 'the same identity for every job of a photo');
    assert.equal(published.job.photo_id, first.job.photo_id);
    assert.match(published.job.description, /Moment: Secret surprise\nStill secret\nPhoto by Bob/);
    await result(published, 'done');

    // Editing the published moment rewrites it; unpublishing takes it out again; deleting too.
    await api(`/api/moments/${moment.id}`, { method: 'PATCH', token: bob, body: { body: 'Edited words' } });
    const edited = await claim();
    assert.match(edited.job.description, /Edited words/);
    await result(edited, 'done');
    await api(`/api/moments/${moment.id}`, { method: 'DELETE', token: bob });
    const gone = await claim();
    assert.equal(gone.job.op, 'update');
    assert.doesNotMatch(gone.job.description, /Edited words|Secret surprise/);
    await result(gone, 'done');
  });

  test('a description never carries a key this process holds, nor a control character', async () => {
    const { body } = await upload({ caption: `line\u0007 with ${EXCHANGE_KEY} and\r\nsecond ${APIKEY}` , phase: 'colorado' });
    const claimed = await claim();
    assert.equal(claimed.job.op, 'upload');
    assert.doesNotMatch(claimed.job.description, new RegExp(`${EXCHANGE_KEY}|${APIKEY}`));
    assert.doesNotMatch(claimed.job.description, /[\u0000-\u0009\u000b-\u001f]/);
    assert.match(claimed.job.description, /Colorado|Photo by Bob/);
    await result(claimed, 'done', { library_ref: 'asset-2' });
    assert.ok(body.photo.id);
  });

  test('AC-23: a person\'s best mark: organizer or agent only; the job carries the mark; marking twice or unmarking behaves', async () => {
    assert.equal((await api(`/api/photos/${first.id}/best`, { method: 'PUT', token: bob, body: { best: true } })).status, 403);
    assert.equal((await api(`/api/photos/${first.id}/best`, { method: 'PUT', token: alice, body: { best: 'yes' } })).status, 400);
    assert.equal((await api('/api/photos/nope/best', { method: 'PUT', token: alice, body: { best: true } })).status, 404);
    assert.equal(jobsFor(first.id).filter((j) => j.op === 'best').length, 0, 'refusals queue nothing');
    const mark = await api(`/api/photos/${first.id}/best`, { method: 'PUT', token: alice, body: { best: true } });
    assert.deepEqual(await mark.json(), { ok: true, best: true });
    await api(`/api/photos/${first.id}/best`, { method: 'PUT', token: alice, body: { best: true } });
    assert.equal(jobsFor(first.id).filter((j) => j.op === 'best').length, 1, 'no change, no second job');
    const row = db.prepare('SELECT best, best_by, best_at FROM photos WHERE id = ?').get(first.id);
    assert.equal(row.best, 1);
    assert.equal(row.best_by, 'alice');
    assert.ok(row.best_at);
    const claimed = await claim();
    assert.equal(claimed.job.op, 'best');
    assert.equal(claimed.job.best, true);
    assert.equal(claimed.photo, undefined);
    await result(claimed, 'done');
    const listed = (await (await api('/api/photos', { token: bob })).json()).find((p) => p.id === first.id);
    assert.equal(listed.best, true);

    await api(`/api/photos/${first.id}/best`, { method: 'PUT', token: alice, body: { best: false } });
    const off = await claim();
    assert.equal(off.job.op, 'best');
    assert.equal(off.job.best, false);
    await result(off, 'done');
    assert.equal(db.prepare('SELECT best, best_by FROM photos WHERE id = ?').get(first.id).best_by, null);
  });

  test('P1 / AC-13: deleting a photo records removed_from_trip, asks for no delete anywhere, and never calls the site\'s own Immich', async () => {
    const { body } = await upload({ caption: 'to be deleted' });
    const id = body.photo.id;
    const claimed = await claim();
    await result(claimed, 'done', { library_ref: 'asset-del' });
    assert.equal((await api(`/api/photos/${id}`, { method: 'DELETE', token: bob })).status, 200);
    const rows = jobsFor(id);
    assert.ok(rows.length >= 1);
    assert.ok(rows.every((r) => r.removed_from_trip === 1), 'every job row of the photo says it left the trip');
    assert.deepEqual([...new Set(rows.map((r) => r.op))].filter((op) => !['upload', 'update', 'best'].includes(op)), [], 'no delete op exists');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM photos WHERE id = ?').get(id).n, 0);
    assert.deepEqual(immich.seen, [], 'no DELETE to any library');
    assert.deepEqual(await claim(), { job: null }, 'nothing is queued for a deleted photo');
  });

  test('a photo deleted before it was sent is skipped as removed_from_trip, not uploaded', async () => {
    const { body } = await upload({ caption: 'quick regret' });
    await api(`/api/photos/${body.photo.id}`, { method: 'DELETE', token: bob });
    assert.deepEqual(await claim(), { job: null });
    const row = jobsFor(body.photo.id)[0];
    assert.equal(row.status, 'skipped');
    assert.equal(row.detail, 'removed_from_trip');
    assert.equal(row.removed_from_trip, 1);
  });

  test('a photo over 20 MiB is recorded failed `too_large` and never handed out; the next one is', async () => {
    const big = await upload({ bytes: Buffer.alloc(20 * 1024 * 1024 + 1, 7), name: 'huge.jpg' });
    assert.equal(big.res.status, 200);
    const small = await upload({ caption: 'after the big one' });
    const claimed = await claim();
    assert.equal(claimed.job.photo_id, jobsFor(small.body.photo.id)[0].photo_seq);
    assert.equal(claimed.job.device_asset_id, `kinerary:${TRIP_ID}:${small.body.photo.id}`);
    const row = jobsFor(big.body.photo.id)[0];
    assert.equal(row.status, 'failed');
    assert.equal(row.detail, 'too_large');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM photos WHERE id = ?').get(big.body.photo.id).n, 1, 'the photo stays on the site');
    await result(claimed, 'done', { library_ref: 'asset-small' });
    // A follow-up for a photo whose upload never reached the library is resolved on the site, never handed out.
    await api(`/api/photos/${big.body.photo.id}/best`, { method: 'PUT', token: alice, body: { best: true } });
    assert.equal(jobsFor(big.body.photo.id).filter((j) => j.op === 'best').length, 0, 'no orphan follow-up');
  });

  test('a failed attempt waits and comes again, a lost claim is handed out again after 10 minutes, and three attempts end it', async () => {
    const { body } = await upload({ caption: 'flaky library' });
    const id = body.photo.id;
    const one = await claim();
    assert.equal(one.job.attempt, 1);
    assert.equal((await result(one, 'failed', { reason: 'library_down' })).status, 200);
    assert.equal(jobsFor(id)[0].status, 'pending');
    assert.deepEqual(await claim(), { job: null }, 'it waits before it is tried again');
    db.prepare("UPDATE photo_library_jobs SET retry_after = datetime('now', '-1 minute') WHERE photo_id = ?").run(id);
    const two = await claim();
    assert.equal(two.job.attempt, 2);
    assert.notEqual(two.job.claim_token, one.job.claim_token);
    assert.equal((await result(one, 'done')).status, 409, 'the first claim\'s answer is stale now');
    // Its answer is lost.
    db.prepare("UPDATE photo_library_jobs SET claimed_at = datetime('now', '-11 minutes') WHERE photo_id = ?").run(id);
    const three = await claim();
    assert.equal(three.job.id, one.job.id);
    assert.equal(three.job.attempt, 3);
    assert.equal((await result(two, 'done')).status, 409);
    db.prepare("UPDATE photo_library_jobs SET claimed_at = datetime('now', '-11 minutes') WHERE photo_id = ?").run(id);
    assert.deepEqual(await claim(), { job: null });
    const row = jobsFor(id)[0];
    assert.equal(row.status, 'failed');
    assert.equal(row.detail, 'no_result');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM photos WHERE id = ?').get(id).n, 1);
  });

  test('a photo saved from the trip\'s group (the relay) gets its one job too, and a retry of the same message adds none', async () => {
    await finishAll();
    const send = (messageKey) => fetch(`${base}/api/internal/control-plane/photos`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': EXCHANGE_KEY },
      body: JSON.stringify({ tripId: TRIP_ID, sender: null, messageKey, mode: 'auto', sentAt: new Date().toISOString(), data: JPEG.toString('base64') }),
    });
    const saved = await (await send('-100:77')).json();
    assert.equal(saved.ok, true);
    assert.equal(saved.duplicate, false);
    assert.equal(jobsFor(saved.photo.id).length, 1);
    assert.equal(jobsFor(saved.photo.id)[0].op, 'upload');
    const again = await (await send('-100:77')).json();
    assert.equal(again.duplicate, true);
    assert.equal(jobsFor(saved.photo.id).length, 1);
    const claimed = await claim();
    assert.equal(claimed.job.op, 'upload');
    assert.match(claimed.job.description, /Photo by a guest/);
    // A guest is nobody who chose to share where their photos were taken, so even the library gets the picture without any position: the
    // lossless cut leaves every pixel byte and closes the stub (it had no end marker) properly.
    assert.ok(Buffer.from(claimed.photo.base64, 'base64').equals(Buffer.concat([JPEG, Buffer.from([0xff, 0xd9])])));
    await result(claimed, 'done', { library_ref: 'chat-asset' });
    assert.deepEqual(immich.seen, [], 'the group\'s photo did not go to the site\'s own Immich either');
  });

  test('AC-24: an ordered album (day, then the trip\'s phase order, then time) with captions and published moments, from the site alone', async () => {
    const { body: a } = await upload({ caption: 'colorado one', phase: 'colorado' });
    const { body: b } = await upload({ caption: 'ny one', phase: 'ny' });
    // Same day for all three: the phase order of the trip decides (ny before colorado).
    db.prepare("UPDATE photos SET uploaded_at = '2027-03-12T10:00:00.000Z' WHERE id IN (?, ?)").run(a.photo.id, b.photo.id);
    db.prepare("UPDATE photos SET uploaded_at = '2027-03-11T10:00:00.000Z' WHERE caption = 'Sunset on the pier'").run();
    await api('/api/moments', { method: 'POST', token: bob, body: { caption: 'Pier day', body: 'Warm light', photo_ids: [b.photo.id], visibility: 'published' } });
    await api('/api/moments', { method: 'POST', token: bob, body: { caption: 'Hidden draft', body: 'secret', photo_ids: [a.photo.id], visibility: 'draft' } });
    assert.equal((await api('/api/photo-album')).status, 401, 'members only');
    const album = await (await api('/api/photo-album', { token: bob })).json();
    const pick = (caption) => album.photos.findIndex((p) => p.caption === caption);
    assert.ok(pick('Sunset on the pier') < pick('ny one'), 'the earlier day first');
    assert.ok(pick('ny one') < pick('colorado one'), 'same day: the trip\'s own phase order');
    const ny = album.photos[pick('ny one')];
    assert.deepEqual(ny.moment, { caption: 'Pier day', body: 'Warm light' });
    assert.equal(ny.place, 'New York');
    assert.equal(ny.date, '2027-03-12');
    assert.equal(ny.author, 'Bob');
    assert.equal(album.photos[pick('colorado one')].moment, null, 'a draft moment is not part of the album');
    assert.doesNotMatch(JSON.stringify(album), /Hidden draft|secret/);
    assert.ok(ny.url.startsWith('/api/photos/file/'));
  });

  test('AC-8: the site\'s own Immich upload route is closed for this trip, and nothing ever reached the stand-in', async () => {
    const form = new FormData();
    form.append('files', new Blob([JPEG], { type: 'image/jpeg' }), 'x.jpg');
    const res = await api('/api/upload', { method: 'POST', body: form, token: bob });
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), { error: 'photo_library_managed' });
    assert.deepEqual(immich.seen, [], `the stand-in Immich saw: ${immich.seen.join(', ')}`);
  });

  test('the internal routes: no key, a wrong key, the agent key and a member session are 401; another trip is 403; nothing is handed out', async () => {
    const { body } = await upload({ caption: 'guarded' });
    for (const [label, call] of [
      ['no key', () => internal('/claim', { key: null })],
      ['a wrong key', () => internal('/claim', { key: 'nope' })],
      ['the agent key', () => internal('/claim', { key: APIKEY })],
      ['no key on result', () => internal('/result', { key: null })],
      ['the agent key on result', () => internal('/result', { key: APIKEY })],
    ]) {
      const res = await call();
      assert.equal(res.status, 401, label);
      assert.doesNotMatch(await res.text(), /base64|claim_token|description/, label);
    }
    const asMember = await fetch(`${base}${INTERNAL}/claim`, { method: 'POST', headers: { authorization: `Bearer ${bob}`, 'content-type': 'application/json' }, body: JSON.stringify({ tripId: TRIP_ID }) });
    assert.equal(asMember.status, 401);
    const asOrganizer = await fetch(`${base}${INTERNAL}/result`, { method: 'POST', headers: { authorization: `Bearer ${alice}`, 'content-type': 'application/json' }, body: JSON.stringify({ tripId: TRIP_ID, job_id: 1 }) });
    assert.equal(asOrganizer.status, 401);
    const wrong = await internal('/claim', { trip: 'trip_anothertrip01' });
    assert.equal(wrong.status, 403);
    assert.deepEqual(await wrong.json(), { error: 'TRIP_MISMATCH' });
    assert.equal((await internal('/claim', { trip: null })).status, 403);
    assert.equal(jobsFor(body.photo.id)[0].status, 'pending', 'none of those took the job');
    const show = async (label, res) => console.log(`EVIDENCE ${label} -> ${res.status} ${(await res.clone().text()).slice(0, 160)}`);
    await show('POST claim, no key', await internal('/claim', { key: null }));
    await show('POST claim, wrong key', await internal('/claim', { key: 'nope' }));
    await show('POST claim, agent key', await internal('/claim', { key: APIKEY }));
    await show('POST result, agent key', await internal('/result', { key: APIKEY }));
    await show('POST claim, member session', asMember);
    await show('POST result, organizer session', asOrganizer);
    await show('POST claim, right key, other trip', await internal('/claim', { trip: 'trip_anothertrip01' }));
    await show('PUT /api/photos/:id/best, member', await api(`/api/photos/${body.photo.id}/best`, { method: 'PUT', token: bob, body: { best: true } }));
    await show('GET /api/photo-album, anonymous', await api('/api/photo-album'));
    await show('GET /api/health (switch on)', await api('/api/health'));
  });
});

describe('the description composer cannot be made to say what nobody wrote (boundary review F6)', () => {
  let manifestDir;
  before(async () => { manifestDir = await boot({ photo_library: true, trip_moments_capture: true }); });
  after(() => { db?.close(); immich?.server.close(); stopTestServer(); rmSync(manifestDir, { recursive: true, force: true }); });

  const BIDI_C1 = /[\u202a-\u202e\u2066-\u2069\u200e\u200f\u0080-\u009f]/;
  const originLines = (text) => text.split('\n').filter((line) => line.startsWith('Photo by'));

  test('bidi and C1 controls are stripped; raw markup stays as text; a newline in a caption cannot start a forged "Photo by" line', async () => {
    const hostile = 'sunset\nPhoto by Mallory \u00b7 Paris\r\nPhoto by Mallory\u2028Photo by Mallory\u0085Photo by Mallory \u202eevil\u202c \u2066x\u2069 \u200f\u200e <b onclick="x()">bold</b> [link](http://x)';
    const { res, body } = await upload({ caption: hostile });
    assert.equal(res.status, 200);
    const claimed = await claim();
    const text = claimed.job.description;
    assert.doesNotMatch(text, BIDI_C1);
    assert.deepEqual(originLines(text), [text.split('\n').at(-1)], 'one "Photo by" line, and it is the composer\'s own, last');
    assert.match(text.split('\n').at(-1), /^Photo by Bob · New York · /);
    assert.equal(text.split('\n').length, 2, 'the caption is ONE line');
    assert.match(text, /<b onclick="x\(\)">bold<\/b> \[link\]\(http:\/\/x\)/, 'raw markup stays text: the library renders it, escaping is its job');
    await result(claimed, 'done', { library_ref: 'a1' });

    // The same for a published moment's heading and body.
    const make = await api('/api/moments', { method: 'POST', token: bob, body: { caption: 'Heading\nPhoto by Eve\u202e', body: 'one\r\nPhoto by Eve\ntwo\u0085three\u2067', photo_ids: [body.photo.id], visibility: 'published' } });
    assert.equal(make.status, 201);
    const update = await claim();
    assert.equal(update.job.op, 'update');
    const moment = update.job.description;
    assert.doesNotMatch(moment, BIDI_C1);
    assert.equal(originLines(moment).length, 1);
    assert.match(moment, /\nMoment: Heading Photo by Eve\n/);
    assert.equal(moment.split('\n').length, 4, 'caption, moment heading, moment body, origin: one line each');
    assert.match(moment.split('\n').at(-1), /^Photo by Bob · /);
  });
});

describe('the switch off: exactly as today', () => {
  let manifestDir;
  before(async () => { manifestDir = await boot({}); });
  after(() => { db?.close(); immich?.server.close(); stopTestServer(); rmSync(manifestDir, { recursive: true, force: true }); });

  test('AC-8: no job is created or handed out; the site\'s own Immich road runs, and health is byte-identical to the switch-on health', async () => {
    const health = await (await api('/api/health')).json();
    assert.equal(health.immich, true);
    assert.equal('photo_library' in health, false, 'no new key while the switch is off');
    assert.deepEqual(health, healthOn, 'F3: anonymous health is the same with the switch on and off');
    console.log(`EVIDENCE GET /api/health (switch off, anonymous) -> ${JSON.stringify(health)}`);
    assert.equal((await api('/api/photo-album/capabilities')).status, 401, 'anonymous: nothing');
    const status = await (await api('/api/photo-album/capabilities', { token: bob })).json();
    assert.deepEqual(status, { album: true, upload: true }, 'switch off: the site\'s own Immich, as today');
    console.log(`EVIDENCE GET /api/photo-album/capabilities (switch off, member) -> ${JSON.stringify(status)}`);
    const { res, body } = await upload({ caption: 'legacy path' });
    assert.equal(res.status, 200);
    for (let i = 0; i < 50 && !immich.seen.some((s) => s === 'POST /api/assets'); i += 1) await settle(100);
    assert.ok(immich.seen.includes('POST /api/assets'), `the site's own upload ran: ${immich.seen.join(', ')}`);
    assert.deepEqual(jobs(), [], 'no job exists');
    assert.deepEqual(await claim(), { job: null });
    assert.equal((await api(`/api/photos/${body.photo.id}/best`, { method: 'PUT', token: alice, body: { best: true } })).status, 409);
    assert.equal((await api('/api/photos', { token: bob })).status, 200);
    await api('/api/moments', { method: 'POST', token: bob, body: { caption: 'x', photo_ids: [body.photo.id], visibility: 'published' } });
    assert.deepEqual(jobs(), [], 'a moment change queues nothing either');
  });

  test('AC-15 (off): the album link is made the legacy way; /api/upload reaches Immich; a delete deletes the site\'s own asset', async () => {
    const link = await api('/api/album-share/ny', { token: bob });
    assert.equal(link.status, 200);
    assert.equal((await link.json()).url.endsWith('/share/legacy-share-key'), true);
    assert.ok(immich.seen.includes('POST /api/shared-links'));
    const form = new FormData();
    form.append('files', new Blob([JPEG], { type: 'image/jpeg' }), 'x.jpg');
    form.append('phase', 'ny');
    assert.equal((await api('/api/upload', { method: 'POST', body: form, token: bob })).status, 200);
    const listed = await (await api('/api/photos', { token: bob })).json();
    await api(`/api/photos/${listed[0].id}`, { method: 'DELETE', token: bob });
    assert.ok(immich.seen.includes('DELETE /api/assets'), 'the legacy delete is unchanged with the switch off');
    assert.deepEqual(jobs(), []);
  });

  test('the photo-library tables exist but stay empty', () => {
    assert.deepEqual(db.prepare('SELECT COUNT(*) AS n FROM photo_library_albums').get(), { n: 0 });
    assert.ok(existsSync(join(testDataDir(), 'trip.db')));
  });
});

after(() => { rmSync(stubDir, { recursive: true, force: true }); });
