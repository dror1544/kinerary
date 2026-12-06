/**
 * trip-photos-relay-route.test.js — the site half of Part B of "trip photos and moments"
 * (docs/specs/sprint-9/x-trip-photos-and-moments.md): the routes the control plane's relay reaches through the runtime gateway,
 * with the trip's own key, behind internal() like the participant and plan-changes routes.
 *
 *   POST /api/internal/control-plane/photos         one photo from the trip's group (AC-8, AC-9, AC-10 site half)
 *   GET  /api/internal/control-plane/photo-settings the two settings and whether the group was told (AC-12 site half)
 *   POST /api/internal/control-plane/photo-notice   the group was told
 *
 * The evidence the boundary review reads: a real server with a control-plane identity manifest and an exchange key. A wrong key,
 * no key, the agent key and a member session are 401 and save nothing; the right key for ANOTHER trip is 403 and saves nothing; with
 * the switch off the route is 409 and saves nothing; with automatic saving off an automatic save is 409 and saves nothing.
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

// The site's own database, read directly by the tests that must prove what was and was not kept.
const Database = createRequire(join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'package.json'))('better-sqlite3');

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..');
const FIXTURE = JSON.parse(readFileSync(join(HERE, 'fixtures', 'trip.config.json'), 'utf8'));
const AGENT_KEY = 'test-hermes-key';
const EXCHANGE_KEY = 'test-dedicated-exchange-key';
const TRIP_ID = 'trip_chatphotos001';
const BASE = '/api/internal/control-plane';
const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64');
const day = (offset) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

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

const ON = { chat_photos_to_album: true, trip_moments_capture: true };

describe('the routes are behind internal()', () => {
  test('no key, a wrong key, the agent key and a member session are 401; another trip is 403; nothing is saved', async () => {
    await withServer(ON, async ({ member, organizer, agent, call, send, settings, files, album }) => {
      const cases = [
        ['no key', await send({}, { key: null })],
        ['a wrong key', await send({}, { key: 'not-the-key' })],
        ['the agent key', await send({}, { key: AGENT_KEY })],
        ['a member session', await call(member, `${BASE}/photos`, { method: 'POST', body: JSON.stringify({ tripId: TRIP_ID, mode: 'auto', messageKey: 'a:b', data: JPEG.toString('base64') }) })],
        ['an organizer session', await call(organizer, `${BASE}/photos`, { method: 'POST', body: JSON.stringify({ tripId: TRIP_ID, mode: 'auto', messageKey: 'a:b', data: JPEG.toString('base64') }) })],
        ['the agent key on the settings read', await settings({ key: AGENT_KEY })],
        ['no key on the settings read', await settings({ key: null })],
        ['a member on the settings read', await call(member, `${BASE}/photo-settings`)],
      ];
      for (const [label, r] of cases) {
        assert.equal(r.status, 401, label);
        assert.deepEqual(r.body, { error: 'AUTHENTICATION_REQUIRED' }, label);
      }
      const wrongTrip = await send({}, { trip: 'trip_anothertrip01' });
      assert.equal(wrongTrip.status, 403);
      assert.deepEqual(wrongTrip.body, { error: 'TRIP_MISMATCH' });
      assert.equal((await settings({ trip: 'trip_anothertrip01' })).status, 403);
      assert.equal((await settings({ trip: null })).status, 403);
      // The agent key and a wrong key said no: the album and the disk hold nothing.
      assert.deepEqual(await album(), []);
      assert.deepEqual(files(), []);
      console.log(`wrong trip key / agent key / member: POST ${BASE}/photos -> ${cases.slice(0, 5).map(([, r]) => r.status).join(' ')}; another trip's id -> ${wrongTrip.status} ${JSON.stringify(wrongTrip.body)}; photos saved: 0`);
      void agent;
    });
  });

  test('with the switch off every route is 409 feature_off and nothing is saved; unlisted or false is off too', async () => {
    for (const features of [undefined, {}, { chat_photos_to_album: false }, { chat_photos_to_album: 'true' }, { chat_photos_to_album: 1 }]) {
      await withServer(features, async ({ send, notice, files, album }) => {
        const r = await send();
        assert.equal(r.status, 409, JSON.stringify(features));
        assert.deepEqual(r.body, { error: 'feature_off' });
        assert.equal((await notice()).status, 409);
        assert.deepEqual(await album(), []);
        assert.deepEqual(files(), []);
      });
    }
  });
});

describe('saving a photo', () => {
  test('AC-8: a participant\'s photo is in the album under their name, source chat, filed under the stop of the day it was sent', async () => {
    await withServer(ON, async ({ send, album, bindTelegram, files }) => {
      assert.equal((await bindTelegram('bob', '4242')).status, 200);
      const r = await send({ sender: '4242', messageKey: '-100:11' });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.body.ok, true);
      assert.equal(r.body.duplicate, false);
      assert.equal(r.body.photo.username, 'bob');
      assert.equal(r.body.photo.guest, false);
      assert.equal(r.body.photo.phase, 'ny');
      const photos = await album();
      assert.equal(photos.length, 1);
      assert.equal(photos[0].id, r.body.photo.id);
      assert.equal(photos[0].username, 'bob');
      assert.equal(photos[0].source, 'chat');
      assert.equal(photos[0].phase, 'ny');
      assert.equal(files().length, 1);
      assert.match(files()[0], /\.jpg$/);
    });
  });

  test('a photo sent on a day no stop covers is filed as general; a time in the future is read as now', async () => {
    await withServer(ON, async ({ send, album }) => {
      const old = await send({ sentAt: new Date(Date.now() - 60 * 86_400_000).toISOString(), messageKey: '-100:20' });
      assert.equal(old.body.photo.phase, 'general');
      const future = await send({ sentAt: new Date(Date.now() + 400 * 86_400_000).toISOString(), messageKey: '-100:21' });
      assert.equal(future.body.photo.phase, 'ny', 'a sent time years ahead is not believed: it is now');
      const photos = await album();
      assert.ok(photos.every((p) => Date.parse(p.uploadedAt) <= Date.now() + 1000));
    });
  });

  test('the same message again (a retry, an edited message) is the photo already saved, not a second one', async () => {
    await withServer(ON, async ({ send, album, files }) => {
      const first = await send({ messageKey: '-100:30' });
      const again = await send({ messageKey: '-100:30' });
      assert.equal(again.status, 200);
      assert.equal(again.body.duplicate, true);
      assert.equal(again.body.photo.id, first.body.photo.id);
      assert.equal((await album()).length, 1);
      assert.equal(files().length, 1);
    });
  });

  test('a WhatsApp sender is named by username: a real participant is attributed, an unknown or removed name is a guest, and never both ways at once', async () => {
    await withServer(ON, async ({ send, album }) => {
      const known = await send({ sender: null, senderUsername: 'bob', messageKey: 'wa:1' });
      assert.equal(known.status, 200, known.text);
      assert.equal(known.body.photo.username, 'bob');
      assert.equal(known.body.photo.guest, false);
      const unknown = await send({ sender: null, senderUsername: 'nobody-here', messageKey: 'wa:2' });
      assert.equal(unknown.status, 200, unknown.text);
      assert.equal(unknown.body.photo.guest, true, 'the site checks the name against its own users');
      const none = await send({ sender: null, senderUsername: null, messageKey: 'wa:3' });
      assert.equal(none.body.photo.guest, true);
      assert.equal((await album()).length, 3);
    });
  });

  test('a caption is saved with the photo, cleaned; one that cannot be cleaned is dropped and the photo is still saved; a non-string is refused', async () => {
    await withServer(ON, async ({ send, album }) => {
      assert.equal((await send({ sender: null, caption: 'Sunset over Petite Venise', messageKey: 'cap:1' })).status, 200);
      assert.equal((await send({ sender: null, caption: 'zero\u200bwidth <b>x</b>', messageKey: 'cap:2' })).status, 200);
      assert.equal((await send({ sender: null, caption: '\u200b\u202e', messageKey: 'cap:3' })).status, 200);
      assert.equal((await send({ sender: null, caption: 'x'.repeat(900), messageKey: 'cap:4' })).status, 200);
      assert.equal((await send({ sender: null, caption: 12, messageKey: 'cap:5' })).status, 400);
      assert.equal((await send({ sender: null, caption: { a: 1 }, messageKey: 'cap:6' })).status, 400);
      const captions = Object.fromEntries((await album()).map((p) => [p.id, p.caption]));
      const values = Object.values(captions);
      assert.equal(values.length, 4);
      assert.ok(values.includes('Sunset over Petite Venise'));
      assert.ok(values.includes(''), 'text that cleans to nothing is no caption, and the photo is kept');
      assert.ok(values.every((c) => !/[\u200b\u202e]/.test(c) && c.length <= 500), 'invisible characters gone, capped at 500');
    });
  });

  test('a caption said after the photo is put on the chat photos it names, only where there is none, cleaned; bad bodies change nothing', async () => {
    await withServer(ON, async ({ send, call, readDb, internal }) => {
      const captionTo = (fields) => call(internal({ trip: null }), `${BASE}/photo-captions`, { method: 'POST', body: JSON.stringify({ tripId: TRIP_ID, ...fields }) });
      await send({ sender: null, messageKey: 'cap:a1' });
      await send({ sender: null, messageKey: 'cap:a2' });
      await send({ sender: null, messageKey: 'cap:a3', caption: 'Already has one' });
      const done = await captionTo({ messageKeys: ['cap:a1', 'cap:a2', 'cap:a3', 'cap:missing'], caption: 'Sunset <b>at</b> the market\u200b' });
      assert.equal(done.status, 200, done.text);
      assert.equal(done.body.updated, 2, 'only the two with no caption; the third is never overwritten');
      const captions = Object.fromEntries(readDb("SELECT source_ref, caption FROM photos").map((p) => [p.source_ref, p.caption]));
      assert.ok(!/[<>\u200b]/.test(captions['cap:a1']) && captions['cap:a1'].startsWith('Sunset'), captions['cap:a1']);
      assert.equal(captions['cap:a3'], 'Already has one');
      // A second caption does not replace the first.
      assert.equal((await captionTo({ messageKeys: ['cap:a1'], caption: 'Another' })).body.updated, 0);
      for (const bad of [{ messageKeys: [], caption: 'x' }, { messageKeys: ['../x'], caption: 'x' }, { messageKeys: ['cap:a1'], caption: 5 }, { messageKeys: ['cap:a1'], caption: '\u200b' }, { messageKeys: 'cap:a1', caption: 'x' }, { messageKeys: Array.from({ length: 51 }, (_, i) => `k:${i}`), caption: 'x' }]) {
        assert.equal((await captionTo(bad)).status, 400, JSON.stringify(bad).slice(0, 60));
      }
      // Only the exchange key, only this trip.
      assert.equal((await call({ 'x-api-key': 'wrong' }, `${BASE}/photo-captions`, { method: 'POST', body: JSON.stringify({ tripId: TRIP_ID, messageKeys: ['cap:a1'], caption: 'x' }) })).status, 401);
      assert.equal((await captionTo({ tripId: 'trip_other', messageKeys: ['cap:a1'], caption: 'x' })).status, 403);
    });
  });

  test('a username that is not a username, or sent together with a Telegram id, is refused and writes nothing', async () => {
    await withServer(ON, async ({ send, album, files }) => {
      for (const bad of ['../etc', 'a b', 'x'.repeat(65), 12, {}]) {
        assert.equal((await send({ senderUsername: bad, messageKey: 'wa:9' })).status, 400, JSON.stringify(bad));
      }
      assert.equal((await send({ sender: '4242', senderUsername: 'bob', messageKey: 'wa:10' })).status, 400);
      assert.deepEqual(await album(), []);
      assert.deepEqual(files(), []);
    });
  });

  test('AC-10: a sender who is nobody on the trip is "a guest" with no name, saved only while automatic saving is on', async () => {
    await withServer(ON, async ({ send, album, setSettings, files }) => {
      const guest = await send({ sender: '999000111', messageKey: '-100:40' });
      assert.equal(guest.status, 200, guest.text);
      assert.equal(guest.body.photo.guest, true);
      const [photo] = await album();
      assert.equal(photo.user.guest, true);
      assert.equal(photo.user.name_en, 'A guest');
      assert.ok(!JSON.stringify(photo).includes('999000111'), 'the Telegram id is stored nowhere the album shows');
      // Automatic saving off: a guest is refused even when someone asked for the photo to be saved.
      assert.equal((await setSettings({ group_photo_autosave: false })).status, 200);
      const requested = await send({ sender: '999000111', messageKey: '-100:41', mode: 'requested' });
      assert.equal(requested.status, 403);
      assert.deepEqual(requested.body, { error: 'guest_requires_autosave' });
      assert.equal((await album()).length, 1);
      assert.equal(files().length, 1);
    });
  });

  test('AC-9: with automatic saving off an automatic save is refused and writes nothing; a requested save of a participant\'s photo is kept', async () => {
    await withServer(ON, async ({ send, album, setSettings, bindTelegram, files }) => {
      await bindTelegram('bob', '4242');
      assert.equal((await setSettings({ group_photo_autosave: false })).status, 200);
      const auto = await send({ sender: '4242', messageKey: '-100:50', mode: 'auto' });
      assert.equal(auto.status, 409);
      assert.deepEqual(auto.body, { error: 'autosave_off' });
      assert.deepEqual(await album(), []);
      assert.deepEqual(files(), []);
      const requested = await send({ sender: '4242', messageKey: '-100:50', mode: 'requested' });
      assert.equal(requested.status, 200, requested.text);
      assert.equal(requested.body.photo.username, 'bob');
      assert.equal((await album()).length, 1);
      console.log(`autosave off: auto save -> ${auto.status} ${JSON.stringify(auto.body)}; requested save -> ${requested.status}; photos in album: 1`);
    });
  });

  test('a removed participant is a guest: nothing is written in their name', async () => {
    await withServer(ON, async ({ send, bindTelegram, call, agent }) => {
      await bindTelegram('bob', '4242');
      const removed = await call(agent, '/api/agent/participants/bob', { method: 'DELETE' });
      assert.ok([200, 204].includes(removed.status), removed.text);
      const r = await send({ sender: '4242', messageKey: '-100:60' });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.body.photo.username, '_guest');
      assert.equal(r.body.photo.guest, true);
    });
  });

  test('what is not a photo is refused whatever it claims: bytes decide, not the declared type', async () => {
    await withServer(ON, async ({ send, album, files }) => {
      for (const bytes of [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'), Buffer.from('%PDF-1.4 not a photo'), Buffer.from('<html></html>')]) {
        const r = await send({ messageKey: `-100:7${Math.floor(Math.random() * 1e6)}`, mime: 'image/jpeg' }, { bytes });
        assert.equal(r.status, 400);
        assert.deepEqual(r.body, { error: 'unsupported_file_type' });
      }
      assert.equal((await send({ data: '' })).status, 400);
      assert.equal((await send({ data: 12 })).status, 400);
      assert.equal((await send({ mode: 'whenever' })).status, 400);
      assert.equal((await send({ sender: 'bob' })).status, 400, 'a sender is a Telegram id, never a username');
      assert.equal((await send({ messageKey: '../etc/passwd' })).status, 400);
      assert.deepEqual(await album(), []);
      assert.deepEqual(files(), []);
    });
  });
});

describe('the settings read and the once-only notice', () => {
  test('AC-12: the read says the group has not been told; the acknowledgement says it has; off then on says it is due again', async () => {
    await withServer(ON, async ({ settings, notice, setSettings }) => {
      const first = await settings();
      assert.equal(first.status, 200, first.text);
      assert.deepEqual(first.body, { chat_photos_to_album: true, trip_moments_capture: true, group_photo_autosave: true, moment_capture_mode: 'ask_in_chat', autosave_notice_pending: true, participants: [] });
      assert.equal((await notice()).status, 200);
      assert.equal((await settings()).body.autosave_notice_pending, false, 'told once');
      assert.equal((await notice()).status, 200);
      // A mode change is not a toggle of the photo setting: the group is not told again.
      assert.equal((await setSettings({ moment_capture_mode: 'publish' })).status, 200);
      assert.equal((await settings()).body.autosave_notice_pending, false);
      // Off: nothing is pending (nothing is being saved); back on: the group is to be told again.
      assert.equal((await setSettings({ group_photo_autosave: false })).status, 200);
      const off = await settings();
      assert.equal(off.body.group_photo_autosave, false);
      assert.equal(off.body.autosave_notice_pending, false);
      await notice(); // acknowledging a notice for a setting that is off records nothing
      assert.equal((await setSettings({ group_photo_autosave: true })).status, 200);
      assert.equal((await settings()).body.autosave_notice_pending, true, 'off then on: the group is told again');
    });
  });

  test('the read names the participants the site maps by Telegram id, and only those: bound, not removed, nothing else about them', async () => {
    await withServer(ON, async ({ settings, bindTelegram, call, agent }) => {
      assert.deepEqual((await settings()).body.participants, []);
      await bindTelegram('bob', '4242');
      await bindTelegram('eve', '4343');
      const read = (await settings()).body.participants;
      assert.deepEqual(read.map((p) => [p.telegram_id, p.username]), [['4242', 'bob'], ['4343', 'eve']]);
      assert.deepEqual(Object.keys(read[0]).sort(), ['name', 'name_en', 'telegram_id', 'username'], 'no password, family, age, needs or colour');
      const removed = await call(agent, '/api/agent/participants/bob', { method: 'DELETE' });
      assert.ok([200, 204].includes(removed.status), removed.text);
      assert.deepEqual((await settings()).body.participants.map((p) => p.username), ['eve'], 'a removed participant is no longer one');
    });
  });

  test('with the switch off the read still answers, and says the switch is off and nothing is pending', async () => {
    await withServer(undefined, async ({ settings }) => {
      const r = await settings();
      assert.equal(r.status, 200);
      assert.equal(r.body.chat_photos_to_album, false);
      assert.equal(r.body.trip_moments_capture, false);
      assert.equal(r.body.autosave_notice_pending, false);
      assert.deepEqual(r.body.participants, [], 'with both switches off the roster is not served');
    });
  });
});

describe("a guest's photo: who may take it down, and who may be called _guest", () => {
  const del = (call, headers, id) => call(headers, `/api/photos/${encodeURIComponent(id)}`, { method: 'DELETE' });

  test('an organizer (and the agent key) delete a guest photo; a member gets 403 and it stays; a member still deletes only their own', async () => {
    await withServer(ON, async ({ send, call, member, organizer, agent, album, files, bindTelegram }) => {
      await bindTelegram('bob', '4242');
      const guest1 = (await send({ sender: '999000111', messageKey: '-100:d1' })).body.photo.id;
      const guest2 = (await send({ sender: '999000111', messageKey: '-100:d2' })).body.photo.id;
      const bobs = (await send({ sender: '4242', messageKey: '-100:d3' })).body.photo.id;
      const refused = await del(call, member, guest1);
      assert.equal(refused.status, 403);
      assert.deepEqual(refused.body, { error: 'forbidden' });
      assert.equal((await album()).length, 3, "a member cannot remove a stranger's photo");
      const gone = await del(call, organizer, guest1);
      assert.equal(gone.status, 200, gone.text);
      assert.equal((await del(call, agent, guest2)).status, 200);
      assert.deepEqual((await album()).map((p) => p.id), [bobs]);
      assert.equal(files().length, 1, 'the files went with them');
      // Unchanged: an organizer still cannot delete a MEMBER's photo, and a member deletes their own.
      assert.equal((await del(call, organizer, bobs)).status, 403);
      assert.equal((await del(call, member, bobs)).status, 200);
      console.log(`guest photo: member DELETE -> ${refused.status} ${JSON.stringify(refused.body)}; organizer DELETE -> ${gone.status}`);
    });
  });

  test("_guest cannot be a participant: the agent's add-participant route refuses it in any case, and a trip file that lists it is skipped", async () => {
    await withServer(ON, async ({ call, agent, send, album }) => {
      for (const username of ['_guest', '_GUEST', ' _guest ']) {
        const r = await call(agent, '/api/agent/participants', { method: 'POST', body: JSON.stringify({ username, name: 'Mallory' }) });
        assert.equal(r.status, 400, username);
        assert.deepEqual(r.body, { error: 'reserved_username' });
      }
      const login = await call({}, '/api/auth/login', { method: 'POST', body: JSON.stringify({ username: '_guest', password: '1234' }) });
      assert.equal(login.status, 401, 'no such account');
      const saved = await send({ sender: '999000111', messageKey: '-100:d9' });
      assert.equal(saved.body.photo.guest, true);
      assert.equal((await album())[0].user.guest, true);
    });
    await withServer(ON, async ({ call, send, album }) => {
      const login = await call({}, '/api/auth/login', { method: 'POST', body: JSON.stringify({ username: '_guest', password: '1234' }) });
      assert.equal(login.status, 401, 'a trip file naming _guest does not make the account');
      await send({ sender: '999000111', messageKey: '-100:d8' });
      assert.equal((await album())[0].user.name_en, 'A guest');
    }, (cfg) => { cfg.participants.push({ username: '_guest', name: 'Guest', name_en: 'Guest' }); });
  });
});

// ── Who sent a WhatsApp group photo nobody linked (x-whatsapp-photo-senders) ───────────────────────────────────────────────────
describe('WhatsApp photo senders: captured with the photo, identified once by an organizer', () => {
  const REF = `wa_${'a'.repeat(32)}`;
  const OTHER = `wa_${'b'.repeat(32)}`;
  const sender = (fields = {}) => ({ sender: null, senderRef: REF, senderName: 'Dana L', senderPhone: '972501234567', ...fields });

  test('an unlinked sender\'s photo is saved as the guest with who sent it; only organizers see the number, never the album or a member', async () => {
    await withServer(ON, async ({ send, organizer, member, agent, call, album }) => {
      const saved = await send(sender({ messageKey: 'wa:s1' }));
      assert.equal(saved.status, 200, saved.text);
      assert.equal(saved.body.photo.guest, true);

      const listed = await call(organizer, '/api/photo-senders');
      assert.equal(listed.status, 200, listed.text);
      assert.equal(listed.body.senders.length, 1);
      const [one] = listed.body.senders;
      assert.deepEqual({ id: one.id, name: one.name, phone: one.phone, photoCount: one.photoCount, suggested: one.suggested }, { id: REF, name: 'Dana L', phone: '972501234567', photoCount: 1, suggested: null });
      assert.equal(one.photoIds.length, 1);
      assert.equal((await call(agent, '/api/photo-senders')).status, 403, 'the agent key (the companion\'s) never reads the family\'s numbers');

      assert.equal((await call(member, '/api/photo-senders')).status, 403, 'a member is refused');
      assert.equal((await call({}, '/api/photo-senders')).status, 401, 'no credentials is refused');

      // Nothing a member can read carries the number or the name.
      const viewed = JSON.stringify(await album()) + (await call(member, '/api/photos')).text;
      for (const needle of ['972501234567', 'Dana L', REF]) assert.ok(!viewed.includes(needle), `the album shows ${needle}`);
    });
  });

  test('the same display name as exactly one member is a suggestion, never an attribution', async () => {
    await withServer(ON, async ({ send, organizer, call }) => {
      const members = (await call(organizer, '/api/photo-senders')).body.members;
      const bob = members.find((m) => m.username === 'bob');
      assert.ok(bob && (bob.name_en || bob.name), 'the fixture has bob with a name');
      await send(sender({ senderName: bob.name_en || bob.name, messageKey: 'wa:s2' }));
      const [one] = (await call(organizer, '/api/photo-senders')).body.senders;
      assert.equal(one.suggested, 'bob');
      const [row] = (await call(organizer, '/api/photos')).body.filter((p) => p.source === 'chat');
      assert.equal(row.username, '_guest', 'still the guest until an organizer assigns');
    });
  });

  test('assigning re-credits the earlier photos, credits later ones automatically, and erases the name and number', async () => {
    await withServer(ON, async ({ send, organizer, call, readDb }) => {
      await send(sender({ messageKey: 'wa:s3' }));
      await send(sender({ messageKey: 'wa:s4' }));
      const assigned = await call(organizer, `/api/photo-senders/${REF}/assign`, { method: 'POST', body: JSON.stringify({ username: 'bob' }) });
      assert.equal(assigned.status, 200, assigned.text);
      assert.equal(assigned.body.recredited, 2);
      const chat = (await call(organizer, '/api/photos')).body.filter((p) => p.source === 'chat');
      assert.deepEqual(chat.map((p) => p.username), ['bob', 'bob']);
      assert.deepEqual((await call(organizer, '/api/photo-senders')).body.senders, [], 'no longer waiting');

      const next = await send(sender({ senderName: 'Dana New Name', senderPhone: '972509999999', messageKey: 'wa:s5' }));
      assert.equal(next.body.photo.username, 'bob', 'the sender is credited automatically from now on');
      assert.equal(next.body.photo.guest, false);

      const [record] = readDb('SELECT name, phone, username, assigned_by FROM whatsapp_senders WHERE sender_ref = ?', REF);
      assert.deepEqual({ name: record.name, phone: record.phone, username: record.username }, { name: null, phone: null, username: 'bob' }, 'nothing personal is kept, even from a later photo');
      assert.equal(readDb('SELECT COUNT(*) AS n FROM photos WHERE sender_ref = ?', REF)[0].n, 3);
    });
  });

  test('"not a member" keeps the photos with the guest, stops listing the sender and keeps nothing but the id; assigning still works after', async () => {
    await withServer(ON, async ({ send, organizer, call, readDb }) => {
      await send(sender({ messageKey: 'wa:s6' }));
      const ignored = await call(organizer, `/api/photo-senders/${REF}/ignore`, { method: 'POST' });
      assert.equal(ignored.status, 200, ignored.text);
      assert.deepEqual((await call(organizer, '/api/photo-senders')).body.senders, []);
      assert.equal((await call(organizer, '/api/photo-senders?ignored=1')).body.senders.length, 1);
      const later = await send(sender({ messageKey: 'wa:s7' }));
      assert.equal(later.body.photo.guest, true);
      const [record] = readDb('SELECT name, phone, ignored FROM whatsapp_senders WHERE sender_ref = ?', REF);
      assert.deepEqual({ name: record.name, phone: record.phone, ignored: record.ignored }, { name: null, phone: null, ignored: 1 });
      const assigned = await call(organizer, `/api/photo-senders/${REF}/assign`, { method: 'POST', body: JSON.stringify({ username: 'bob' }) });
      assert.equal(assigned.status, 200, assigned.text);
      assert.equal(assigned.body.recredited, 2);
    });
  });

  test('assign refuses a member session, an unknown or removed user, the guest, a bad id, and a sender the site never saw', async () => {
    await withServer(ON, async ({ send, organizer, member, agent, call }) => {
      await send(sender({ messageKey: 'wa:s8' }));
      const assign = (headers, ref, username) => call(headers, `/api/photo-senders/${ref}/assign`, { method: 'POST', body: JSON.stringify({ username }) });
      assert.equal((await assign(member, REF, 'bob')).status, 403);
      assert.equal((await assign({}, REF, 'bob')).status, 401);
      for (const bad of ['nobody-here', '_guest', '../x', 'bob\n', '', 7]) assert.equal((await assign(organizer, REF, bad)).status, 400, JSON.stringify(bad));
      assert.equal((await assign(organizer, 'wa_short', 'bob')).status, 400);
      assert.equal((await assign(organizer, OTHER, 'bob')).status, 404);
      assert.equal((await call(agent, `/api/photo-senders/${REF}/ignore`, { method: 'POST' })).status, 403);
      assert.equal((await assign(agent, REF, 'bob')).status, 403);
      assert.equal((await call(organizer, `/api/photo-senders/${REF}/ignore`, { method: 'POST' })).status, 200);
      assert.equal((await call(member, `/api/photo-senders/${REF}/ignore`, { method: 'POST' })).status, 403);
      // A removed participant cannot be assigned.
      assert.equal((await call(agent, '/api/agent/participants/bob', { method: 'DELETE' })).status, 200);
      assert.equal((await assign(organizer, REF, 'bob')).status, 400);
    });
  });

  // ── Not more than one WhatsApp number per person (owner's decision, 2026-12-05) ──────────────────────────────────────────────
  const assignTo = (call, organizer, ref, username) => call(organizer, `/api/photo-senders/${ref}/assign`, { method: 'POST', body: JSON.stringify({ username }) });

  test('a second number for a member who already has one is refused with 409 already_assigned, names nobody, and changes nothing', async () => {
    await withServer(ON, async ({ send, organizer, call, readDb }) => {
      await send(sender({ messageKey: 'wa:d1' }));
      await send(sender({ senderRef: OTHER, senderName: 'Dana Second', senderPhone: '972507777777', messageKey: 'wa:d2' }));
      assert.equal((await assignTo(call, organizer, REF, 'bob')).status, 200);
      const refused = await assignTo(call, organizer, OTHER, 'bob');
      assert.equal(refused.status, 409, refused.text);
      assert.deepEqual(refused.body, { error: 'already_assigned' });
      for (const needle of [REF, OTHER, '972501234567', 'Dana']) assert.ok(!refused.text.includes(needle), `the refusal names ${needle}`);
      const [pending] = readDb('SELECT username, name, phone FROM whatsapp_senders WHERE sender_ref = ?', OTHER);
      assert.deepEqual({ username: pending.username, name: pending.name, phone: pending.phone }, { username: null, name: 'Dana Second', phone: '972507777777' }, 'the second sender still waits, untouched');
      assert.equal(readDb('SELECT username FROM photos WHERE sender_ref = ?', OTHER)[0].username, '_guest');
      // Another member is still fine for the second number.
      assert.equal((await assignTo(call, organizer, OTHER, 'eve')).status, 200);
    });
  });

  test('assigning the same sender to the same member again is a 200 no-op', async () => {
    await withServer(ON, async ({ send, organizer, call, readDb, writeDb }) => {
      await send(sender({ messageKey: 'wa:n1' }));
      assert.equal((await assignTo(call, organizer, REF, 'bob')).status, 200);
      writeDb("UPDATE whatsapp_senders SET assigned_by = 'earlier', assigned_at = '2026-12-01 10:00:00' WHERE sender_ref = ?", REF);
      const again = await assignTo(call, organizer, REF, 'bob');
      assert.equal(again.status, 200, again.text);
      assert.equal(again.body.recredited, 0);
      const [row] = readDb('SELECT username, assigned_by, assigned_at FROM whatsapp_senders WHERE sender_ref = ?', REF);
      assert.deepEqual(row, { username: 'bob', assigned_by: 'earlier', assigned_at: '2026-12-01 10:00:00' }, 'the record is not rewritten');
    });
  });

  test('re-pointing a sender moves the photos credited to the old member (and any still filed as the guest) to the new one, and no one else\'s', async () => {
    await withServer(ON, async ({ send, organizer, call, readDb, writeDb }) => {
      assert.equal((await send(sender({ messageKey: 'wa:r1' }))).status, 200);
      assert.equal((await assignTo(call, organizer, REF, 'bob')).status, 200);
      const later = await send(sender({ messageKey: 'wa:r2' }));
      assert.equal(later.body.photo.username, 'bob', 'credited to bob since the assignment');
      const third = (await send(sender({ messageKey: 'wa:r3' }))).body.photo.id;
      const guestOne = (await send(sender({ messageKey: 'wa:r4' }))).body.photo.id;
      const elsewhere = (await send(sender({ messageKey: 'wa:r5' }))).body.photo.id;
      writeDb("UPDATE photos SET username = '_guest' WHERE id = ?", guestOne);
      writeDb("UPDATE photos SET username = 'alice' WHERE id = ?", elsewhere); // an organizer already corrected this one by hand
      const moved = await assignTo(call, organizer, REF, 'eve');
      assert.equal(moved.status, 200, moved.text);
      assert.equal(moved.body.recredited, 4, 'three of bob\'s and the one still the guest\'s');
      const byId = Object.fromEntries(readDb('SELECT id, username FROM photos WHERE sender_ref = ?', REF).map((r) => [r.id, r.username]));
      assert.equal(byId[later.body.photo.id], 'eve');
      assert.equal(byId[third], 'eve');
      assert.equal(byId[guestOne], 'eve');
      assert.equal(byId[elsewhere], 'alice', 'a photo credited to someone else entirely is left alone');
      assert.equal(readDb('SELECT username FROM whatsapp_senders WHERE sender_ref = ?', REF)[0].username, 'eve');
      assert.equal((await send(sender({ messageKey: 'wa:r6' }))).body.photo.username, 'eve', 'later photos follow the new member');
      // bob is free to have a number again.
      await send(sender({ senderRef: OTHER, senderName: 'Someone', senderPhone: '972508888888', messageKey: 'wa:r7' }));
      assert.equal((await assignTo(call, organizer, OTHER, 'bob')).status, 200);
    });
  });

  test('"not a member" frees the member for another number, and leaves the photos already credited as they are', async () => {
    await withServer(ON, async ({ send, organizer, call, readDb }) => {
      await send(sender({ messageKey: 'wa:i1' }));
      await send(sender({ senderRef: OTHER, senderName: 'Other', senderPhone: '972508888888', messageKey: 'wa:i2' }));
      assert.equal((await assignTo(call, organizer, REF, 'bob')).status, 200);
      assert.equal((await assignTo(call, organizer, OTHER, 'bob')).status, 409);
      assert.equal((await call(organizer, `/api/photo-senders/${REF}/ignore`, { method: 'POST' })).status, 200);
      assert.equal(readDb('SELECT username FROM photos WHERE sender_ref = ?', REF)[0].username, 'bob', 'ignoring does not undo earlier credit');
      assert.equal((await assignTo(call, organizer, OTHER, 'bob')).status, 200);
    });
  });

  test('the list marks members who already have a number, never suggests one of them, and flags a duplicate made before the rule', async () => {
    await withServer(ON, async ({ send, organizer, member, agent, call, writeDb }) => {
      await send(sender({ messageKey: 'wa:l1' }));
      await send(sender({ senderRef: OTHER, senderName: 'Bob', senderPhone: '972508888888', messageKey: 'wa:l2' }));
      let listed = (await call(organizer, '/api/photo-senders')).body;
      assert.deepEqual(listed.duplicates, []);
      assert.ok(listed.members.every((m) => m.taken === false));
      assert.equal(listed.senders.find((s) => s.id === OTHER).suggested, 'bob', 'same display name as one member');
      assert.equal((await assignTo(call, organizer, REF, 'bob')).status, 200);
      listed = (await call(organizer, '/api/photo-senders')).body;
      assert.deepEqual(listed.members.filter((m) => m.taken).map((m) => m.username), ['bob']);
      assert.equal(listed.senders.find((s) => s.id === OTHER).suggested, null, 'the suggestion would only run into the refusal');

      // Data from before the rule: two numbers on bob.
      writeDb("UPDATE whatsapp_senders SET username = 'bob', ignored = 0 WHERE sender_ref = ?", OTHER);
      writeDb("UPDATE photos SET username = 'bob' WHERE sender_ref = ?", OTHER);
      listed = (await call(organizer, '/api/photo-senders')).body;
      assert.equal(listed.duplicates.length, 1);
      const [dup] = listed.duplicates;
      assert.equal(dup.username, 'bob');
      assert.deepEqual(dup.senders.map((s) => s.id).sort(), [REF, OTHER].sort());
      for (const s of dup.senders) assert.deepEqual({ photoCount: s.photoCount, photoIds: s.photoIds.length }, { photoCount: 1, photoIds: 1 });
      assert.ok(!JSON.stringify(dup).includes('9725'), 'no number in the duplicate flag');
      // Fixing it: re-pointing the extra number to someone else works; saying the same again on a duplicate's own row is not a 409.
      assert.equal((await assignTo(call, organizer, OTHER, 'bob')).status, 200);
      assert.equal((await assignTo(call, organizer, OTHER, 'eve')).status, 200);
      assert.deepEqual((await call(organizer, '/api/photo-senders')).body.duplicates, []);
      // The duplicate flag is for organizers' own sessions only.
      assert.equal((await call(agent, '/api/photo-senders')).status, 403);
      assert.equal((await call(member, '/api/photo-senders')).status, 403);
    });
  });

  // ── Fixing a mistake: the assigned numbers are listed, can be changed to another member, or unassigned ─────────────────────────
  const unassign = (call, organizer, ref) => call(organizer, `/api/photo-senders/${ref}/unassign`, { method: 'POST' });

  test('the list shows the assigned and the not-a-member numbers (no name or number), so a wrong assignment can be seen and changed', async () => {
    await withServer(ON, async ({ send, organizer, call }) => {
      await send(sender({ messageKey: 'wa:a1' }));
      await send(sender({ messageKey: 'wa:a2' }));
      await send(sender({ senderRef: OTHER, senderName: 'Visitor', senderPhone: '972508888888', messageKey: 'wa:a3' }));
      assert.equal((await assignTo(call, organizer, REF, 'bob')).status, 200);
      assert.equal((await call(organizer, `/api/photo-senders/${OTHER}/ignore`, { method: 'POST' })).status, 200);
      const listed = (await call(organizer, '/api/photo-senders')).body;
      assert.deepEqual(listed.senders, [], 'nothing waits');
      assert.equal(listed.assigned.length, 1);
      const [one] = listed.assigned;
      assert.deepEqual({ id: one.id, username: one.username, photoCount: one.photoCount, photoIds: one.photoIds.length }, { id: REF, username: 'bob', photoCount: 2, photoIds: 2 });
      assert.ok(one.lastSeen);
      assert.equal(listed.notMembers.length, 1);
      assert.deepEqual({ id: listed.notMembers[0].id, photoCount: listed.notMembers[0].photoCount }, { id: OTHER, photoCount: 1 });
      const text = JSON.stringify({ assigned: listed.assigned, notMembers: listed.notMembers });
      for (const needle of ['972501234567', '972508888888', 'Dana', 'Visitor', '"name"', '"phone"']) assert.ok(!text.includes(needle), `the lists carry ${needle}`);
      // Undoing "not a member": assigning from there credits the photos still filed as the guest's.
      const back = await assignTo(call, organizer, OTHER, 'eve');
      assert.equal(back.status, 200, back.text);
      assert.equal(back.body.recredited, 1);
      assert.deepEqual((await call(organizer, '/api/photo-senders')).body.notMembers, []);
    });
  });

  test('"change to" on an assigned number moves its photos to the other member, and a member who has another number is still refused', async () => {
    await withServer(ON, async ({ send, organizer, call, readDb }) => {
      await send(sender({ messageKey: 'wa:c1' }));
      await send(sender({ senderRef: OTHER, senderName: 'Other', senderPhone: '972508888888', messageKey: 'wa:c2' }));
      assert.equal((await assignTo(call, organizer, REF, 'bob')).status, 200);
      assert.equal((await assignTo(call, organizer, OTHER, 'eve')).status, 200);
      assert.equal((await assignTo(call, organizer, REF, 'eve')).status, 409, 'eve has the other number');
      assert.equal((await assignTo(call, organizer, REF, 'alice')).status, 200);
      assert.equal(readDb('SELECT username FROM photos WHERE sender_ref = ?', REF)[0].username, 'alice');
      const listed = (await call(organizer, '/api/photo-senders')).body;
      assert.deepEqual(listed.assigned.map((a) => [a.id, a.username]).sort(), [[OTHER, 'eve'], [REF, 'alice']].sort());
    });
  });

  test('unassign sends the number back to waiting, returns its photos from that member to the guest, frees the member, and leaves other people\'s photos alone', async () => {
    await withServer(ON, async ({ send, organizer, call, readDb, writeDb }) => {
      await send(sender({ messageKey: 'wa:u1' }));
      assert.equal((await assignTo(call, organizer, REF, 'bob')).status, 200);
      const mine = (await send(sender({ messageKey: 'wa:u2' }))).body.photo.id;
      const hers = (await send(sender({ messageKey: 'wa:u3' }))).body.photo.id;
      writeDb("UPDATE photos SET username = 'alice' WHERE id = ?", hers); // an organizer's own correction of one photo
      const undone = await unassign(call, organizer, REF);
      assert.equal(undone.status, 200, undone.text);
      assert.deepEqual(undone.body, { ok: true, returned: 2 });
      const byId = Object.fromEntries(readDb('SELECT id, username FROM photos WHERE sender_ref = ?', REF).map((r) => [r.id, r.username]));
      assert.equal(byId[mine], '_guest');
      assert.equal(byId[hers], 'alice');
      const [row] = readDb('SELECT username, ignored, name, phone FROM whatsapp_senders WHERE sender_ref = ?', REF);
      assert.deepEqual(row, { username: null, ignored: 0, name: null, phone: null });
      const listed = (await call(organizer, '/api/photo-senders')).body;
      assert.deepEqual(listed.senders.map((x) => x.id), [REF], 'it waits again');
      assert.deepEqual(listed.assigned, []);
      assert.equal(listed.members.find((m) => m.username === 'bob').taken, false);
      assert.equal((await send(sender({ messageKey: 'wa:u4' }))).body.photo.guest, true, 'later photos are the guest\'s until it is assigned again');
      // Unassigning what is not assigned changes nothing.
      const again = await unassign(call, organizer, REF);
      assert.deepEqual(again.body, { ok: true, returned: 0 });
      assert.equal((await unassign(call, organizer, OTHER)).status, 404);
      assert.equal((await unassign(call, organizer, 'wa_short')).status, 400);
    });
  });

  test('a swap (A to bob and B to eve, both wrong) is fixed end to end: unassign A, move B to bob, give A to eve', async () => {
    await withServer(ON, async ({ send, organizer, call, readDb }) => {
      await send(sender({ messageKey: 'wa:w1' }));
      await send(sender({ senderRef: OTHER, senderName: 'Other', senderPhone: '972508888888', messageKey: 'wa:w2' }));
      assert.equal((await assignTo(call, organizer, REF, 'bob')).status, 200);
      assert.equal((await assignTo(call, organizer, OTHER, 'eve')).status, 200);
      assert.equal((await assignTo(call, organizer, REF, 'eve')).status, 409, 'the swap alone cannot be done in one step');
      assert.equal((await unassign(call, organizer, REF)).status, 200);
      assert.equal((await assignTo(call, organizer, OTHER, 'bob')).status, 200);
      assert.equal((await assignTo(call, organizer, REF, 'eve')).status, 200);
      const owner = (ref) => readDb('SELECT username FROM photos WHERE sender_ref = ?', ref)[0].username;
      assert.equal(owner(REF), 'eve');
      assert.equal(owner(OTHER), 'bob');
    });
  });

  test('unassign is for an organizer\'s own session only: a member and the agent key are 403, no credentials 401, and nothing changes', async () => {
    await withServer(ON, async ({ send, organizer, member, agent, call, readDb }) => {
      await send(sender({ messageKey: 'wa:x1' }));
      assert.equal((await assignTo(call, organizer, REF, 'bob')).status, 200);
      assert.equal((await unassign(call, member, REF)).status, 403);
      assert.equal((await unassign(call, agent, REF)).status, 403);
      assert.equal((await unassign(call, {}, REF)).status, 401);
      assert.equal(readDb('SELECT username FROM whatsapp_senders WHERE sender_ref = ?', REF)[0].username, 'bob');
      assert.equal(readDb('SELECT username FROM photos WHERE sender_ref = ?', REF)[0].username, 'bob');
      const lists = [await call(member, '/api/photo-senders'), await call(agent, '/api/photo-senders')];
      assert.deepEqual(lists.map((r) => r.status), [403, 403]);
    });
  });

  test('deleting a sender\'s last photo erases their name and number; a removed member\'s assignment lapses and the sender waits again', async () => {
    await withServer(ON, async ({ send, organizer, agent, call, readDb }) => {
      const photoOf = async (key) => (await send(sender({ messageKey: key }))).body.photo.id;
      const first = await photoOf('wa:z1');
      const second = await photoOf('wa:z2');
      assert.equal((await call(organizer, `/api/photos/${first}`, { method: 'DELETE' })).status, 200);
      assert.equal(readDb('SELECT phone FROM whatsapp_senders WHERE sender_ref = ?', REF)[0].phone, '972501234567', 'a photo of theirs is still here');
      assert.equal((await call(organizer, `/api/photos/${second}`, { method: 'DELETE' })).status, 200);
      const [gone] = readDb('SELECT name, phone FROM whatsapp_senders WHERE sender_ref = ?', REF);
      assert.deepEqual({ name: gone.name, phone: gone.phone }, { name: null, phone: null }, 'no photo left, nothing kept');

      // Assigned to a member who is later removed: the next photo is the guest's again and the sender is pending, with fresh details.
      await send(sender({ messageKey: 'wa:z3' }));
      assert.equal((await call(organizer, `/api/photo-senders/${REF}/assign`, { method: 'POST', body: JSON.stringify({ username: 'bob' }) })).status, 200);
      assert.equal((await call(agent, '/api/agent/participants/bob', { method: 'DELETE' })).status, 200);
      const later = await send(sender({ messageKey: 'wa:z4', senderName: 'Dana Back', senderPhone: '972501112222' }));
      assert.equal(later.body.photo.guest, true);
      const [pending] = (await call(organizer, '/api/photo-senders')).body.senders;
      assert.equal(pending.id, REF, 'the sender is waiting for an organizer again');
      assert.equal(pending.phone, '972501112222');
    });
  });

  test('malformed sender fields are refused before any write, and never together with a link', async () => {
    await withServer(ON, async ({ send, album, files, readDb }) => {
      const bad = [
        { senderRef: 'wa_nope' }, { senderRef: 7 }, { senderPhone: '12' }, { senderPhone: '+972501234567' }, { senderPhone: '97250123456789012' },
        { senderName: 7 }, { senderRef: null }, { senderName: 'x', senderRef: null, senderPhone: null },
        { sender: '4242' }, { senderUsername: 'bob' },
      ];
      for (const [i, fields] of bad.entries()) assert.equal((await send(sender({ messageKey: `wa:bad${i}`, ...fields }))).status, 400, JSON.stringify(fields));
      assert.deepEqual(await album(), []);
      assert.deepEqual(files(), []);
      assert.equal(readDb('SELECT COUNT(*) AS n FROM whatsapp_senders')[0].n, 0, 'no sender record from a refused request');
    });
  });

  test('a name with markup or invisible characters is cleaned, and an old relay\'s body (no sender fields) still works', async () => {
    await withServer(ON, async ({ send, organizer, call }) => {
      assert.equal((await send(sender({ senderName: 'Dana\u200b <b>L</b>', messageKey: 'wa:s9' }))).status, 200);
      const [one] = (await call(organizer, '/api/photo-senders')).body.senders;
      assert.ok(!/[\u200b<>]/.test(one.name), one.name);
      assert.equal((await send({ sender: null, messageKey: 'wa:old1' })).status, 200, 'no sender fields at all is the old body');
    });
  });
});

// ── The trip's name from the dashboard (x-dashboard-user-pages S4) ──────────────────────────────────────────────────────────────
describe('the trip name, set by the control plane through the runtime gateway', () => {
  const rename = (call, internal, fields, headers) => call(headers ?? internal({ trip: null }), `${BASE}/trip-details`, { method: 'POST', body: JSON.stringify({ tripId: TRIP_ID, ...fields }) });

  test('the new name is what every member reads, in both languages; the second change replaces the first; nothing is written to the trip file', async () => {
    await withServer(ON, async ({ call, internal, member, readDb }) => {
      const before = (await call(member, '/api/config')).body.meta;
      const done = await rename(call, internal, { title: 'Alsace Christmas', updatedBy: 'user_chatowner001' });
      assert.equal(done.status, 200, done.text);
      assert.deepEqual(done.body, { ok: true, title: 'Alsace Christmas' });
      const meta = (await call(member, '/api/config')).body.meta;
      assert.equal(meta.title, 'Alsace Christmas');
      assert.equal(meta.title_en, 'Alsace Christmas');
      assert.notEqual(meta.title, before.title);
      assert.equal((await rename(call, internal, { title: 'Colmar, December' })).status, 200);
      assert.equal((await call(member, '/api/config')).body.meta.title, 'Colmar, December');
      const rows = readDb('SELECT title, updated_by, original_title, original_title_en FROM trip_details');
      assert.equal(rows.length, 1, 'one row, replaced');
      assert.equal(rows[0].title, 'Colmar, December');
      // What the trip file said is kept from the first edit, and the second edit does not replace it: the original can always come back.
      assert.deepEqual([rows[0].original_title, rows[0].original_title_en], [before.title, before.title_en ?? null]);
    });
  });

  test('only the exchange key for this trip may set it: no key, a wrong key, the agent key, a member and an organizer are 401, another trip 403, and the name stays', async () => {
    await withServer(ON, async ({ call, internal, member, organizer, agent }) => {
      const title = (await call(member, '/api/config')).body.meta.title;
      for (const headers of [{}, { 'x-api-key': 'wrong' }, agent, member, organizer]) {
        assert.equal((await rename(call, internal, { title: 'Hijacked' }, headers)).status, 401, JSON.stringify(Object.keys(headers)));
      }
      const other = await call(internal({ trip: null }), `${BASE}/trip-details`, { method: 'POST', body: JSON.stringify({ tripId: 'trip_other', title: 'Hijacked' }) });
      assert.equal(other.status, 403);
      assert.equal((await call(member, '/api/config')).body.meta.title, title, 'the name did not move');
    });
  });

  test('a name that is not text, is empty or one character, or carries markup or invisible characters is refused or cleaned, never stored raw', async () => {
    await withServer(ON, async ({ call, internal, member, readDb }) => {
      for (const bad of [{}, { title: 5 }, { title: null }, { title: '' }, { title: ' ' }, { title: 'x' }, { title: '\u200b\u202e' }]) {
        assert.equal((await rename(call, internal, bad)).status, 400, JSON.stringify(bad));
      }
      assert.equal(readDb('SELECT COUNT(*) AS n FROM trip_details')[0].n, 0, 'a refusal writes nothing');
      const cleaned = await rename(call, internal, { title: '<img src=x onerror=alert(1)>Alsace\u200b' + 'x'.repeat(200) });
      assert.equal(cleaned.status, 200);
      const stored = readDb('SELECT title FROM trip_details')[0].title;
      assert.ok(!/[<>\u200b]/.test(stored), stored);
      assert.ok([...stored].length <= 80, 'capped at 80 characters');
      assert.equal((await call(member, '/api/config')).body.meta.title, stored);
    });
  });
});
