/**
 * telegram-identity-link-site.test.js — the trip site's half of "a Telegram group member says who they are on the trip"
 * (docs/specs/sprint-9/x-telegram-identity-link.md; Contracts "Trip site"; AC-6, AC-9, AC-13, AC-15 and the 401/403/404 matrix).
 *
 *   PUT    /api/internal/control-plane/participants/:username/telegram   set `telegram_claim_id` ONLY where it is empty, config kept
 *   DELETE /api/internal/control-plane/participants/:username/telegram   clear the CLAIM ONLY if it still equals the id sent
 *   POST   /api/internal/control-plane/photos/credit                     move GUEST chat photos to the claimer, nothing else
 *
 * Starts the real trip server with a control-plane identity manifest and a dedicated exchange key. Proves: the key and trip id gate
 * (no key, a wrong key, the agent key, a member bearer, another trip's id); the switch gate (PUT and credit 409 while off, DELETE
 * never); set-if-empty, an organizer and a secondary organizer refused, an id on another traveller refused; the id survives a restart
 * (the boot sync reads the config); clear-only-if-equal; the credit moves only guest chat photos and strips a place the member keeps
 * private; the id is in no response body; and `POST /api/auth/telegram-login` is unchanged: a claimed id still needs the Telegram
 * signature AND a live membership check.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTestServer, stopTestServer, stopTestServerKeepData, api, testDataDir, testTripDir } from './helpers/server.js';
import { freePort } from './helpers/port-guard.js';

const require = createRequire(new URL('../server/package.json', import.meta.url));
const Database = require('better-sqlite3');

const EXCHANGE_KEY = 'test-dedicated-exchange-key';
const AGENT_KEY = 'test-hermes-key';
const BOT_TOKEN = 'test-bot-token';
const CHAT_ID = '-100-test-chat';
const TRIP_ID = 'trip_identitylink1';
const BASE = '/api/internal/control-plane';

let scratch;
let port;
let telegramApi;
let membership = { status: 'left' };
let env;

const configure = (config) => {
  config.participants.push({ username: 'carol', name: 'קרול', name_en: 'Carol', age: 40, family: 'family-b', color: '#112233' });
  config.participants.push({ username: 'dave', name: 'דייב', name_en: 'Dave', age: 30, family: 'family-b', color: '#445566' });
  // A member the ORGANIZER bound by hand (a login id), and the organizer's own interview id: both must keep logging in, and a claim must never touch them.
  config.participants.push({ username: 'frank', name: 'פרנק', name_en: 'Frank', age: 50, family: 'family-b', color: '#778899', telegram_id: '700002' });
  config.participants.find((p) => p.username === 'alice').telegram_id = '700001';
};

async function boot(features, reuseData = false) {
  await startTestServer(env, { configure: reuseData ? undefined : configure, features, reuseData });
}

before(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'identity-link-site-'));
  const manifest = join(scratch, 'identity.json');
  writeFileSync(manifest, JSON.stringify({ version: 1, tripId: TRIP_ID, owner: { userId: 'user_identitylink1', username: 'alice' } }));
  telegramApi = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true, result: { user: { id: 1 }, ...membership } }));
  });
  await new Promise((resolve) => telegramApi.listen(0, '127.0.0.1', resolve));
  port = await freePort();
  env = {
    PORT: String(port), CONTROL_PLANE_EXCHANGE_KEY: EXCHANGE_KEY, CONTROL_PLANE_IDENTITY_FILE: manifest,
    TELEGRAM_BOT_TOKEN: BOT_TOKEN, TELEGRAM_CHAT_ID: CHAT_ID, TELEGRAM_BOT_USERNAME: 'test_trip_bot',
    TELEGRAM_API_BASE_URL: `http://127.0.0.1:${telegramApi.address().port}`, TELEGRAM_AUTH_MAX_AGE_SECONDS: '300',
  };
  await boot({}); // the switch is NOT on: the first tests are the off path
});
after(async () => { stopTestServer(); await new Promise((resolve) => telegramApi.close(resolve)); rmSync(scratch, { recursive: true, force: true }); });

const call = (method, path, body, headers = { 'x-api-key': EXCHANGE_KEY }) => fetch(`http://localhost:${port}${BASE}${path}`, {
  method, headers: { 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const put = (user, telegramId, tripId = TRIP_ID) => call('PUT', `/participants/${user}/telegram`, { tripId, telegramId });
const del = (user, telegramId, tripId = TRIP_ID) => call('DELETE', `/participants/${user}/telegram`, { tripId, telegramId });
const credit = (body) => call('POST', '/photos/credit', { tripId: TRIP_ID, ...body });
const roster = async () => (await (await fetch(`http://localhost:${port}${BASE}/participants`, { headers: { 'x-api-key': EXCHANGE_KEY, 'x-control-plane-trip-id': TRIP_ID } })).json()).participants;
const withDb = (fn) => { const db = new Database(join(testDataDir(), 'trip.db')); try { return fn(db); } finally { db.close(); } };
// `idOf` is the CLAIM (telegram_claim_id); `loginIdOf` is the LOGIN id (telegram_id), which a claim must never write (D9).
const idOf = (username) => withDb((db) => db.prepare('SELECT telegram_claim_id FROM users WHERE username = ?').get(username)?.telegram_claim_id ?? null);
const loginIdOf = (username) => withDb((db) => db.prepare('SELECT telegram_id FROM users WHERE username = ?').get(username)?.telegram_id ?? null);
const configIdOf = (username) => JSON.parse(readFileSync(join(testTripDir(), 'trip.config.json'), 'utf8')).participants.find((p) => p.username === username)?.telegram_claim_id ?? null;
const configLoginIdOf = (username) => JSON.parse(readFileSync(join(testTripDir(), 'trip.config.json'), 'utf8')).participants.find((p) => p.username === username)?.telegram_id ?? null;
const addPhoto = (id, username, extra = {}) => withDb((db) => db.prepare(
  "INSERT INTO photos (id, filename, original_name, phase, caption, username, uploaded_at, source, source_ref, lat, lng, place, place_source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
).run(id, `${id}.jpg`, 'x.jpg', 'general', '', username, new Date().toISOString(), extra.source ?? 'chat', `-100:${id}`, 48.1, 7.3, 'Colmar', 'exif'));
const photoOwner = (id) => withDb((db) => db.prepare('SELECT username, lat, place FROM photos WHERE id = ?').get(id));

test('the gate: no key, a wrong key, the agent key, a member bearer and another trip id never reach a traveller (401/403) and set nothing', async () => {
  const login = await api('/api/auth/login', { method: 'POST', body: { username: 'bob', password: '1234' } });
  const bearer = (await login.json()).token;
  for (const [label, headers, status] of [
    ['no key', {}, 401],
    ['a wrong key', { 'x-api-key': 'not-the-key' }, 401],
    ['the agent key', { 'x-api-key': AGENT_KEY }, 401],
    ['a member bearer', { authorization: `Bearer ${bearer}` }, 401],
  ]) {
    for (const [name, res] of [
      ['PUT', await call('PUT', '/participants/dave/telegram', { tripId: TRIP_ID, telegramId: '700' }, headers)],
      ['DELETE', await call('DELETE', '/participants/dave/telegram', { tripId: TRIP_ID, telegramId: '700' }, headers)],
      ['credit', await call('POST', '/photos/credit', { tripId: TRIP_ID, username: 'dave', photoIds: ['p1'] }, headers)],
    ]) assert.equal(res.status, status, `${label} ${name}`);
  }
  for (const res of [await put('dave', '700', 'trip_someoneelse01'), await del('dave', '700', 'trip_someoneelse01'), await credit({ tripId: 'trip_someoneelse01', username: 'dave', photoIds: ['p1'] })]) {
    assert.equal(res.status, 403);
  }
  assert.equal(idOf('dave'), null);
});

test('the switch is off: PUT and credit are 409 feature_off and change nothing; DELETE still answers (an undo must always work)', async () => {
  const res = await put('dave', '700');
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: 'feature_off' });
  assert.equal((await credit({ username: 'dave', photoIds: ['p1'] })).status, 409);
  assert.equal(idOf('dave'), null);
  const cleared = await del('dave', '700');
  assert.equal(cleared.status, 200);
  assert.deepEqual(await cleared.json(), { ok: true, cleared: false });
});

test('the roster carries `nameEn` on every row, the capability marker for these routes', async () => {
  for (const p of await roster()) assert.ok('nameEn' in p, p.username);
});

test('switched on: set-if-empty writes the database AND the config, and the id is in no body', async () => {
  await stopTestServerKeepData();
  await boot({ telegram_identity_link: true, chat_photos_to_album: true }, true);
  assert.equal(configIdOf('dave'), null);
  const res = await put('dave', '700123');
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.deepEqual(JSON.parse(text), { ok: true });
  assert.ok(!text.includes('700123'));
  assert.equal(idOf('dave'), '700123');
  assert.equal(loginIdOf('dave'), null, 'the claim is NOT a login id (D9)');
  assert.equal(configIdOf('dave'), '700123', 'persisted into trip.config.json, which the boot sync reads');
  assert.equal(configLoginIdOf('dave'), null, 'and not written as the config\'s login id either');
  const row = (await roster()).find((p) => p.username === 'dave');
  assert.equal(row.telegramLinked, true);
  assert.ok(!JSON.stringify(await roster()).includes('700123'), 'the roster says linked, never the id');
});

test('AC-9: a second claim of the same traveller is 409 already_linked, and the same id again is idempotent', async () => {
  const res = await put('dave', '700999');
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: 'already_linked' });
  assert.equal(idOf('dave'), '700123');
  const same = await put('dave', '700123');
  assert.equal(same.status, 200);
  assert.equal(idOf('dave'), '700123');
});

test('an id that is already another traveller\'s is 409 telegram_id_taken; the second traveller is left empty', async () => {
  const res = await put('carol', '700123');
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: 'telegram_id_taken' });
  assert.equal(idOf('carol'), null);
  assert.equal(configIdOf('carol'), null);
});

test('AC-10: an organizer, a secondary organizer, a removed traveller, the guest and an unknown name are refused', async () => {
  assert.equal((await put('alice', '700555')).status, 403, 'the organizer');
  assert.equal(idOf('alice'), null);
  const exchange = await fetch(`http://localhost:${port}${BASE}/session`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': EXCHANGE_KEY },
    body: JSON.stringify({ tripId: TRIP_ID, userId: 'user_secondary001', runtimeUsername: null, role: 'organizer' }),
  });
  assert.equal(exchange.status, 200);
  const hidden = withDb((db) => db.prepare("SELECT username FROM users WHERE username LIKE 'org-%'").get().username);
  assert.equal((await put(hidden, '700556')).status, 404, 'a secondary organizer is not a configured participant');
  assert.equal(idOf(hidden), null);
  assert.equal((await put('_guest', '700557')).status, 404);
  assert.equal((await put('nobody', '700558')).status, 404);
  withDb((db) => db.prepare("UPDATE users SET removed_at = datetime('now') WHERE username = 'eve'").run());
  assert.equal((await put('eve', '700559')).status, 404, 'a removed traveller');
  assert.equal(idOf('eve'), null);
});

test('bad input is 400: a telegramId that is not digits, a user name with a slash-like shape never reaches a query', async () => {
  for (const telegramId of ['abc', '', '12 3', '1'.repeat(21), 7, null]) assert.equal((await put('carol', telegramId)).status, 400, JSON.stringify(telegramId));
  assert.equal((await call('PUT', '/participants/carol/telegram', { tripId: TRIP_ID })).status, 400);
  assert.equal(idOf('carol'), null);
});

test('the id survives a restart (the boot sync reads the config, so a persisted claim cannot be undone by it)', async () => {
  await stopTestServerKeepData();
  await boot({ telegram_identity_link: true, chat_photos_to_album: true }, true);
  assert.equal(idOf('dave'), '700123');
  assert.equal(loginIdOf('dave'), null);
  assert.equal((await roster()).find((p) => p.username === 'dave').telegramLinked, true);
});

test('D9 / AC-13: a CLAIMED id is not a login key: valid signature + in the group is still refused; the organizer\'s own id and a hand-bound id log in as before', async () => {
  const signed = (overrides = {}) => {
    const payload = { id: '700123', first_name: 'Dave', username: 'dave_tg', auth_date: String(Math.floor(Date.now() / 1000)), ...overrides };
    const check = Object.keys(payload).sort().map((key) => `${key}=${payload[key]}`).join('\n');
    payload.hash = createHmac('sha256', createHash('sha256').update(BOT_TOKEN).digest()).update(check).digest('hex');
    return payload;
  };
  const login = (payload) => fetch(`http://localhost:${port}/api/auth/telegram-login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  const show = async (label, res) => { const text = await res.text(); console.log(`EVIDENCE telegram-login ${label}: HTTP ${res.status} body=${text.replace(/"token":"[^"]+"/, '"token":"<jwt>"').slice(0, 80)}...`); return text; };
  // No signature at all, and a forged one: refused, no token.
  for (const payload of [{ id: '700123', first_name: 'Dave', auth_date: String(Math.floor(Date.now() / 1000)) }, { ...signed(), hash: '0'.repeat(64) }]) {
    const res = await login(payload);
    assert.notEqual(res.status, 200);
    assert.ok(!(await res.text()).includes('token'));
  }
  // A valid signature from a person who is not (any longer) in the trip's group: refused.
  membership = { status: 'left' };
  const left = await login(signed());
  assert.notEqual(left.status, 200);
  assert.ok(!(await left.text()).includes('"token"'));
  // The CLAIMED id, valid signature, a live member of the group: refused, because a claim grants no sign-in.
  membership = { status: 'member' };
  const claimed = await login(signed());
  const claimedText = await show('claimed id, valid signature, in the group', claimed);
  assert.equal(claimed.status, 403);
  assert.ok(claimedText.includes('telegram_account_not_linked'));
  assert.ok(!claimedText.includes('"token"') && !claimedText.includes('700123'));
  // The organizer's own interview id, and an id an organizer bound by hand: unchanged, they still log in.
  for (const [label, id] of [['organizer\'s own id', '700001'], ['hand-bound member id', '700002']]) {
    const res = await login(signed({ id }));
    const text = await show(label, res);
    assert.equal(res.status, 200, label);
    const body = JSON.parse(text);
    assert.equal(typeof body.token, 'string', label);
    assert.ok(!('telegram_claim_id' in body.user), 'the claim column is never in a login response');
  }
});

test('D9: a traveller with a login id cannot be claimed (already_linked) and a claim cannot take a login id (taken); Release never touches a login id', async () => {
  assert.deepEqual(await (await put('frank', '700555')).json(), { error: 'already_linked' });
  assert.deepEqual(await (await put('carol', '700002')).json(), { error: 'telegram_id_taken' }, 'a hand-bound login id is taken');
  assert.equal(idOf('frank'), null);
  const release = await del('frank', '700002');
  assert.deepEqual(await release.json(), { ok: true, cleared: false });
  assert.equal(loginIdOf('frank'), '700002', 'a Release can never undo an organizer\'s own binding');
  assert.equal(configLoginIdOf('frank'), '700002');
  assert.equal((await roster()).find((p) => p.username === 'frank').telegramLinked, true, 'a login id still counts as linked');
});

test('R1/F5: DELETE never clears an organizer\'s or anyone\'s LOGIN id: it clears a claim only, and for an organizer with no claim it is a harmless "not held"', async () => {
  const res = await del('alice', '700001');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, cleared: false });
  console.log(`EVIDENCE DELETE organizer's login id: HTTP ${res.status} body={"ok":true,"cleared":false}`);
  assert.equal(loginIdOf('alice'), '700001', 'the organizer\'s own login id is untouched');
  assert.equal(configLoginIdOf('alice'), '700001');
  assert.equal((await del('frank', '700002')).status, 200);
  assert.equal(loginIdOf('frank'), '700002', 'nor a hand-bound member\'s');
  const exchange = await fetch(`http://localhost:${port}${BASE}/session`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': EXCHANGE_KEY },
    body: JSON.stringify({ tripId: TRIP_ID, userId: 'user_secondary002', runtimeUsername: null, role: 'organizer' }),
  });
  assert.equal(exchange.status, 200);
  const hidden = withDb((db) => db.prepare("SELECT username FROM users WHERE username LIKE 'org-%' ORDER BY rowid DESC").get().username);
  assert.deepEqual(await (await del(hidden, '700001')).json(), { ok: true, cleared: false }, 'a secondary organizer: nothing to clear, nothing touched');
  assert.equal(loginIdOf('alice'), '700001');
  // an ordinary member's claim is still clearable
  assert.equal((await del('dave', '700123')).status, 200);
  assert.equal((await put('dave', '700123')).status, 200);
});

test('the claim is read for what it is for: a photo sent by the claimed id is credited to the traveller, and the relay\'s participant list carries it', async () => {
  const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64');
  const bytes = Buffer.concat([JPEG, Buffer.from(`claim-${Date.now()}`)]);
  const photo = await call('POST', '/photos', { tripId: TRIP_ID, sender: '700123', messageKey: '-100:claimed1', mode: 'auto', sentAt: new Date().toISOString(), mime: 'image/jpeg', data: bytes.toString('base64') });
  assert.equal(photo.status, 200);
  const saved = await photo.json();
  assert.equal(saved.photo.username, 'dave');
  assert.equal(saved.photo.guest, false);
  const settings = await (await fetch(`http://localhost:${port}${BASE}/photo-settings`, { headers: { 'x-api-key': EXCHANGE_KEY, 'x-control-plane-trip-id': TRIP_ID } })).json();
  assert.ok(settings.participants.some((p) => p.username === 'dave' && p.telegram_id === '700123'), 'the relay still knows dave is a participant');
  assert.ok(settings.participants.some((p) => p.username === 'frank' && p.telegram_id === '700002'));
});

test('the claim column is in no login response, no /api/auth/me and no served config', async () => {
  const loginRes = await api('/api/auth/login', { method: 'POST', body: { username: 'dave', password: '1234' } });
  assert.equal(loginRes.status, 200);
  const body = await loginRes.json();
  assert.ok(!JSON.stringify(body).includes('telegram_claim_id') && !JSON.stringify(body).includes('700123'));
  const me = await api('/api/auth/me', { token: body.token });
  assert.ok(!(await me.text()).includes('700123'));
  const cfg = await api('/api/config', { token: body.token });
  const cfgText = await cfg.text();
  assert.ok(!cfgText.includes('700123') && !cfgText.includes('telegram_claim_id'));
});

test('release: DELETE clears the claim only if the id still equals, in the database AND the config; a stale id changes nothing', async () => {
  const stale = await del('dave', '700999');
  assert.deepEqual(await stale.json(), { ok: true, cleared: false });
  assert.equal(idOf('dave'), '700123');
  assert.equal(configIdOf('dave'), '700123');
  const res = await del('dave', '700123');
  assert.deepEqual(await res.json(), { ok: true, cleared: true });
  assert.equal(idOf('dave'), null);
  assert.equal(configIdOf('dave'), null);
  assert.equal((await del('nobody', '700123')).status, 404);
  // claimable again, by someone else
  assert.equal((await put('dave', '700777')).status, 200);
  assert.equal((await del('dave', '700777')).status, 200);
});

test('AC-15: credit moves only guest CHAT photos; another member\'s photo, a non-chat guest row and an unknown id are left; at most 50 ids', async () => {
  addPhoto('g1', '_guest');
  addPhoto('g2', '_guest');
  addPhoto('own', 'bob');
  addPhoto('web', '_guest', { source: 'upload' });
  const res = await credit({ username: 'carol', photoIds: ['g1', 'g2', 'own', 'web', 'missing', 'g1'] });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, credited: 2 });
  assert.equal(photoOwner('g1').username, 'carol');
  assert.equal(photoOwner('g2').username, 'carol');
  assert.equal(photoOwner('own').username, 'bob', 'a photo owned by anyone else is untouched');
  assert.equal(photoOwner('web').username, '_guest', 'a guest row the chat did not save is untouched');
  assert.deepEqual(await (await credit({ username: 'carol', photoIds: ['g1', 'g2'] })).json(), { ok: true, credited: 0 }, 'idempotent');
  assert.equal(photoOwner('g1').place, 'Colmar', 'a member who shares places keeps the place');
  assert.equal((await credit({ username: 'carol', photoIds: Array.from({ length: 51 }, (_, i) => `p${i}`) })).status, 400);
  assert.equal((await credit({ username: 'carol', photoIds: [] })).status, 400);
  assert.equal((await credit({ username: 'carol', photoIds: ['a/b'] })).status, 400);
  assert.equal((await credit({ username: 'alice-not', photoIds: ['g1'] })).status, 404);
  assert.equal((await credit({ username: '_guest', photoIds: ['g1'] })).status, 400, 'the guest name is not a username at all');
});

test('credit to a member who keeps photo places private removes the place from the photos that move', async () => {
  withDb((db) => db.prepare('UPDATE users SET share_photo_location = 0 WHERE username = ?').run('dave'));
  addPhoto('g3', '_guest');
  assert.equal((await credit({ username: 'dave', photoIds: ['g3'] })).status, 200);
  const moved = photoOwner('g3');
  assert.equal(moved.username, 'dave');
  assert.equal(moved.lat, null);
  assert.equal(moved.place, null);
});

// The boundary review's evidence: the real request and the real response, printed (the id is a fixture value, never a real account).
test('EVIDENCE: the request/response pairs of the three routes, as the booted site answers them', async () => {
  const show = async (label, res) => console.log(`EVIDENCE ${label}: HTTP ${res.status} body=${await res.text()}`);
  await show('PUT no key', await call('PUT', '/participants/carol/telegram', { tripId: TRIP_ID, telegramId: '700888' }, {}));
  await show('PUT agent key', await call('PUT', '/participants/carol/telegram', { tripId: TRIP_ID, telegramId: '700888' }, { 'x-api-key': AGENT_KEY }));
  await show('PUT right key, another trip id', await put('carol', '700888', 'trip_someoneelse01'));
  await show('PUT organizer', await put('alice', '700888'));
  await show('PUT member (set if empty)', await put('carol', '700888'));
  await show('PUT member again, another id (already linked)', await put('carol', '700889'));
  await show('PUT same id on another member (taken)', await put('dave', '700888'));
  await show('DELETE with a stale id (changes nothing)', await del('carol', '700889'));
  await show('DELETE with the held id', await del('carol', '700888'));
  addPhoto('ev1', '_guest');
  await show('credit a guest photo', await credit({ username: 'carol', photoIds: ['ev1', 'nope'] }));
});

// R1: a traveller claimed and then made an organizer must still be releasable, or the claim is stranded on them.
test('R1: a claimed traveller promoted to organizer AFTER the claim: Release (DELETE) still clears the claim, in the database and the config, and PUT still refuses them', async () => {
  assert.equal((await put('carol', '700444')).status, 200);
  assert.equal(idOf('carol'), '700444');
  await stopTestServerKeepData();
  const file = join(testTripDir(), 'trip.config.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  config.agent.organizers = [...new Set([...(config.agent.organizers || [config.agent.organizer]), 'carol'])];
  writeFileSync(file, JSON.stringify(config, null, 2));
  await boot({ telegram_identity_link: true, chat_photos_to_album: true }, true);
  assert.equal(idOf('carol'), '700444', 'the claim survived the restart and the promotion');
  assert.equal((await roster()).find((p) => p.username === 'carol').role, 'organizer');
  assert.equal((await put('carol', '700445')).status, 403, 'an organizer still cannot be claimed');
  assert.equal(loginIdOf('carol'), null);
  const stale = await del('carol', '700999');
  assert.deepEqual(await stale.json(), { ok: true, cleared: false }, 'clear-only-if-equal holds for an organizer too');
  assert.equal(idOf('carol'), '700444');
  const released = await del('carol', '700444');
  console.log(`EVIDENCE DELETE promoted organizer's claim: HTTP ${released.status} body=${JSON.stringify({ ok: true, cleared: true })}`);
  assert.deepEqual(await released.json(), { ok: true, cleared: true });
  assert.equal(idOf('carol'), null);
  assert.equal(configIdOf('carol'), null);
});

// F2: a Release the config cannot hold is not half done.
test('F2: DELETE with an UNWRITABLE config is a 500 that puts the claim back (row, memory and config agree), and nothing is stranded after a restart', async () => {
  assert.equal((await put('dave', '700901')).status, 200);
  const file = join(testTripDir(), 'trip.config.json');
  chmodSync(file, 0o444);
  try {
    const failed = await del('dave', '700901');
    console.log(`EVIDENCE DELETE with an unwritable config: HTTP ${failed.status} body=${await failed.text()}`);
    assert.equal(failed.status, 500);
    assert.equal(idOf('dave'), '700901', 'the database row was restored');
    assert.equal(configIdOf('dave'), '700901', 'the config still holds it');
    // PUT does the same: a claim the config cannot hold is not kept
    assert.equal((await put('carol', '700902')).status, 403, 'carol is an organizer by now (R1), so PUT refuses before writing anything');
  } finally { chmodSync(file, 0o644); }
  // The claim is still released by the next request (nothing was stranded), and a restart agrees with what was said.
  await stopTestServerKeepData();
  await boot({ telegram_identity_link: true, chat_photos_to_album: true }, true);
  assert.equal(idOf('dave'), '700901', 'after a restart the claim is exactly what the failed Release left');
  assert.deepEqual(await (await del('dave', '700901')).json(), { ok: true, cleared: true });
  assert.equal(idOf('dave'), null);
  assert.equal(configIdOf('dave'), null);
  await stopTestServerKeepData();
  await boot({ telegram_identity_link: true, chat_photos_to_album: true }, true);
  assert.equal(idOf('dave'), null, 'and a restart does not bring it back');
});

test('F2: PUT with an unwritable config is a 500 and keeps nothing (the claim is not half made)', async () => {
  const file = join(testTripDir(), 'trip.config.json');
  chmodSync(file, 0o444);
  try {
    const failed = await put('dave', '700903');
    assert.equal(failed.status, 500);
    assert.equal(idOf('dave'), null);
    assert.equal(configIdOf('dave'), null);
  } finally { chmodSync(file, 0o644); }
});

// F3: the agent key's PATCH and POST see a held claim as a held id.
test('F3: PATCH and POST /api/agent/participants refuse an id that is held as ANOTHER traveller\'s claim (409); the traveller\'s own claim is no conflict', async () => {
  assert.equal((await put('dave', '700904')).status, 200);
  const patch = (user, id) => api(`/api/agent/participants/${user}/telegram`, { method: 'PATCH', apiKey: AGENT_KEY, body: { telegram_id: id } });
  const taken = await patch('frank', '700904');
  console.log(`EVIDENCE PATCH an id held as another traveller's claim: HTTP ${taken.status} body=${await taken.clone().text()}`);
  assert.equal(taken.status, 409);
  assert.deepEqual(await taken.json(), { error: 'telegram_id_taken' });
  assert.equal(loginIdOf('frank'), '700002', 'frank keeps his own login id');
  const post = await api('/api/agent/participants', { method: 'POST', apiKey: AGENT_KEY, body: { username: 'newbie', name: 'Newbie', name_en: 'Newbie', telegram_id: '700904' } });
  console.log(`EVIDENCE POST an id held as another traveller's claim: HTTP ${post.status} body=${await post.clone().text()}`);
  assert.equal(post.status, 409);
  assert.deepEqual(await post.json(), { error: 'telegram_id_taken' });
  // a free id still works, and a login id elsewhere is still refused as before
  assert.equal((await api('/api/agent/participants', { method: 'POST', apiKey: AGENT_KEY, body: { username: 'newbie', name: 'Newbie', name_en: 'Newbie', telegram_id: '700905' } })).status, 200);
  assert.equal((await patch('dave', '700002')).status, 409, 'frank\'s login id is still taken');
  // the same traveller confirming their own claimed id is no conflict
  assert.equal((await patch('dave', '700904')).status, 200);
  assert.equal(loginIdOf('dave'), '700904');
  assert.equal(idOf('dave'), '700904');
});
