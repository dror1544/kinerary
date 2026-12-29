/**
 * whatsapp-identity-link-site.test.js — the trip site's half of "a WhatsApp group member is recognised as a traveller"
 * (docs/specs/sprint-9/x-whatsapp-identity-link.md; Contracts "Trip site"; AC-5, AC-13, AC-15, AC-17 and the 401/403/404 matrix).
 *
 *   GET    /api/internal/control-plane/whatsapp-senders        the site's photo senders, a CLOSED list of nine fields (the ninth, `assignedAt`, is when an organizer last decided the sender), never the phone
 *   PUT    /api/internal/control-plane/whatsapp-senders/:ref   this sender IS this member (the organizer page's own function)
 *   DELETE /api/internal/control-plane/whatsapp-senders/:ref   clear ONLY while the sender still names that member
 *
 * Starts the real trip server with a control-plane identity manifest and a dedicated exchange key. Proves: the key and trip id gate (no
 * key, a wrong key, the agent key, a member bearer, another trip's id); the switch gate (GET and PUT 409 while off, DELETE never); a
 * sender nobody saw is created; one member one number; one sender one member; earlier GUEST photos are re-credited and another
 * member's are left alone; a member who keeps places private loses the place of the re-credited photos; DELETE clears only on a match
 * and sends the photos back to the guest; the phone number is in no response; and the organizer's own `/api/photo-senders*` routes keep
 * their organizer-session-only rule and their behaviour (the shared function changed nothing for them).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTestServer, stopTestServer, stopTestServerKeepData, api, testDataDir } from './helpers/server.js';
import { freePort } from './helpers/port-guard.js';

const require = createRequire(new URL('../server/package.json', import.meta.url));
const Database = require('better-sqlite3');

const EXCHANGE_KEY = 'test-dedicated-exchange-key';
const AGENT_KEY = 'test-hermes-key';
const TRIP_ID = 'trip_whatsappsite1';
const BASE = '/api/internal/control-plane';
const REF = `wa_${'a1'.repeat(16)}`;
const OTHER = `wa_${'b2'.repeat(16)}`;
const THIRD = `wa_${'c3'.repeat(16)}`;
const PHONE = '972541234567';

let scratch;
let port;
let env;

const configure = (config) => {
  config.participants.push({ username: 'carol', name: 'קרול', name_en: 'Carol', age: 40, family: 'family-b', color: '#112233' });
  config.participants.push({ username: 'dave', name: 'דייב', name_en: 'Dave', age: 30, family: 'family-b', color: '#445566' });
};
const boot = (features, reuseData = false) => startTestServer(env, { configure: reuseData ? undefined : configure, features, reuseData });

before(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'wa-identity-site-'));
  const manifest = join(scratch, 'identity.json');
  writeFileSync(manifest, JSON.stringify({ version: 1, tripId: TRIP_ID, owner: { userId: 'user_whatsappsite1', username: 'alice' } }));
  port = await freePort();
  env = { PORT: String(port), CONTROL_PLANE_EXCHANGE_KEY: EXCHANGE_KEY, CONTROL_PLANE_IDENTITY_FILE: manifest };
  await boot({}); // the switch is NOT on: the first tests are the off path
});
after(async () => { stopTestServer(); rmSync(scratch, { recursive: true, force: true }); });

const call = (method, path, body, headers = { 'x-api-key': EXCHANGE_KEY }) => fetch(`http://localhost:${port}${BASE}${path}`, {
  method, headers: { 'content-type': 'application/json', ...(path === '/whatsapp-senders' && method === 'GET' ? { 'x-control-plane-trip-id': TRIP_ID } : {}), ...headers },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const list = (headers) => call('GET', '/whatsapp-senders', undefined, headers);
const put = (ref, username, tripId = TRIP_ID) => call('PUT', `/whatsapp-senders/${ref}`, { tripId, username });
const del = (ref, username, tripId = TRIP_ID) => call('DELETE', `/whatsapp-senders/${ref}`, { tripId, username });
const withDb = (fn) => { const db = new Database(join(testDataDir(), 'trip.db')); try { return fn(db); } finally { db.close(); } };
const sender = (ref, fields = {}) => withDb((db) => db.prepare(
  'INSERT INTO whatsapp_senders (sender_ref, name, phone, username, ignored, first_seen, last_seen, assigned_by, assigned_at) VALUES (?,?,?,?,?,?,?,?,?)',
).run(ref, fields.name === undefined ? 'Dana L' : fields.name, fields.phone === undefined ? PHONE : fields.phone, fields.username ?? null, fields.ignored ?? 0, fields.first ?? '2026-12-01T10:00:00.000Z', fields.last ?? '2026-12-04T10:00:00.000Z', fields.assignedBy ?? null, fields.assignedAt ?? null));
const photo = (id, username, ref, at = '2026-12-03T09:00:00.000Z') => withDb((db) => db.prepare(
  "INSERT INTO photos (id, filename, original_name, phase, caption, username, uploaded_at, source, source_ref, sender_ref, lat, lng, place, place_source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
).run(id, `${id}.jpg`, 'x.jpg', 'general', '', username, at, 'chat', `wa:${id}`, ref, 48.1, 7.3, 'Colmar', 'exif'));
const photoRow = (id) => withDb((db) => db.prepare('SELECT username, lat, place FROM photos WHERE id = ?').get(id));
const senderRow = (ref) => withDb((db) => db.prepare('SELECT username, name, phone, ignored FROM whatsapp_senders WHERE sender_ref = ?').get(ref) ?? null);
const reset = () => withDb((db) => { db.prepare('DELETE FROM photos').run(); db.prepare('DELETE FROM whatsapp_senders').run(); db.prepare('UPDATE users SET share_photo_location = NULL').run(); });

test('the gate: no key, a wrong key, the agent key, a member bearer and another trip id never reach the senders (401/403) and change nothing', async () => {
  sender(REF);
  const login = await api('/api/auth/login', { method: 'POST', body: { username: 'bob', password: '1234' } });
  const bearer = (await login.json()).token;
  for (const [label, headers, status] of [
    ['no key', {}, 401],
    ['a wrong key', { 'x-api-key': 'not-the-key' }, 401],
    ['the agent key', { 'x-api-key': AGENT_KEY }, 401],
    ['a member bearer', { authorization: `Bearer ${bearer}` }, 401],
  ]) {
    for (const [name, res] of [
      ['GET', await list(headers)],
      ['PUT', await call('PUT', `/whatsapp-senders/${REF}`, { tripId: TRIP_ID, username: 'dave' }, headers)],
      ['DELETE', await call('DELETE', `/whatsapp-senders/${REF}`, { tripId: TRIP_ID, username: 'dave' }, headers)],
    ]) assert.equal(res.status, status, `${label} ${name}`);
  }
  for (const res of [await put(REF, 'dave', 'trip_someoneelse01'), await del(REF, 'dave', 'trip_someoneelse01'),
    await fetch(`http://localhost:${port}${BASE}/whatsapp-senders`, { headers: { 'x-api-key': EXCHANGE_KEY, 'x-control-plane-trip-id': 'trip_someoneelse01' } })]) {
    assert.equal(res.status, 403);
  }
  assert.equal(senderRow(REF).username, null);
});

test('the switch is off: GET and PUT are 409 feature_off and change nothing; DELETE still answers (an undo must always work)', async () => {
  for (const res of [await list(), await put(REF, 'dave')]) {
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), { error: 'feature_off' });
  }
  assert.equal(senderRow(REF).username, null);
  const cleared = await del(REF, 'dave');
  assert.equal(cleared.status, 200);
  assert.deepEqual(await cleared.json(), { ok: true, cleared: false, returned: 0 });
  assert.equal((await del(OTHER, 'dave')).status, 200, 'a sender the site never saw is a no-op, not an error');
});

test('switched on: the list is the closed nine-field row, newest first, with the last photo and the photo count, and the phone number is in no byte of it', async () => {
  await stopTestServerKeepData();
  await boot({ whatsapp_identity_link: true }, true);
  reset();
  sender(REF, { name: 'Dana L', last: '2026-12-04T10:00:00.000Z' });
  sender(OTHER, { name: null, phone: null, username: 'bob', last: '2026-12-02T10:00:00.000Z' });
  sender(THIRD, { name: null, phone: null, ignored: 1, last: '2026-12-01T10:00:00.000Z' });
  photo('p1', '_guest', REF, '2026-12-03T09:00:00.000Z');
  photo('p2', '_guest', REF, '2026-12-04T09:30:00.000Z');
  photo('p3', 'bob', OTHER);
  const res = await list();
  const text = await res.text();
  console.log(`EVIDENCE site GET whatsapp-senders: HTTP ${res.status} body=${text}`);
  assert.equal(res.status, 200);
  assert.ok(!text.includes(PHONE), 'the phone number is in no response');
  const { senders } = JSON.parse(text);
  assert.deepEqual(senders.map((s) => s.ref), [REF, OTHER, THIRD]);
  assert.deepEqual(senders[0], { ref: REF, name: 'Dana L', firstSeen: '2026-12-01T10:00:00.000Z', lastSeen: '2026-12-04T10:00:00.000Z', lastPhotoAt: '2026-12-04T09:30:00.000Z', photoCount: 2, username: null, ignored: false, assignedAt: null });
  assert.deepEqual(Object.keys(senders[0]).sort(), ['assignedAt', 'firstSeen', 'ignored', 'lastPhotoAt', 'lastSeen', 'name', 'photoCount', 'ref', 'username']);
  assert.equal(senders[1].username, 'bob', 'an organizer\'s earlier assignment is reported (the control plane shows it as a suggestion, never writes it)');
  assert.equal(senders[2].ignored, true);
  // An assignment to a member who has since been removed is not an assignment.
  withDb((db) => db.prepare("UPDATE users SET removed_at = datetime('now') WHERE username = 'bob'").run());
  assert.equal(JSON.parse(await (await list()).text()).senders[1].username, null);
  withDb((db) => db.prepare('UPDATE users SET removed_at = NULL WHERE username = ?').run('bob'));
});

// R2-1 (single-message-identity PR 6a): the control plane can only tell an organizer's assignment made AFTER its own record from an older one if the
// site says when. `assigned_at` is the site's own `datetime('now')` text (UTC, no zone); it is served as an ISO instant, or null.
test('switched on: the list carries `assignedAt` (an ISO instant, or null) and nothing else new: no phone, no assigned_by, and still behind the exchange key', async () => {
  reset();
  sender(REF, { name: null, phone: null, username: 'bob', assignedBy: 'organizer-session', assignedAt: '2026-12-06 08:30:15' });
  sender(OTHER, { name: 'Omri', username: null, assignedBy: 'control-plane', assignedAt: '2026-12-07T09:00:00.000Z' });
  sender(THIRD, { name: 'Tali' }); // nobody ever decided about this one
  const res = await list();
  const text = await res.text();
  console.log(`EVIDENCE site GET whatsapp-senders with assignedAt: HTTP ${res.status} body=${text}`);
  assert.equal(res.status, 200);
  const byRef = Object.fromEntries(JSON.parse(text).senders.map((s) => [s.ref, s]));
  assert.equal(byRef[REF].assignedAt, '2026-12-06T08:30:15.000Z');
  assert.equal(byRef[OTHER].assignedAt, '2026-12-07T09:00:00.000Z');
  assert.equal(byRef[THIRD].assignedAt, null);
  for (const s of Object.values(byRef)) assert.deepEqual(Object.keys(s).sort(), ['assignedAt', 'firstSeen', 'ignored', 'lastPhotoAt', 'lastSeen', 'name', 'photoCount', 'ref', 'username']);
  for (const needle of [PHONE, 'organizer-session', 'control-plane', 'assigned_by']) assert.ok(!text.includes(needle), `${needle} is in the list`);
  // The gate is unchanged: the same request without the exchange key, with the agent key, or with a member bearer never reaches it.
  const login = await api('/api/auth/login', { method: 'POST', body: { username: 'bob', password: '1234' } });
  const bearer = (await login.json()).token;
  const organizerLogin = await api('/api/auth/login', { method: 'POST', body: { username: 'alice', password: '1234' } });
  const organizerBearer = (await organizerLogin.json()).token;
  for (const [label, headers] of [['no key', {}], ['the agent key', { 'x-api-key': AGENT_KEY }], ['a member bearer', { authorization: `Bearer ${bearer}` }], ['an organizer bearer', { authorization: `Bearer ${organizerBearer}` }]]) {
    const refused = await list(headers);
    const body = await refused.text();
    console.log(`EVIDENCE site GET whatsapp-senders, ${label}: HTTP ${refused.status} body=${body}`);
    assert.equal(refused.status, 401, label);
    assert.ok(!body.includes('assignedAt') && !body.includes(REF), `${label}: nothing about a sender in the refusal`);
  }
  // A real assignment through the route stamps the time (the same function the organizer's page uses).
  reset();
  sender(REF);
  assert.equal((await put(REF, 'dave')).status, 200);
  const stamped = JSON.parse(await (await list()).text()).senders.find((s) => s.ref === REF);
  assert.ok(Math.abs(Date.now() - Date.parse(stamped.assignedAt)) < 120_000, `assignedAt ${stamped.assignedAt} is the moment of the assignment`);
  assert.equal(stamped.username, 'dave');
});

test('PUT: a sender nobody saw is created, takes the member, re-credits earlier GUEST photos only, and the sender\'s name and number are erased', async () => {
  reset();
  sender(REF, { name: 'Dana L' });
  photo('g1', '_guest', REF);
  photo('g2', '_guest', REF);
  photo('x1', 'carol', REF); // an organizer's own correction: left alone
  photo('o1', '_guest', OTHER); // another sender's photo: untouched
  const res = await put(REF, 'dave');
  const text = await res.text();
  assert.equal(res.status, 200, text);
  assert.deepEqual(JSON.parse(text), { ok: true, recredited: 2 });
  assert.ok(!text.includes(REF) && !text.includes(PHONE));
  assert.deepEqual([photoRow('g1').username, photoRow('g2').username, photoRow('x1').username, photoRow('o1').username], ['dave', 'dave', 'carol', '_guest']);
  assert.deepEqual(senderRow(REF), { username: 'dave', name: null, phone: null, ignored: 0 });
  // A sender the site never saw (a person who only wrote text) is created, and no photo is touched.
  const made = await put(THIRD, 'carol');
  assert.equal(made.status, 200, await made.text());
  assert.deepEqual(senderRow(THIRD), { username: 'carol', name: null, phone: null, ignored: 0 });
});

test('PUT: the same claim again is `unchanged`; a sender naming ANOTHER member and a member holding ANOTHER sender are 409 with fixed words and change nothing', async () => {
  reset();
  sender(REF);
  assert.equal((await put(REF, 'dave')).status, 200);
  const again = await put(REF, 'dave');
  assert.deepEqual(await again.json(), { ok: true, unchanged: true, recredited: 0 });
  const taken = await put(REF, 'carol');
  assert.equal(taken.status, 409);
  assert.deepEqual(await taken.json(), { error: 'sender_taken' });
  assert.equal(senderRow(REF).username, 'dave', 'the earlier decision is not moved by a claim');
  sender(OTHER);
  const holder = await put(OTHER, 'dave');
  assert.equal(holder.status, 409);
  const body = await holder.text();
  assert.deepEqual(JSON.parse(body), { error: 'already_linked' });
  for (const needle of [REF, OTHER, PHONE, 'Dana']) assert.ok(!body.includes(needle), `the refusal names ${needle}`);
  assert.equal(senderRow(OTHER).username, null);
});

test('PUT: an unknown, removed, guest or malformed name and a malformed sender never write; the site cannot tell a self-claim from a confirm, so an organizer\'s name is accepted here (the control plane enforces members-only)', async () => {
  reset();
  withDb((db) => db.prepare("UPDATE users SET removed_at = datetime('now') WHERE username = 'eve'").run());
  for (const username of ['nobody', '_guest', 'eve']) assert.equal((await put(REF, username)).status, 404, username);
  for (const username of ['Dave!', '', 7, null]) assert.equal((await put(REF, username)).status, 400, JSON.stringify(username));
  for (const ref of ['wa_short', `wa_${'g'.repeat(32)}`, 'WA_' + 'a1'.repeat(16)]) assert.equal((await put(ref, 'dave')).status, 400, ref);
  assert.equal(senderRow(REF), null, 'nothing was created by a refused request');
  const organizer = await put(REF, 'alice');
  assert.equal(organizer.status, 200, 'alice is an organizer: the site writes it; the control plane never asks for it on a self-claim');
  withDb((db) => db.prepare('UPDATE users SET removed_at = NULL WHERE username = ?').run('eve'));
});

test('F1: PUT never resets an organizer\'s "not a member": a sender marked ignored is 409 sender_ignored and stays ignored and unassigned; the organizer\'s own page may still restore it', async () => {
  reset();
  sender(REF, { ignored: 1, name: null, phone: null });
  const refused = await put(REF, 'dave');
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), { error: 'sender_ignored' });
  assert.deepEqual(senderRow(REF), { username: null, name: null, phone: null, ignored: 1 });
  const org = await api('/api/auth/login', { method: 'POST', body: { username: 'alice', password: '1234' } });
  const token = (await org.json()).token;
  const restored = await fetch(`http://localhost:${port}/api/photo-senders/${REF}/assign`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ username: 'dave' }) });
  assert.equal(restored.status, 200, 'an organizer\'s own decision on the Photo senders page still restores a sender');
  assert.equal(senderRow(REF).ignored, 0);
});

test('PUT keeps a member\'s choice to keep places private: the re-credited photos lose their place at once', async () => {
  reset();
  sender(REF);
  photo('l1', '_guest', REF);
  withDb((db) => db.prepare('UPDATE users SET share_photo_location = 0 WHERE username = ?').run('dave'));
  assert.equal((await put(REF, 'dave')).status, 200);
  assert.deepEqual(photoRow('l1'), { username: 'dave', lat: null, place: null });
});

test('DELETE clears ONLY while the sender still names that member, sends the photos back to the guest, and a mismatch changes nothing', async () => {
  reset();
  sender(REF);
  photo('d1', '_guest', REF);
  photo('d2', 'carol', REF);
  assert.equal((await put(REF, 'dave')).status, 200);
  const mismatch = await del(REF, 'carol');
  assert.deepEqual(await mismatch.json(), { ok: true, cleared: false, returned: 0 });
  assert.equal(senderRow(REF).username, 'dave', 'another member\'s name does not clear it');
  const cleared = await del(REF, 'dave');
  assert.deepEqual(await cleared.json(), { ok: true, cleared: true, returned: 1 });
  assert.equal(senderRow(REF).username, null);
  assert.deepEqual([photoRow('d1').username, photoRow('d2').username], ['_guest', 'carol'], 'the photos credited through the link go back; another member\'s stay');
  assert.deepEqual(await (await del(REF, 'dave')).json(), { ok: true, cleared: false, returned: 0 }, 'a second clear is a no-op');
  assert.equal((await del(REF, 'Dave!')).status, 400);
  assert.equal((await del('wa_short', 'dave')).status, 400);
});

test('AC-17: the organizer\'s own /api/photo-senders routes are unchanged: organizer-session-only, the agent key refused, one member one number, the same re-credit', async () => {
  reset();
  sender(REF);
  sender(OTHER, { name: 'Dana Second', phone: '972507777777' });
  photo('a1', '_guest', REF);
  const org = await api('/api/auth/login', { method: 'POST', body: { username: 'alice', password: '1234' } });
  const orgToken = (await org.json()).token;
  const member = await api('/api/auth/login', { method: 'POST', body: { username: 'bob', password: '1234' } });
  const memberToken = (await member.json()).token;
  const asOrganizer = { Authorization: `Bearer ${orgToken}`, 'content-type': 'application/json' };
  const url = (path) => `http://localhost:${port}${path}`;
  assert.equal((await fetch(url('/api/photo-senders'), { headers: { Authorization: `Bearer ${memberToken}` } })).status, 403, 'a member is refused');
  assert.equal((await fetch(url('/api/photo-senders'))).status, 401);
  assert.equal((await fetch(url('/api/photo-senders'), { headers: { 'x-api-key': AGENT_KEY } })).status, 403, 'the agent key (the companion\'s) never reads the family\'s numbers');
  assert.equal((await fetch(url(`/api/photo-senders/${REF}/assign`), { method: 'POST', headers: { 'x-api-key': AGENT_KEY, 'content-type': 'application/json' }, body: JSON.stringify({ username: 'dave' }) })).status, 403);
  // The exchange key is the control plane's, not an organizer session: it opens nothing on the organizer's page.
  assert.equal((await fetch(url('/api/photo-senders'), { headers: { 'x-api-key': EXCHANGE_KEY } })).status, 401);
  const assigned = await fetch(url(`/api/photo-senders/${REF}/assign`), { method: 'POST', headers: asOrganizer, body: JSON.stringify({ username: 'dave' }) });
  assert.deepEqual(await assigned.json(), { ok: true, recredited: 1 });
  const second = await fetch(url(`/api/photo-senders/${OTHER}/assign`), { method: 'POST', headers: asOrganizer, body: JSON.stringify({ username: 'dave' }) });
  assert.equal(second.status, 409);
  assert.deepEqual(await second.json(), { error: 'already_assigned' });
  const unassigned = await fetch(url(`/api/photo-senders/${REF}/unassign`), { method: 'POST', headers: asOrganizer });
  assert.deepEqual(await unassigned.json(), { ok: true, returned: 1 });
  assert.equal((await fetch(url(`/api/photo-senders/wa_${'d4'.repeat(16)}/assign`), { method: 'POST', headers: asOrganizer, body: JSON.stringify({ username: 'dave' }) })).status, 404, 'the organizer page still does not create a sender');
});
