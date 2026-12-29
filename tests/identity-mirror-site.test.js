/**
 * identity-mirror-site.test.js — the trip site's half of "one identity record for every message service"
 * (single-message-identity project, PR 5; spec section 5, "How the site learns identity").
 *
 *   PUT /api/internal/control-plane/identities   { tripId, identities: [ { channel, senderKey, username, state, firstSeen, lastSeen, lastPhotoAt, decidedBy } ] }
 *
 * Starts the REAL trip server with a control-plane identity manifest and a dedicated exchange key, and proves, with live requests and responses:
 *   - the gate: no key, a wrong key, the agent key, a member bearer, an ORGANIZER bearer and another trip's id never reach the table
 *     (401 / 403), with the switch off and on;
 *   - the switch: off, the route is 409 `feature_off` and writes nothing;
 *   - the payload rules: a username is stored only if it is an ACTIVE roster member (a removed one, a guest, an unknown one is refused and
 *     counted); a strict shape per channel (Telegram digits, `wa_`/`webu_` + 32 hex); unknown fields, a missing field, a duplicate, an array
 *     past the bound and a body of another shape are 400 and the stored set is left as it was; replace semantics, idempotent;
 *   - privacy: no response byte carries a sender key, a username or a time; no member-served route (config, the organizer's photo senders page,
 *     the member's own record) carries the table; the table is read by no route at all (PR 6a).
 * Sender keys here are obviously synthetic.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startTestServer, stopTestServer, stopTestServerKeepData, api, testDataDir } from './helpers/server.js';
import { freePort } from './helpers/port-guard.js';

const require = createRequire(new URL('../server/package.json', import.meta.url));
const Database = require('better-sqlite3');

const EXCHANGE_KEY = 'test-dedicated-exchange-key';
const AGENT_KEY = 'test-hermes-key';
const TRIP_ID = 'trip_identitymirror1';
const ROUTE = '/api/internal/control-plane/identities';
const WA = `wa_${'a1'.repeat(16)}`;
const WA2 = `wa_${'b2'.repeat(16)}`;
const WEB = `webu_${'c3'.repeat(16)}`;
const TG = '111222333';

let scratch;
let port;
let env;

const configure = (config) => {
  config.participants.push({ username: 'carol', name: 'קרול', name_en: 'Carol', age: 40, family: 'family-b', color: '#112233' });
  config.participants.push({ username: 'dave', name: 'דייב', name_en: 'Dave', age: 30, family: 'family-b', color: '#445566' });
};
const boot = (features, reuseData = false) => startTestServer(env, { configure: reuseData ? undefined : configure, features, reuseData });

before(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'identity-mirror-site-'));
  const manifest = join(scratch, 'identity.json');
  writeFileSync(manifest, JSON.stringify({ version: 1, tripId: TRIP_ID, owner: { userId: 'user_identitymirror1', username: 'alice' } }));
  port = await freePort();
  env = { PORT: String(port), CONTROL_PLANE_EXCHANGE_KEY: EXCHANGE_KEY, CONTROL_PLANE_IDENTITY_FILE: manifest };
  await boot({}); // the switch is NOT on: the first tests are the off path
});
after(async () => { stopTestServer(); rmSync(scratch, { recursive: true, force: true }); });

const url = (path) => `http://localhost:${port}${path}`;
const row = (over = {}) => ({ channel: 'whatsapp', senderKey: WA, username: 'carol', state: 'seen', firstSeen: '2026-12-01T10:00:00.000Z', lastSeen: '2026-12-04T10:00:00.000Z', lastPhotoAt: null, decidedBy: 'organizer', ...over });
const put = (identities, headers = { 'x-api-key': EXCHANGE_KEY }, tripId = TRIP_ID) => fetch(url(ROUTE), {
  method: 'PUT', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ tripId, identities }),
});
const putRaw = (body, headers = { 'x-api-key': EXCHANGE_KEY }) => fetch(url(ROUTE), {
  method: 'PUT', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body),
});
const withDb = (fn) => { const db = new Database(join(testDataDir(), 'trip.db')); try { return fn(db); } finally { db.close(); } };
const mirror = () => withDb((db) => db.prepare('SELECT channel, sender_key, username, state, first_seen, last_seen, last_photo_at, decided_by FROM identity_mirror ORDER BY channel, sender_key').all());
const token = async (username) => (await (await api('/api/auth/login', { method: 'POST', body: { username, password: '1234' } })).json()).token;

test('the gate: no key, a wrong key, the agent key, a member bearer, an organizer bearer and another trip id never reach the table (401/403), with the switch off', async () => {
  const member = await token('bob');
  const organizer = await token('alice');
  for (const [label, headers, status] of [
    ['no key', {}, 401],
    ['a wrong key', { 'x-api-key': 'not-the-key' }, 401],
    ['the agent key', { 'x-api-key': AGENT_KEY }, 401],
    ['a member bearer', { authorization: `Bearer ${member}` }, 401],
    ['an organizer bearer', { authorization: `Bearer ${organizer}` }, 401],
    ['an organizer bearer and the agent key', { authorization: `Bearer ${organizer}`, 'x-api-key': AGENT_KEY }, 401],
  ]) {
    const res = await put([row()], headers);
    assert.equal(res.status, status, label);
    console.log(`EVIDENCE PUT identities, ${label}: HTTP ${res.status} body=${await res.text()}`);
  }
  const other = await put([row()], { 'x-api-key': EXCHANGE_KEY }, 'trip_someoneelse01');
  assert.equal(other.status, 403, 'another trip id');
  console.log(`EVIDENCE PUT identities, another trip's id: HTTP ${other.status} body=${await other.text()}`);
  assert.deepEqual(mirror(), []);
});

test('the switch is off: 409 feature_off, nothing is stored (the route is the only writer and it is closed)', async () => {
  const res = await put([row()]);
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: 'feature_off' });
  assert.deepEqual(mirror(), []);
});

test('switched on: the gate still holds (401/403), and the exchange key stores the set; the answer is two counts and no key, name or time is in any byte of it', async () => {
  await stopTestServerKeepData();
  await boot({ single_identity: true }, true);
  const member = await token('bob');
  const organizer = await token('alice');
  for (const headers of [{}, { 'x-api-key': 'not-the-key' }, { 'x-api-key': AGENT_KEY }, { authorization: `Bearer ${member}` }, { authorization: `Bearer ${organizer}` }]) {
    assert.equal((await put([row()], headers)).status, 401);
  }
  assert.equal((await put([row()], { 'x-api-key': EXCHANGE_KEY }, 'trip_someoneelse01')).status, 403);
  assert.deepEqual(mirror(), [], 'nothing was written by any refused caller');

  const res = await put([
    row(),
    row({ senderKey: WA2, username: null, state: 'ignored', decidedBy: 'site', lastPhotoAt: '2026-12-03T09:00:00.000Z' }),
    row({ channel: 'telegram', senderKey: TG, username: 'dave', decidedBy: 'self' }),
    row({ channel: 'web', senderKey: WEB, username: 'bob', decidedBy: 'system' }),
  ]);
  const text = await res.text();
  console.log(`EVIDENCE PUT identities, the exchange key: HTTP ${res.status} body=${text}`);
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(text), { ok: true, stored: 4, refused: 0 });
  for (const secret of [WA, WA2, WEB, TG, 'carol', 'dave', 'bob', '2026-12']) assert.ok(!text.includes(secret), `${secret} is in no response byte`);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const stored = mirror();
  assert.equal(stored.length, 4);
  assert.deepEqual(stored.find((r) => r.sender_key === TG), { channel: 'telegram', sender_key: TG, username: 'dave', state: 'seen', first_seen: '2026-12-01T10:00:00.000Z', last_seen: '2026-12-04T10:00:00.000Z', last_photo_at: null, decided_by: 'self' });
  assert.equal(stored.find((r) => r.sender_key === WA2).state, 'ignored');
});

test('replace, idempotent: the same body twice leaves the same rows; a smaller set removes what it leaves out; the empty set clears', async () => {
  const body = [row(), row({ senderKey: WA2, username: 'dave' })];
  assert.equal((await put(body)).status, 200);
  const first = mirror();
  assert.equal((await put(body)).status, 200);
  assert.deepEqual(mirror(), first);
  assert.equal(first.length, 2);
  assert.equal((await put([row()])).status, 200);
  assert.deepEqual(mirror().map((r) => r.sender_key), [WA]);
  const cleared = await put([]);
  assert.deepEqual(await cleared.json(), { ok: true, stored: 0, refused: 0 });
  assert.deepEqual(mirror(), []);
});

test('a username is stored only for an ACTIVE roster member: an unknown and a removed one are refused (the row is not stored) and counted; the guest account is refused by shape', async () => {
  withDb((db) => db.prepare("UPDATE users SET removed_at = datetime('now') WHERE username = 'dave'").run());
  const res = await put([
    row({ username: 'carol' }),
    row({ senderKey: WA2, username: 'dave' }), // removed on the site
    row({ channel: 'telegram', senderKey: TG, username: 'nobody' }), // not on the roster
  ]);
  const text = await res.text();
  console.log(`EVIDENCE PUT identities, two names the roster cannot vouch for: HTTP ${res.status} body=${text}`);
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(text), { ok: true, stored: 1, refused: 2 });
  assert.deepEqual(mirror().map((r) => [r.sender_key, r.username]), [[WA, 'carol']]);
  for (const name of ['dave', 'nobody']) assert.ok(!text.includes(name));
  // The site's guest account is not a roster handle at all: refused by shape, before the roster is asked.
  assert.equal((await put([row({ channel: 'web', senderKey: WEB, username: '_guest' })])).status, 400);
  assert.deepEqual(mirror().map((r) => [r.sender_key, r.username]), [[WA, 'carol']]);
  withDb((db) => db.prepare("UPDATE users SET removed_at = NULL WHERE username = 'dave'").run());
});

test('a request with any wrong shape is 400 and leaves the stored set exactly as it was; nothing in the answer says which field', async () => {
  assert.equal((await put([row()])).status, 200);
  const before = mirror();
  const many = (n) => Array.from({ length: n }, (_, i) => row({ senderKey: `wa_${i.toString(16).padStart(32, '0')}`, username: null }));
  for (const [label, body] of [
    ['an unknown field in the body', { tripId: TRIP_ID, identities: [row()], extra: 1 }],
    ['no tripId in the body (the gate refuses it before the route reads anything)', { identities: [row()] }],
    ['an unknown field in a row', { tripId: TRIP_ID, identities: [{ ...row(), phone: '0000' }] }],
    ['a row with a missing field', { tripId: TRIP_ID, identities: [(({ decidedBy, ...rest }) => rest)(row())] }],
    ['an unknown channel', { tripId: TRIP_ID, identities: [row({ channel: 'email' })] }],
    ['a prototype name as a channel', { tripId: TRIP_ID, identities: [row({ channel: 'constructor' })] }],
    ['a WhatsApp key that is not wa_+32 hex', { tripId: TRIP_ID, identities: [row({ senderKey: 'wa_short' })] }],
    ['a Telegram key on a WhatsApp row', { tripId: TRIP_ID, identities: [row({ senderKey: TG })] }],
    ['a wa_ key on a web row', { tripId: TRIP_ID, identities: [row({ channel: 'web', senderKey: WA })] }],
    ['a phone number as a sender key', { tripId: TRIP_ID, identities: [row({ channel: 'telegram', senderKey: '+972541234567' })] }],
    ['a username that is not a roster handle', { tripId: TRIP_ID, identities: [row({ username: 'Carol K' })] }],
    ['an unknown state', { tripId: TRIP_ID, identities: [row({ state: 'gone' })] }],
    ['an unknown decider', { tripId: TRIP_ID, identities: [row({ decidedBy: 'owner' })] }],
    ['a time that is not an ISO instant', { tripId: TRIP_ID, identities: [row({ lastSeen: 'yesterday' })] }],
    ['a date without a time', { tripId: TRIP_ID, identities: [row({ firstSeen: '2026-12-01' })] }],
    ['the same sender twice', { tripId: TRIP_ID, identities: [row(), row({ username: 'dave' })] }],
    ['an identities that is not an array', { tripId: TRIP_ID, identities: { a: 1 } }],
    ['a null row', { tripId: TRIP_ID, identities: [null] }],
    ['an array past the bound (501)', { tripId: TRIP_ID, identities: many(501) }],
  ]) {
    const res = await putRaw(body);
    const status = res.status;
    const text = await res.text();
    assert.equal(status, label.startsWith('no tripId') ? 403 : 400, `${label}: ${status} ${text}`);
    assert.ok(!text.includes('carol') && !text.includes(WA), label);
    assert.deepEqual(mirror(), before, `${label}: the stored set is untouched`);
  }
  assert.equal((await putRaw('not json')).status, 400);
  assert.equal((await put(many(500))).status, 200, 'exactly 500 rows is allowed');
  assert.equal(mirror().length, 500);
  assert.equal((await put([])).status, 200);
});

test('no route serves the table: not the config, not the organizer\'s Photo senders page, not a member\'s own record; and the source reads it in exactly one place (the photo route\'s `mirroredSenderDecision`, PR 6a)', async () => {
  assert.equal((await put([row(), row({ channel: 'telegram', senderKey: TG, username: 'dave' }), row({ channel: 'web', senderKey: WEB, username: 'bob' })])).status, 200);
  const member = await token('bob');
  const organizer = await token('alice');
  const probes = [];
  for (const [label, token_] of [['a member', member], ['an organizer', organizer], ['nobody', null]]) {
    for (const path of ['/api/config', '/api/config/warnings', '/api/auth/me', '/api/participants', '/api/photo-senders', '/api/photo-senders?ignored=1', '/api/health']) {
      const res = await fetch(url(path), { headers: token_ ? { authorization: `Bearer ${token_}` } : {} });
      probes.push(`${label} ${path} ${res.status}`);
      const text = await res.text();
      for (const secret of [WA, WEB, TG, 'identity_mirror', 'senderKey']) assert.ok(!text.includes(secret), `${label} ${path} carries ${secret}`);
    }
  }
  console.log(`EVIDENCE no member-served route carries the mirror: ${probes.join('; ')}`);
  // The only statements that name the table: its creation, the route's own DELETE + INSERT, and ONE read: the photo route's (PR 6a), which returns a
  // decision about one WhatsApp sender to the control plane's own caller and serves no row (the photo response carries a photo's username and guest flag).
  const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'server.js'), 'utf8');
  const uses = source.split('\n').filter((line) => /identity_mirror/.test(line) && !/^\s*(\/\/|\*)/.test(line));
  const selects = uses.filter((line) => /SELECT/i.test(line));
  assert.equal(selects.length, 1, `exactly one select from identity_mirror: ${uses.join(' | ')}`);
  assert.match(selects[0], /channel = 'whatsapp' AND sender_key = \?/, 'and it reads one WhatsApp sender by its key');
  assert.ok(source.slice(source.indexOf('function mirroredSenderDecision')).split('\n}\n')[0].includes(selects[0].trim()), 'inside mirroredSenderDecision');
  assert.equal((await put([])).status, 200);
});
