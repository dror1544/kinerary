/**
 * participants-internal-write.test.js — the control plane's two writes on the trip's traveller list, and the rule that a removed
 * person's token stops working (docs/specs/sprint-9/x-dashboard-user-pages.md, S6; AC-20 and the removal criteria):
 *
 *   POST   /api/internal/control-plane/participants/create     { tripId, username, name, name_en?, age? }
 *   DELETE /api/internal/control-plane/participants/:username  { tripId }
 *   POST   /api/agent/participants now accepts `age` (a whole number of years)
 *
 * Starts the real trip server with a control-plane identity manifest and proves:
 *   - no key, a wrong key, the agent key and a member's session are 401 on both routes and change nothing; another trip id is 403;
 *   - create makes a traveller who is on the roster as a member, with NO enrollment token and NO password anyone knows; a taken name is 409,
 *     a configured organizer's name and the hidden `org-` names are 403, a markup name is 400, a bad age is 400;
 *   - delete removes the traveller from the roster and keeps the users row (photos stay), refuses a configured organizer (409), 404s an
 *     unknown name;
 *   - AFTER removal, a classic login token (30 days, no control-plane claim) is refused on a route behind authRequired AND on one behind
 *     organizerOrAgentRequired's session check, a managed (control-plane) session is refused, a fresh login and a one-time enrollment link
 *     do not work, and a Google sign-in link is cleared. Before removal the same token works: the test is not green for the wrong reason.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTestServer, stopTestServer, api, loginAsAlice, testDataDir, testTripDir } from './helpers/server.js';
import { freePort } from './helpers/port-guard.js';

const require = createRequire(new URL('../server/package.json', import.meta.url));
const Database = require('better-sqlite3');

const EXCHANGE_KEY = 'test-dedicated-exchange-key';
const AGENT_KEY = 'test-hermes-key';
const TRIP_ID = 'trip_participantsw01';
const BASE = '/api/internal/control-plane/participants';

let scratch;
let port;
let aliceToken;

before(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'participants-write-'));
  const manifest = join(scratch, 'identity.json');
  writeFileSync(manifest, JSON.stringify({ version: 1, tripId: TRIP_ID, owner: { userId: 'user_participantsw1', username: 'alice' } }));
  port = await freePort();
  await startTestServer({ PORT: String(port), CONTROL_PLANE_EXCHANGE_KEY: EXCHANGE_KEY, CONTROL_PLANE_IDENTITY_FILE: manifest });
  aliceToken = await loginAsAlice();
});
after(() => { stopTestServer(); rmSync(scratch, { recursive: true, force: true }); });

const call = (method, path, body, headers = { 'x-api-key': EXCHANGE_KEY }) => fetch(`http://localhost:${port}${path}`, {
  method, headers: { 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const create = (body, headers) => call('POST', `${BASE}/create`, { tripId: TRIP_ID, ...body }, headers);
const remove = (username, body = { tripId: TRIP_ID }, headers) => call('DELETE', `${BASE}/${username}`, body, headers);
const roster = async () => (await (await fetch(`http://localhost:${port}${BASE}`, { headers: { 'x-api-key': EXCHANGE_KEY, 'x-control-plane-trip-id': TRIP_ID } })).json()).participants;
const withDb = (fn) => { const db = new Database(join(testDataDir(), 'trip.db')); try { return fn(db); } finally { db.close(); } };
const login = (username, password = '1234') => api('/api/auth/login', { method: 'POST', body: { username, password } });
const configParticipants = () => JSON.parse(readFileSync(join(testTripDir(), 'trip.config.json'), 'utf8')).participants;

test('no key, a wrong key, the agent key and a member session are 401 on create and delete, and nothing is written', async () => {
  for (const [label, headers] of [
    ['no key', {}], ['a wrong key', { 'x-api-key': 'not-the-key' }], ['the agent key', { 'x-api-key': AGENT_KEY }],
    ['a member bearer token', { authorization: `Bearer ${aliceToken}` }],
  ]) {
    const made = await create({ username: 'mallory', name: 'Mallory' }, headers);
    assert.equal(made.status, 401, `create: ${label}`);
    const removed = await remove('bob', { tripId: TRIP_ID }, headers);
    assert.equal(removed.status, 401, `delete: ${label}`);
  }
  assert.ok(!(await roster()).some((p) => p.username === 'mallory'), 'nobody was created');
  assert.ok((await roster()).some((p) => p.username === 'bob'), 'nobody was removed');
});

test('the right key with another trip id, or none, is 403 on both routes', async () => {
  assert.equal((await create({ tripId: 'trip_someoneelse01', username: 'mallory', name: 'Mallory' })).status, 403);
  assert.equal((await call('POST', `${BASE}/create`, { username: 'mallory', name: 'Mallory' })).status, 403);
  assert.equal((await remove('bob', { tripId: 'trip_someoneelse01' })).status, 403);
  assert.ok(!(await roster()).some((p) => p.username === 'mallory'));
});

test('create makes a traveller who is a member on the roster, with no enrollment token and no password anyone knows (AC-20, site half)', async () => {
  const res = await create({ username: 'dana', name: 'דנה', name_en: 'Dana', age: 9 });
  const text = await res.text();
  console.log(`EVIDENCE site create: HTTP ${res.status} body=${text}`);
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(text), { ok: true, username: 'dana' });
  assert.ok(!/enrollment|token/i.test(text), 'no enrollment token is minted');
  const dana = (await roster()).find((p) => p.username === 'dana');
  assert.ok(dana, 'on the roster');
  assert.equal(dana.role, 'member');
  assert.equal(dana.name, 'דנה');
  assert.equal(configParticipants().find((p) => p.username === 'dana').age, 9, 'the age is kept, as a whole number');
  for (const password of ['1234', 'dana', '']) assert.notEqual((await login('dana', password)).status, 200, 'no password works');
});

test('create refuses a taken name, an organizer name, the hidden org- names, markup and a bad age', async () => {
  assert.equal((await create({ username: 'dana', name: 'Dana Two' })).status, 409);
  assert.equal((await create({ username: 'bob', name: 'Bob Two' })).status, 409, 'an existing user');
  assert.equal((await create({ username: 'alice', name: 'Alice Two' })).status, 403, 'a configured organizer is never made a traveller');
  assert.equal((await create({ username: 'victor-org', name: 'Victor' })).status, 200, 'an ordinary name is fine (control)');
  assert.equal((await create({ username: 'org-0123456789ab', name: 'Hidden' })).status, 403);
  const markup = await create({ username: 'mark', name: '<b>Mark</b>' });
  assert.equal(markup.status, 400);
  assert.equal((await create({ username: 'kid', name: 'Kid', age: 'nine' })).status, 400);
  assert.equal((await create({ username: 'kid', name: 'Kid', age: 200 })).status, 400);
  assert.equal((await create({ username: 'Bad Name!', name: 'Bad' })).status, 400);
  assert.equal((await create({ username: 'noname' })).status, 400);
});

test('the agent route takes age as years, and nothing else', async () => {
  const ok = await call('POST', '/api/agent/participants', { username: 'erin', name: 'Erin', age: 7 }, { 'x-api-key': AGENT_KEY });
  assert.equal(ok.status, 200);
  assert.equal(configParticipants().find((p) => p.username === 'erin').age, 7);
  const bad = await call('POST', '/api/agent/participants', { username: 'finn', name: 'Finn', age: 'x' }, { 'x-api-key': AGENT_KEY });
  assert.equal(bad.status, 400);
  assert.deepEqual(await bad.json(), { error: 'invalid_age' });
});

test('delete refuses a configured organizer and answers 404 for a name that is not on the trip', async () => {
  const organizer = await remove('alice');
  assert.equal(organizer.status, 409);
  assert.deepEqual(await organizer.json(), { error: 'cannot_remove_organizer' });
  assert.ok((await roster()).some((p) => p.username === 'alice'), 'the organizer is still listed');
  assert.equal((await remove('nobody-here')).status, 404);
  assert.equal((await remove('Bad%20Name')).status, 404);
});

test('a removed traveller leaves the roster, the users row stays, and every way back in is closed (classic JWT, managed session, login, enrollment link)', async () => {
  // A traveller with a classic login (the trip's seeded password): bob is in the fixture.
  const bobLogin = await login('bob');
  assert.equal(bobLogin.status, 200);
  const bobToken = (await bobLogin.json()).token;
  // A one-time enrollment link, minted by the agent key before the removal.
  const enrolment = await (await call('POST', '/api/agent/participants', { username: 'gil', name: 'Gil' }, { 'x-api-key': AGENT_KEY })).json();
  assert.ok(enrolment.enrollment_token);
  // A managed (control-plane) session for a traveller made here and bound as a member, as a redeemed invitation does.
  assert.equal((await create({ username: 'hana', name: 'Hana' })).status, 200);
  assert.equal((await call('POST', BASE, { tripId: TRIP_ID, userId: 'user_hanatest0001', runtimeUsername: 'hana', inviteId: 'invite_hanatest0001' })).status, 200);
  const managed = await call('POST', '/api/internal/control-plane/session', { tripId: TRIP_ID, userId: 'user_hanatest0001', role: 'member', runtimeUsername: 'hana' });
  assert.equal(managed.status, 200);
  const hanaToken = (await managed.json()).token;
  withDb((db) => db.prepare('UPDATE users SET google_sub = ?, google_email = ? WHERE username = ?').run('g-sub-bob', 'bob@example.test', 'bob'));

  // BEFORE: all of it works.
  const before = {
    bobMe: (await api('/api/auth/me', { token: bobToken })).status,
    hanaMe: (await api('/api/auth/me', { token: hanaToken })).status,
    bobConfig: (await api('/api/config', { token: bobToken })).status,
  };
  console.log(`EVIDENCE before removal: ${JSON.stringify(before)}`);
  assert.deepEqual(before, { bobMe: 200, hanaMe: 200, bobConfig: 200 });

  const removedBob = await remove('bob');
  const removedHana = await remove('hana');
  const removedGil = await remove('gil');
  console.log(`EVIDENCE site delete: HTTP ${removedBob.status} ${JSON.stringify(await removedBob.clone().json())}`);
  assert.equal(removedBob.status, 200);
  assert.equal(removedHana.status, 200);
  assert.equal(removedGil.status, 200);
  assert.deepEqual((await removedBob.json()), { ok: true, username: 'bob' });

  const names = (await roster()).map((p) => p.username);
  for (const gone of ['bob', 'hana', 'gil']) assert.ok(!names.includes(gone), `${gone} is off the roster`);
  const row = withDb((db) => db.prepare('SELECT username, removed_at, google_sub, telegram_id FROM users WHERE username = ?').get('bob'));
  assert.ok(row && row.removed_at, 'the users row stays, marked removed (what they published stays)');
  assert.equal(row.google_sub, null, 'the Google sign-in link is cleared');

  // AFTER: the same tokens are refused, on a route behind authRequired and on an organizer route.
  const after = {
    bobMe: (await api('/api/auth/me', { token: bobToken })).status,
    bobConfig: (await api('/api/config', { token: bobToken })).status,
    bobOrganizerRoute: (await api('/api/agent/brief', { token: bobToken })).status,
    hanaMe: (await api('/api/auth/me', { token: hanaToken })).status,
    bobLogin: (await login('bob')).status,
    bobGoogle: (await api('/api/auth/google-login', { method: 'POST', body: { idToken: 'x' } })).status,
    enrol: (await api('/api/auth/enroll', { method: 'POST', body: { token: enrolment.enrollment_token, password: 'new-secret' } })).status,
  };
  console.log(`EVIDENCE after removal: ${JSON.stringify(after)}`);
  assert.equal(after.bobMe, 401);
  assert.equal(after.bobConfig, 401);
  assert.equal(after.bobOrganizerRoute, 401);
  assert.equal(after.hanaMe, 401);
  assert.notEqual(after.bobLogin, 200);
  assert.notEqual(after.bobGoogle, 200);
  assert.equal(after.enrol, 404, 'a link minted before the removal is dead');
  assert.equal((await login('gil', 'new-secret')).status, 401);
  // Removing again is a plain 404: the person is not on the trip any more.
  assert.equal((await remove('bob')).status, 404);
});

test('the removed_at rule holds on the organizer middleware too: a removed organizer account is refused at once', async () => {
  // A configured organizer cannot be removed through the routes, so the rule is exercised the only way it can arise: the row is marked.
  const token = (await (await login('alice')).json()).token;
  assert.equal((await api('/api/agent/brief', { token })).status, 200, 'control: an organizer token works');
  withDb((db) => db.prepare("UPDATE users SET removed_at = datetime('now') WHERE username = 'alice'").run());
  assert.equal((await api('/api/agent/brief', { token })).status, 401);
  assert.equal((await api('/api/auth/me', { token })).status, 401);
  withDb((db) => db.prepare('UPDATE users SET removed_at = NULL WHERE username = ?').run('alice'));
});
