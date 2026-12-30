/**
 * identity-read-site.test.js — the trip site's half of reading the one identity record (single-message-identity PR 6a, consumer D2).
 *
 *   POST /api/internal/control-plane/photos     the photo route the control plane's relay reaches with the trip's exchange key
 *
 * With `single_identity` AND `single_identity_read` exactly on, a WhatsApp sender the control plane's mirror (`identity_mirror`) holds a decision for
 * is credited as the mirror says, not by the site's own Photo senders list; with either off the answer is the old one, byte for byte. A member, the agent
 * key and an organizer cannot reach the route at all, so `senderUsername` is only ever what the authenticated control plane sent, and is still checked
 * against the active roster. Real server, real requests: the EVIDENCE lines are what the boundary review reads.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, cpSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { freePort } from './helpers/port-guard.js';

const Database = createRequire(join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'package.json'))('better-sqlite3');

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..');
const FIXTURE = JSON.parse(readFileSync(join(HERE, 'fixtures', 'trip.config.json'), 'utf8'));
const AGENT_KEY = 'test-hermes-key';
const EXCHANGE_KEY = 'test-dedicated-exchange-key';
const TRIP_ID = 'trip_identityread01';
const BASE = '/api/internal/control-plane';
const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64');
const day = (offset) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const REF = `wa_${'d4'.repeat(16)}`;

async function withServer(features, fn, tweak) {
  const port = await freePort();
  const base = `http://localhost:${port}`;
  const dataDir = mkdtempSync(join(tmpdir(), 'trip-chat-photos-'));
  const tripDir = join(dataDir, 'trip');
  cpSync(join(HERE, 'fixtures'), tripDir, { recursive: true });
  const cfg = JSON.parse(JSON.stringify(FIXTURE));
  if (features !== undefined) cfg.features = features;
  // The first stop is happening around now, so a photo sent now has a stop to be filed under.
  cfg.phases[0].dates = { start: day(-2), end: day(2) };
  if (tweak) tweak(cfg);
  writeFileSync(join(tripDir, 'trip.config.json'), JSON.stringify(cfg, null, 2));
  mkdirSync(join(dataDir, 'site'), { recursive: true });
  const manifest = join(dataDir, 'identity.json');
  writeFileSync(manifest, JSON.stringify({ version: 1, tripId: TRIP_ID, owner: { userId: 'user_chatowner001', username: 'alice' } }));
  const proc = spawn('node', [join(REPO, 'server', 'server.js')], {
    cwd: join(REPO, 'server'),
    env: { ...process.env, PORT: String(port), TRIP_DIR: tripDir, DATA_DIR: dataDir,
      SITE_DIR: join(dataDir, 'site'), AVATARS_DIR: join(dataDir, 'avatars'),
      JWT_SECRET: 'test-secret-000', IMMICH_URL: '', IMMICH_API_KEY: '',
      HERMES_API_KEY: AGENT_KEY, SEED_PASSWORD: '1234',
      CONTROL_PLANE_EXCHANGE_KEY: EXCHANGE_KEY, CONTROL_PLANE_IDENTITY_FILE: manifest },
  });
  let log = '';
  proc.stderr.on('data', (c) => { log += c; });
  proc.stdout.on('data', (c) => { log += c; });
  try {
    await new Promise((resolve, reject) => {
      const t = setInterval(() => { if (log.includes('Trip server running on')) { clearInterval(t); resolve(); } }, 20);
      proc.on('exit', (code) => { clearInterval(t); reject(new Error(`server exited ${code}: ${log}`)); });
      setTimeout(() => { clearInterval(t); reject(new Error(`boot timeout: ${log}`)); }, 15_000);
    });
    const tokenFor = async (username) => {
      for (let i = 0; i < 30; i++) {
        const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password: '1234' }) });
        if (r.ok) return (await r.json()).token;
        await new Promise((res) => setTimeout(res, 100));
      }
      throw new Error(`${username} could not log in`);
    };
    const member = { Authorization: `Bearer ${await tokenFor('bob')}` };
    const organizer = { Authorization: `Bearer ${await tokenFor('alice')}` };
    const agent = { 'X-API-Key': AGENT_KEY };
    const call = async (headers, path, init = {}) => {
      const res = await fetch(`${base}${path}`, { ...init, headers: { ...headers, ...(init.body ? { 'Content-Type': 'application/json' } : {}) } });
      const text = await res.text();
      let body = null;
      try { body = JSON.parse(text); } catch { /* not JSON */ }
      return { status: res.status, text, body, headers: res.headers };
    };
    const internal = ({ key = EXCHANGE_KEY, trip = TRIP_ID } = {}) => ({ ...(key ? { 'x-api-key': key } : {}), ...(trip ? { 'x-control-plane-trip-id': trip } : {}) });
    // Each photo sent has its own bytes unless a test passes them: the same image is one photo in the album, whoever sends it.
    const uniqueJpeg = () => Buffer.concat([JPEG, Buffer.from(`${Date.now()}-${Math.random()}`)]);
    const send = (fields = {}, { key = EXCHANGE_KEY, trip = TRIP_ID, bytes = uniqueJpeg() } = {}) => call(
      internal({ key, trip: null }), `${BASE}/photos`,
      { method: 'POST', body: JSON.stringify({ tripId: trip, sender: null, messageKey: `-100:${Math.random().toString(36).slice(2)}`, mode: 'auto', sentAt: new Date().toISOString(), mime: 'image/jpeg', data: bytes.toString('base64'), ...fields }) },
    );
    const settings = (opts) => call(internal(opts), `${BASE}/photo-settings`);
    const notice = (trip = TRIP_ID) => call(internal({ trip: null }), `${BASE}/photo-notice`, { method: 'POST', body: JSON.stringify({ tripId: trip }) });
    const album = async () => (await call(organizer, '/api/photos')).body;
    const files = () => readdirSync(join(dataDir, 'uploads')).filter((f) => !f.startsWith('.'));
    const bindTelegram = (username, telegram_id) => call(agent, `/api/agent/participants/${username}/telegram`, { method: 'PATCH', body: JSON.stringify({ telegram_id }) });
    const setSettings = (body) => call(organizer, '/api/settings', { method: 'PATCH', body: JSON.stringify(body) });
    const readDb = (sql, ...args) => { const handle = new Database(join(dataDir, 'trip.db'), { readonly: true }); try { return handle.prepare(sql).all(...args); } finally { handle.close(); } };
    // Only for setting up data the API refuses to make any more (a duplicate that was made before the rule existed).
    const writeDb = (sql, ...args) => { const handle = new Database(join(dataDir, 'trip.db')); try { return handle.prepare(sql).run(...args); } finally { handle.close(); } };
    return await fn({ member, organizer, agent, call, send, settings, notice, album, files, bindTelegram, setSettings, readDb, writeDb, internal });
  } finally {
    proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 150));
    rmSync(dataDir, { recursive: true, force: true });
  }
}

