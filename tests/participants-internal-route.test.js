/**
 * participants-internal-route.test.js — GET /api/internal/control-plane/participants and the `users.last_login_at` column behind it
 * (docs/specs/sprint-9/x-dashboard-people-and-status.md, P2, AC-P5 and AC-P6).
 *
 * The control plane's organizer dashboard reads the trip's own traveller list through this route (by way of the runtime gateway). It
 * starts the real trip server with a control-plane identity manifest and a dedicated exchange key and proves:
 *
 *   - no key, a wrong key, the agent key, a member's session: 401; the right key with another trip's id (or none): 403; and no body
 *     of either carries a traveller;
 *   - the right key and the trip id: 200 with EXACTLY { username, name, nameEn, role, family, telegramLinked, lastLoginAt } on every row, and a
 *     planted telegram id, pin, age, needs text and Google address appear nowhere in the body (a grep over the raw text, not only a
 *     key check);
 *   - the roster is the configured participants who are not removed: a secondary organizer (a hidden `users` row) is not listed, a
 *     removed participant is not listed;
 *   - a password login sets last_login_at; a second login inside the hour does not move it; one past the hour does; a failed login
 *     never sets it; and the new column is never in a login response or in /api/auth/me.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTestServer, stopTestServer, api, loginAsAlice, testDataDir } from './helpers/server.js';
import { freePort } from './helpers/port-guard.js';

const require = createRequire(new URL('../server/package.json', import.meta.url));
const Database = require('better-sqlite3');

const EXCHANGE_KEY = 'test-dedicated-exchange-key';
const AGENT_KEY = 'test-hermes-key';
const TRIP_ID = 'trip_participants01';
const ROUTE = '/api/internal/control-plane/participants';
// Seven since x-telegram-identity-link: `nameEn` is always present (a string or null) and doubles as the capability marker for the self-link routes.
const FIELDS = ['family', 'lastLoginAt', 'name', 'nameEn', 'role', 'telegramLinked', 'username'];
// Values that must never be served, planted on a configured participant (the site keeps them in the config and its users table).
const PLANTED = { telegram: '7700112233', pin: 'PIN-4242-SECRET', needs: 'Planted shellfish allergy', age: 4711 };

let token;
let scratch;
let port;

before(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'participants-internal-'));
  const manifest = join(scratch, 'identity.json');
  writeFileSync(manifest, JSON.stringify({ version: 1, tripId: TRIP_ID, owner: { userId: 'user_participants1', username: 'alice' } }));
  port = await freePort();
  await startTestServer({ PORT: String(port), CONTROL_PLANE_EXCHANGE_KEY: EXCHANGE_KEY, CONTROL_PLANE_IDENTITY_FILE: manifest }, {
    configure(config) {
      config.participants.push({
        username: 'carol', name: 'קרול', name_en: 'Carol', age: PLANTED.age, family: 'family-b', color: '#112233',
        telegram_id: PLANTED.telegram, pin: PLANTED.pin,
        needs: [{ type: 'allergy', severity: 'critical', text: { he: 'אלרגיה', en: PLANTED.needs } }],
      });
      config.participants.push({ username: 'dave', name: 'דייב', name_en: 'Dave', age: 30, family: 'family-b', color: '#445566' });
    },
  });
  token = await loginAsAlice();
});
after(() => { stopTestServer(); rmSync(scratch, { recursive: true, force: true }); });

// The helper's api() sends only a bearer token or the agent key, so the exchange-key reads are made here.
const internal = (headers) => fetch(`http://localhost:${port}${ROUTE}`, { headers });
const good = { 'x-api-key': EXCHANGE_KEY, 'x-control-plane-trip-id': TRIP_ID };
const roster = async () => {
  const res = await internal(good);
  assert.equal(res.status, 200);
  return (await res.json()).participants;
};
const row = async (username) => (await roster()).find((p) => p.username === username);
// The site's own database, opened beside the running server (WAL), to age a stored login past the throttle.
const withDb = (fn) => { const db = new Database(join(testDataDir(), 'trip.db')); try { return fn(db); } finally { db.close(); } };
const login = (username, password = '1234') => api('/api/auth/login', { method: 'POST', body: { username, password } });

test('no key, a wrong key, the agent key and a member session are 401 and never carry a traveller', async () => {
  for (const [label, headers] of [
    ['no key', { 'x-control-plane-trip-id': TRIP_ID }],
    ['a wrong key', { 'x-api-key': 'not-the-key', 'x-control-plane-trip-id': TRIP_ID }],
    ['the agent key', { 'x-api-key': AGENT_KEY, 'x-control-plane-trip-id': TRIP_ID }],
    ['a member bearer token', { authorization: `Bearer ${token}`, 'x-control-plane-trip-id': TRIP_ID }],
  ]) {
    const res = await internal(headers);
    const text = await res.text();
    assert.equal(res.status, 401, label);
    assert.ok(!text.includes('alice'), `${label}: a traveller was sent`);
  }
});

test('the right key with another trip id, or none, is 403 and carries no traveller', async () => {
  for (const headers of [{ 'x-api-key': EXCHANGE_KEY, 'x-control-plane-trip-id': 'trip_someoneelse01' }, { 'x-api-key': EXCHANGE_KEY }]) {
    const res = await internal(headers);
    const text = await res.text();
    assert.equal(res.status, 403);
    assert.ok(!text.includes('alice'));
  }
});

test('the exchange key and the trip id get exactly the closed field list, no cache, and the configured travellers only', async () => {
  const res = await internal(good);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.match(res.headers.get('content-type'), /json/);
  const text = await res.text();
  const { participants, ...rest } = JSON.parse(text);
  assert.deepEqual(Object.keys(rest), [], 'nothing but `participants` at the top level');
  assert.deepEqual(participants.map((p) => p.username), ['alice', 'bob', 'eve', 'carol', 'dave']);
  for (const p of participants) {
    assert.deepEqual(Object.keys(p).sort(), FIELDS, `${p.username} has exactly the closed list`);
    assert.equal(typeof p.telegramLinked, 'boolean');
    assert.ok(p.nameEn === null || (typeof p.nameEn === 'string' && p.nameEn.length <= 120 && !/[\u0000-\u001f\u007f]/.test(p.nameEn)), `${p.username}: nameEn`);
    assert.ok(p.lastLoginAt === null || typeof p.lastLoginAt === 'string');
  }
  // Role and family come from the site's own rules: the configured organizer, and the household each person is listed under.
  const byName = Object.fromEntries(participants.map((p) => [p.username, p]));
  assert.equal(byName.alice.role, 'organizer');
  assert.equal(byName.bob.role, 'member');
  assert.equal(byName.carol.family, 'family-b');
  assert.equal(byName.carol.telegramLinked, true);
  assert.equal(byName.carol.nameEn, 'Carol');
  assert.equal(byName.alice.nameEn, 'Alice');
  assert.equal(byName.dave.telegramLinked, false);
  // A planted value never appears ANYWHERE in the body, however the field list is later changed.
  for (const secret of [PLANTED.telegram, PLANTED.pin, PLANTED.needs, String(PLANTED.age), 'Severe peanut allergy', 'password', '#112233']) {
    assert.ok(!text.includes(secret), `the body carries ${secret}`);
  }
});

test('a secondary organizer (a hidden users row) and a removed participant are not on the roster', async () => {
  const exchange = await fetch(`http://localhost:${port}/api/internal/control-plane/session`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': EXCHANGE_KEY },
    body: JSON.stringify({ tripId: TRIP_ID, userId: 'user_secondary001', runtimeUsername: null, role: 'organizer' }),
  });
  assert.equal(exchange.status, 200, 'the secondary organizer was bound');
  const hidden = withDb((db) => db.prepare("SELECT username FROM users WHERE username LIKE 'org-%'").all());
  assert.equal(hidden.length, 1, 'the hidden users row exists');
  assert.ok(!(await roster()).some((p) => p.username === hidden[0].username), 'and is not a traveller');

  const removal = await api('/api/agent/participants/dave', { method: 'DELETE', apiKey: AGENT_KEY });
  assert.equal(removal.status, 200);
  assert.ok(!(await roster()).some((p) => p.username === 'dave'), 'a removed participant is not listed');
  // Even a participant still in the config but marked removed in the users table is not listed.
  withDb((db) => db.prepare("UPDATE users SET removed_at = datetime('now') WHERE username = 'eve'").run());
  assert.ok(!(await roster()).some((p) => p.username === 'eve'));
});

test('AC-P6: a password login sets last_login_at, the second inside the hour does not move it, and one past the hour does', async () => {
  assert.equal((await row('bob')).lastLoginAt, null, 'existing users read null until their next login');
  const before = Date.now();
  const first = await login('bob');
  assert.equal(first.status, 200);
  const stamp = (await row('bob')).lastLoginAt;
  assert.match(stamp, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, 'an ISO time');
  assert.ok(Date.parse(stamp) >= before - 1000 && Date.parse(stamp) <= Date.now() + 1000);

  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal((await login('bob')).status, 200);
  assert.equal((await row('bob')).lastLoginAt, stamp, 'a second login inside the hour writes nothing');

  const old = new Date(Date.now() - 2 * 3600_000).toISOString();
  withDb((db) => db.prepare('UPDATE users SET last_login_at = ? WHERE username = ?').run(old, 'bob'));
  assert.equal((await login('bob')).status, 200);
  const moved = (await row('bob')).lastLoginAt;
  assert.notEqual(moved, old, 'a login past the hour writes again');
  assert.ok(Date.parse(moved) > Date.parse(old) + 3600_000);
});

test('AC-P6: a failed login never sets it (wrong password, unknown user)', async () => {
  assert.equal((await row('carol')).lastLoginAt, null);
  assert.equal((await login('carol', 'wrong-password')).status, 401);
  assert.equal((await login('nobody-here')).status, 401);
  assert.equal((await row('carol')).lastLoginAt, null);
});

test('the owner enters through the dashboard exchange, not a login form: that records the time too (once an hour), and a refused exchange records nothing', async () => {
  const exchange = (body) => fetch(`http://localhost:${port}/api/internal/control-plane/session`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': EXCHANGE_KEY }, body: JSON.stringify({ tripId: TRIP_ID, ...body }),
  });
  // A refused exchange (a role the owner does not hold, a user the site does not know) writes nothing.
  withDb((db) => db.prepare('UPDATE users SET last_login_at = NULL WHERE username = ?').run('alice'));
  assert.equal((await exchange({ userId: 'user_participants1', runtimeUsername: null, role: 'member' })).status, 403);
  assert.equal((await exchange({ userId: 'user_neverseen001', runtimeUsername: 'alice', role: 'owner' })).status, 403);
  assert.equal((await row('alice')).lastLoginAt, null);
  const ok = await exchange({ userId: 'user_participants1', runtimeUsername: null, role: 'owner' });
  assert.equal(ok.status, 200);
  const stamp = (await row('alice')).lastLoginAt;
  assert.match(stamp, /^\d{4}-\d{2}-\d{2}T/);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal((await exchange({ userId: 'user_participants1', runtimeUsername: null, role: 'owner' })).status, 200);
  assert.equal((await row('alice')).lastLoginAt, stamp, 'a second entry inside the hour writes nothing');
});

test('every row the site serves meets the gateway\'s own rules, so the whole list is never refused for one person', async () => {
  // Mirrors cleanParticipant in control-plane/runtime-gateway/server.js: a row it refuses makes the dashboard fall back to the account list.
  for (const p of await roster()) {
    assert.match(p.username, /^[a-z0-9][a-z0-9._-]{0,63}$/);
    assert.ok(typeof p.name === 'string' && p.name.trim() !== '' && p.name.length <= 120 && !/[\u0000-\u001f\u007f]/.test(p.name), `${p.username}: name`);
    assert.ok(['organizer', 'member'].includes(p.role));
    assert.ok(p.family === null || (typeof p.family === 'string' && p.family.length <= 120 && !/[\u0000-\u001f\u007f]/.test(p.family)), `${p.username}: family`);
    assert.equal(typeof p.telegramLinked, 'boolean');
    assert.ok(p.nameEn === null || (typeof p.nameEn === 'string' && p.nameEn.length <= 120 && !/[\u0000-\u001f\u007f]/.test(p.nameEn)), `${p.username}: nameEn`);
    assert.ok(p.lastLoginAt === null || /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(p.lastLoginAt), `${p.username}: lastLoginAt`);
  }
});

test('the new column is never in a login response or in /api/auth/me', async () => {
  const res = await login('alice');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(!('last_login_at' in body.user), 'login response');
  const me = await api('/api/auth/me', { token: body.token });
  assert.equal(me.status, 200);
  assert.ok(!('last_login_at' in (await me.json())), '/api/auth/me');
  assert.notEqual((await row('alice')).lastLoginAt, null, 'and the login did record it');
});

test('a write that fails never fails the login (a broken column is only logged)', async () => {
  // Age the stored time past the throttle first, then make the stamp's write throw: a trigger that aborts any change of the column.
  // The login must still answer 200 with a token.
  withDb((db) => db.prepare('UPDATE users SET last_login_at = ? WHERE username = ?').run(new Date(Date.now() - 3 * 3600_000).toISOString(), 'bob'));
  withDb((db) => db.exec("CREATE TRIGGER refuse_login_stamp BEFORE UPDATE OF last_login_at ON users BEGIN SELECT RAISE(ABORT, 'refused'); END"));
  try {
    const res = await login('bob');
    assert.equal(res.status, 200);
    assert.ok((await res.json()).token);
  } finally {
    withDb((db) => db.exec('DROP TRIGGER refuse_login_stamp'));
  }
});

test('EVIDENCE for the boundary review: the answers a reader gets, as sent', async () => {
  for (const [label, headers] of [
    ['no key', { 'x-control-plane-trip-id': TRIP_ID }],
    ['the agent key', { 'x-api-key': AGENT_KEY, 'x-control-plane-trip-id': TRIP_ID }],
    ['the exchange key, ANOTHER trip id', { 'x-api-key': EXCHANGE_KEY, 'x-control-plane-trip-id': 'trip_someoneelse01' }],
    ['the exchange key and this trip id', good],
  ]) {
    const res = await internal(headers);
    console.log(`EVIDENCE site GET ${ROUTE}, ${label}: HTTP ${res.status} cache-control=${res.headers.get('cache-control')} body=${await res.text()}`);
  }
});