const READ = { chat_photos_to_album: true, trip_moments_capture: true, single_identity: true, single_identity_read: true };
const NO_READ = { chat_photos_to_album: true, trip_moments_capture: true, single_identity: true };
const READ_ONLY = { chat_photos_to_album: true, trip_moments_capture: true, single_identity_read: true };
const NEITHER = { chat_photos_to_album: true, trip_moments_capture: true };

const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();
// A sender the site's own Photo senders list maps to `bob` (an organizer's old assignment, or a removed person's number).
const siteMaps = (writeDb, username, assignedAt = '2020-01-01 00:00:00') => writeDb(
  'INSERT INTO whatsapp_senders (sender_ref, name, phone, username, ignored, first_seen, last_seen, assigned_by, assigned_at) VALUES (?,?,?,?,?,?,?,?,?)',
  REF, null, null, username, 0, iso(-9e7), iso(-9e7), 'organizer-session', assignedAt);
// What the control plane's mirror says about it (written by the control plane's PUT; here directly, as the mirror tests prove the PUT).
const mirrorSays = (writeDb, fields = {}) => writeDb(
  'INSERT INTO identity_mirror (channel, sender_key, username, state, first_seen, last_seen, last_photo_at, decided_by, updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
  'whatsapp', REF, fields.username ?? null, fields.state ?? 'ignored', iso(-9e7), iso(-9e7), null, fields.decidedBy === undefined ? 'organizer' : fields.decidedBy, fields.updatedAt ?? iso(-60_000));
const photoOf = (res) => ({ status: res.status, username: res.body?.photo?.username ?? null, guest: res.body?.photo?.guest ?? null });
const viaRef = (send, key) => send({ sender: null, senderRef: REF, messageKey: `wa:${key}` });

describe('the photo route reads the control plane\'s mirror only with BOTH switches on', () => {
  test('a removed member\'s number (the site still maps it to bob; the mirror says nobody, decided by an organizer): the photo is the GUEST\'s with the switches on, and bob\'s as ever with either off', async () => {
    const answers = {};
    for (const [label, features] of [['both on', READ], ['read off', NO_READ], ['single_identity off', READ_ONLY], ['both off', NEITHER]]) {
      await withServer(features, async ({ send, writeDb, readDb }) => {
        siteMaps(writeDb, 'bob');
        mirrorSays(writeDb, { username: null, state: 'ignored', decidedBy: 'organizer' });
        const res = await viaRef(send, `r${label.length}`);
        answers[label] = photoOf(res);
        console.log(`EVIDENCE photo route, site maps the number to bob, mirror says nobody, ${label}: HTTP ${res.status} photo=${JSON.stringify(res.body?.photo)}`);
        assert.equal(readDb('SELECT username FROM whatsapp_senders WHERE sender_ref = ?', REF)[0].username, 'bob', 'the site\'s own list is not rewritten from the mirror');
      });
    }
    assert.deepEqual(answers['both on'], { status: 200, username: '_guest', guest: true });
    for (const label of ['read off', 'single_identity off', 'both off']) assert.deepEqual(answers[label], { status: 200, username: 'bob', guest: false }, label);
  });

  test('read on: a sender the mirror names (seen) is credited to that traveller even where the site\'s list names nobody; a LEFT row, or a name that is no longer on the roster, is the guest\'s', async () => {
    await withServer(READ, async ({ send, writeDb }) => {
      writeDb('INSERT INTO whatsapp_senders (sender_ref, name, phone, username, ignored, first_seen, last_seen) VALUES (?,?,?,?,?,?,?)', REF, null, null, null, 0, iso(-9e7), iso(-9e7));
      mirrorSays(writeDb, { username: 'bob', state: 'seen', decidedBy: 'organizer' });
      assert.deepEqual(photoOf(await viaRef(send, 'm1')), { status: 200, username: 'bob', guest: false });
      writeDb("UPDATE identity_mirror SET state = 'left' WHERE sender_key = ?", REF);
      assert.deepEqual(photoOf(await viaRef(send, 'm2')), { status: 200, username: '_guest', guest: true }, 'left is nobody');
      writeDb("UPDATE identity_mirror SET state = 'seen', username = 'ghost-not-on-roster' WHERE sender_key = ?", REF);
      assert.deepEqual(photoOf(await viaRef(send, 'm3')), { status: 200, username: '_guest', guest: true }, 'the mirror\'s name is still checked against the active roster');
    });
  });

  test('read on: a mirror row that names a traveller with NO decider is nobody (never credited); a nameless decided row, which is what the control plane writes for a removed member\'s number the site alone knew, is the GUEST\'s whatever the site\'s list says', async () => {
    await withServer(READ, async ({ send, writeDb }) => {
      siteMaps(writeDb, 'bob');
      mirrorSays(writeDb, { username: 'bob', state: 'seen', decidedBy: null });
      assert.deepEqual(photoOf(await viaRef(send, 'd1')), { status: 200, username: '_guest', guest: true }, 'no decider: the resolver answers nobody for it, so the mirror does not credit it');
      writeDb("UPDATE identity_mirror SET username = NULL, state = 'ignored', decided_by = 'organizer' WHERE sender_key = ?", REF);
      assert.deepEqual(photoOf(await viaRef(send, 'd2')), { status: 200, username: '_guest', guest: true }, 'the removal\'s row: nobody, though the site still maps the number to bob');
    });
  });

  test('read on: an UNDECIDED mirror row, a sender the mirror does not hold, and a decision made on the site AFTER the last push are the site\'s own list\'s answer (the control plane writes a decided row for every number whose name it refuses, so this is never a removed member\'s)', async () => {
    await withServer(READ, async ({ send, writeDb }) => {
      siteMaps(writeDb, 'bob');
      assert.equal(photoOf(await viaRef(send, 'n1')).username, 'bob', 'the mirror holds nothing for the sender');
      mirrorSays(writeDb, { username: null, state: 'seen', decidedBy: null });
      assert.equal(photoOf(await viaRef(send, 'n2')).username, 'bob', 'an undecided row decides nothing');
      writeDb("UPDATE identity_mirror SET decided_by = 'organizer', state = 'ignored', updated_at = ? WHERE sender_key = ?", iso(-3_600_000), REF);
      writeDb("UPDATE whatsapp_senders SET assigned_at = datetime('now') WHERE sender_ref = ?", REF);
      assert.equal(photoOf(await viaRef(send, 'n3')).username, 'bob', 'an organizer assigned it here after the mirror was pushed: newer than the mirror');
      writeDb("UPDATE whatsapp_senders SET assigned_at = '2020-01-01 00:00:00' WHERE sender_ref = ?", REF);
      assert.equal(photoOf(await viaRef(send, 'n4')).username, '_guest', 'an older site decision does not beat the mirror');
    });
  });
});

describe('the route is the authenticated control plane\'s alone, so senderUsername cannot be spoofed', () => {
  test('no key, a wrong key, the agent key, a member session and an organizer session are 401 and save nothing; the right key naming a secondary organizer or a stranger is the guest', async () => {
    await withServer(READ, async ({ member, organizer, call, send, files, album }) => {
      const attempt = (headers, extra = {}) => call(headers, `${BASE}/photos`, { method: 'POST', body: JSON.stringify({ tripId: TRIP_ID, mode: 'auto', messageKey: `spoof:${Math.random()}`, sender: null, senderUsername: 'bob', data: JPEG.toString('base64'), ...extra }) });
      const results = [];
      for (const [label, headers] of [['no key', {}], ['a wrong key', { 'x-api-key': 'not-the-key' }], ['the agent key', { 'x-api-key': AGENT_KEY }], ['a member session', member], ['an organizer session', organizer]]) {
        const res = await attempt(headers);
        results.push([label, res.status]);
        console.log(`EVIDENCE photo route, senderUsername=bob, ${label}: HTTP ${res.status} body=${res.text}`);
        assert.equal(res.status, 401, label);
        assert.ok(!res.text.includes('bob'), `${label}: the refusal names nobody`);
      }
      assert.deepEqual(files(), [], 'nothing was saved by any of them');
      assert.deepEqual(await album(), []);
      const wrongTrip = await call({ 'x-api-key': EXCHANGE_KEY, 'x-control-plane-trip-id': 'trip_someoneelse01' }, `${BASE}/photos`, { method: 'POST', body: JSON.stringify({ tripId: 'trip_someoneelse01', mode: 'auto', messageKey: 'spoof:t', sender: null, senderUsername: 'bob', data: JPEG.toString('base64') }) });
      console.log(`EVIDENCE photo route, the exchange key with another trip's id: HTTP ${wrongTrip.status} body=${wrongTrip.text}`);
      assert.equal(wrongTrip.status, 403);
      // The authenticated control plane: the name is still checked against the active roster here, and a secondary organizer's local name is never a name.
      const known = await send({ sender: null, senderUsername: 'bob', messageKey: 'ok:1' });
      console.log(`EVIDENCE photo route, the exchange key, senderUsername=bob: HTTP ${known.status} photo=${JSON.stringify(known.body?.photo)}`);
      assert.deepEqual(photoOf(known), { status: 200, username: 'bob', guest: false });
      for (const name of ['org-0123456789abcdef', 'nobody-here']) assert.equal(photoOf(await send({ sender: null, senderUsername: name, messageKey: `ok:${name}` })).guest, true, name);
      assert.deepEqual(results.map(([, status]) => status), [401, 401, 401, 401, 401]);
    });
  });
});
