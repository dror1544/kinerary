/**
 * last-seen-activity.test.js — "on the site" for the organizer dashboard's People tile is the person's LAST SEEN, not only their last
 * login form (docs/specs/sprint-9/x-dashboard-people-and-status.md, P2/P3, "Amendment 2026-12-06"; AC-P6 extended).
 *
 * Why a login alone was never enough (Dror, 2026-12-06, live Alsace: every traveller read "Hasn't logged in yet" and so did he, after he
 * opened the trip from the dashboard and used the site):
 *   - a password login mints a 30-day token and a dashboard launch a 12-hour one; a session that was already open when the column
 *     arrived never calls login again, so a person who is using the site every day stays null (DIAGNOSIS-3 below);
 *   - a dashboard launch for an organizer who is NOT the trip's owner and holds no site invite enters as a hidden `org-…` user, and that
 *     is the row that gets the time, not the roster row with their name (DIAGNOSIS-1 below). The site cannot know whose that is.
 *
 * What this pins:
 *   - any authenticated request stamps `users.last_login_at` (the same conditional UPDATE a login uses): through authRequired, through
 *     the organizer gate, for a managed (dashboard) session and for a password session; once an hour; never moved inside the hour;
 *   - a request that is not authenticated (no token, a bad token, a token signed by someone else, the agent key, a wrong exchange key)
 *     stamps nothing, for anybody;
 *   - a web chat send stamps its author;
 *   - on boot, a person with NO time gets the latest time of something only they can have written in their own session (venue and photo
 *     comments, RSVPs, ticked tasks, member chat messages), as an ISO instant the gateway accepts; a time already there is never touched,
 *     a future or unreadable time is ignored, and a second boot changes nothing. Rows the companion can write in a person's name (photos
 *     with source 'site' via `uploaded_for`, moments, trivia scores) are NOT counted, even when they look like the person's own;
 *   - the new column is still never in /api/auth/me or a login response.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTestServer, stopTestServer, stopTestServerKeepData, api, loginAsAlice, testDataDir } from './helpers/server.js';
import { freePort } from './helpers/port-guard.js';

const require = createRequire(new URL('../server/package.json', import.meta.url));
const Database = require('better-sqlite3');

const EXCHANGE_KEY = 'test-dedicated-exchange-key';
const AGENT_KEY = 'test-hermes-key';
const TRIP_ID = 'trip_lastseen0001';
const OWNER_USER_ID = 'user_lastseenown1';
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/; // the gateway's own rule (cleanParticipant)
const HOUR = 3600_000;

let scratch;
let port;
const withDb = (fn) => { const db = new Database(join(testDataDir(), 'trip.db')); db.pragma('busy_timeout = 3000'); try { return fn(db); } finally { db.close(); } };
const stampOf = (username) => withDb((db) => db.prepare('SELECT last_login_at AS at FROM users WHERE username = ?').get(username)?.at ?? null);
const clearStamps = () => withDb((db) => db.prepare('UPDATE users SET last_login_at = NULL').run());
const setStamp = (username, value) => withDb((db) => db.prepare('UPDATE users SET last_login_at = ? WHERE username = ?').run(value, username));
const allStamps = () => withDb((db) => db.prepare('SELECT username, last_login_at AS at FROM users ORDER BY username').all());
const roster = async () => {
  const res = await fetch(`http://localhost:${port}/api/internal/control-plane/participants`, { headers: { 'x-api-key': EXCHANGE_KEY, 'x-control-plane-trip-id': TRIP_ID } });
  assert.equal(res.status, 200);
  return (await res.json()).participants;
};
const login = async (username) => {
  for (let attempt = 0; attempt < 30; attempt++) {
    const res = await api('/api/auth/login', { method: 'POST', body: { username, password: '1234' } });
    if (res.ok) return (await res.json()).token;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`login as ${username} never succeeded`);
};
const exchange = async (body) => fetch(`http://localhost:${port}/api/internal/control-plane/session`, {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': EXCHANGE_KEY }, body: JSON.stringify({ tripId: TRIP_ID, ...body }),
});
const me = (token) => api('/api/auth/me', { token });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function configureTrip(config) {
  // bob is a CONFIGURED organizer who is not the owner the identity file names (alice is); dave is an ordinary traveller.
  config.agent.organizers = ['alice', 'bob'];
  config.participants.push({ username: 'dave', name: 'דייב', name_en: 'Dave', age: 30, family: 'family-b', color: '#445566' });
}

describe('activity stamps the last-seen time', () => {
  before(async () => {
    scratch = mkdtempSync(join(tmpdir(), 'last-seen-'));
    const manifest = join(scratch, 'identity.json');
    writeFileSync(manifest, JSON.stringify({ version: 1, tripId: TRIP_ID, owner: { userId: OWNER_USER_ID, username: 'alice' } }));
    port = await freePort();
    await startTestServer({ PORT: String(port), CONTROL_PLANE_EXCHANGE_KEY: EXCHANGE_KEY, CONTROL_PLANE_IDENTITY_FILE: manifest, HERMES_API_KEY: AGENT_KEY }, {
      configure: configureTrip, features: { web_chat: true },
    });
    await loginAsAlice();
  });
  after(() => { stopTestServer(); rmSync(scratch, { recursive: true, force: true }); });

  test('DIAGNOSIS-3: a session that was already open (no login) stamps on its next request, once an hour', async () => {
    const token = await login('dave');
    clearStamps(); // the state of every traveller on the day the column arrived: a live token, no time
    assert.equal((await roster()).find((p) => p.username === 'dave').lastLoginAt, null);
    const before = Date.now();
    assert.equal((await me(token)).status, 200);
    const first = (await roster()).find((p) => p.username === 'dave').lastLoginAt;
    assert.match(first, ISO_INSTANT);
    assert.ok(Date.parse(first) >= before - 1000 && Date.parse(first) <= Date.now() + 1000);

    await sleep(30);
    assert.equal((await api('/api/ratings', { token })).status, 200);
    assert.equal(stampOf('dave'), first, 'a second request inside the hour writes nothing');

    const old = new Date(Date.now() - 2 * HOUR).toISOString();
    setStamp('dave', old);
    assert.equal((await api('/api/ratings', { token })).status, 200);
    assert.ok(Date.parse(stampOf('dave')) > Date.parse(old) + HOUR, 'a request past the hour writes again');
  });

  test('a time less than an hour old is left alone even when the person is active', async () => {
    const token = await login('eve');
    const recent = new Date(Date.now() - 20 * 60_000).toISOString();
    setStamp('eve', recent);
    assert.equal((await me(token)).status, 200);
    assert.equal(stampOf('eve'), recent);
  });

  test('an organizer gate (organizerOrAgentRequired) stamps the organizer who passes it, and a refused member stamps nothing there', async () => {
    const organizerToken = await login('alice');
    const memberToken = await login('dave');
    clearStamps();
    assert.equal((await api('/api/agent/brief', { token: memberToken })).status, 403);
    assert.equal(stampOf('dave'), null, 'a member refused at the organizer gate is not stamped by the gate');
    assert.equal((await api('/api/agent/brief', { token: organizerToken })).status, 200);
    assert.match(stampOf('alice'), ISO_INSTANT);
  });

  test('the owner\'s dashboard session (a managed token) stamps the roster row the owner maps to, on the exchange and on later requests', async () => {
    clearStamps();
    const res = await exchange({ userId: OWNER_USER_ID, runtimeUsername: null, role: 'owner' });
    assert.equal(res.status, 200);
    const { token } = await res.json();
    assert.match(stampOf('alice'), ISO_INSTANT, 'the exchange stamped the owner');
    setStamp('alice', null);
    assert.equal((await me(token)).status, 200);
    assert.match(stampOf('alice'), ISO_INSTANT, 'and so does the next request on that session');
    assert.equal((await roster()).find((p) => p.username === 'alice').lastLoginAt, stampOf('alice'), 'the roster row is the one stamped');
  });

  test('DIAGNOSIS-1: a configured organizer who is not the owner and holds no site invite enters as a hidden org- user; that row is stamped, not the roster row with their name', async () => {
    clearStamps();
    const res = await exchange({ userId: 'user_lastseenorg1', runtimeUsername: null, role: 'organizer' });
    assert.equal(res.status, 200, 'the exchange accepts the entry');
    const hidden = withDb((db) => db.prepare("SELECT username, last_login_at AS at FROM users WHERE username LIKE 'org-%'").all());
    assert.equal(hidden.length, 1);
    assert.match(hidden[0].at, ISO_INSTANT, 'the hidden user is the one that got the time');
    assert.equal((await roster()).find((p) => p.username === 'bob').lastLoginAt, null,
      'the roster row named bob is untouched: the site is never told which roster person this dashboard user is, and does not guess');
    console.log('EVIDENCE DIAGNOSIS-1: exchange as organizer, runtimeUsername null -> hidden', hidden[0].username, 'stamped; roster bob lastLoginAt null');
  });

  test('nothing unauthenticated stamps: no token, a garbage token, a token signed with another secret, an expired one, the agent key, a wrong exchange key', async () => {
    const jwt = require('jsonwebtoken');
    const foreign = jwt.sign({ username: 'dave' }, 'some-other-secret', { expiresIn: '1h' });
    const expired = jwt.sign({ username: 'dave' }, 'test-secret-000', { expiresIn: -10 });
    clearStamps();
    const attempts = [
      ['no token', () => api('/api/auth/me')],
      ['a garbage token', () => api('/api/auth/me', { token: 'not.a.jwt' })],
      ['a token signed with another secret', () => api('/api/auth/me', { token: foreign })],
      ['an expired token', () => api('/api/auth/me', { token: expired })],
      ['a garbage token at the organizer gate', () => api('/api/agent/brief', { token: 'not.a.jwt' })],
      ['a failed login', () => api('/api/auth/login', { method: 'POST', body: { username: 'dave', password: 'wrong' } })],
      ['a wrong exchange key', () => fetch(`http://localhost:${port}/api/internal/control-plane/session`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'wrong' }, body: JSON.stringify({ tripId: TRIP_ID, userId: OWNER_USER_ID, runtimeUsername: null, role: 'owner' }) })],
    ];
    for (const [label, call] of attempts) {
      const res = await call();
      assert.ok([401, 403].includes(res.status), `${label}: ${res.status}`);
      console.log(`EVIDENCE ${label}: HTTP ${res.status}`);
    }
    assert.deepEqual(allStamps().filter((row) => row.at !== null), [], 'nobody was stamped');
  });

  test('the agent key is a service, not a person: it stamps nobody, however many requests it makes', async () => {
    clearStamps();
    for (const path of ['/api/config', '/api/agent/brief', '/api/auth/me']) {
      const res = await api(path, { apiKey: AGENT_KEY });
      console.log(`EVIDENCE agent key GET ${path}: HTTP ${res.status}`);
      assert.ok(res.status < 500);
    }
    assert.deepEqual(allStamps().filter((row) => row.at !== null), []);
  });

  test('a web chat send stamps its author (and a retried message is not a second write)', async () => {
    const token = await login('dave');
    clearStamps();
    const res = await api('/api/chat/messages', { method: 'POST', token, body: { text: 'hello from the chat', addressed: false, client_nonce: 'nonce-last-seen-1' } });
    assert.ok([200, 201].includes(res.status), `chat send: ${res.status}`);
    assert.match(stampOf('dave'), ISO_INSTANT);
    assert.equal(withDb((db) => db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE author = 'dave'").get().n), 1);
  });

  test('the column is never served: not in /api/auth/me, not in a login response, while a stamp exists', async () => {
    const res = await api('/api/auth/login', { method: 'POST', body: { username: 'eve', password: '1234' } });
    const body = await res.json();
    assert.ok(!('last_login_at' in body.user), 'login response');
    const mine = await me(body.token);
    const text = await mine.text();
    console.log(`EVIDENCE /api/auth/me (stamp present in the database): HTTP ${mine.status} keys=${Object.keys(JSON.parse(text)).join(',')}`);
    assert.ok(!text.includes('last_login_at') && !text.includes('lastLoginAt'));
    assert.notEqual(stampOf('eve'), null);
  });
});

describe('boot backfill from what each person wrote on the site', () => {
  const T = {
    commentOld: '2026-11-30 09:15:00',           // SQLite's own format: no T, no Z
    rsvpNewer: '2026-12-02 18:30:00',
    chatNewest: '2026-12-03T08:00:00.000Z',        // an ISO instant
    taskDone: '2026-11-29 07:45:00',
    photoSite: '2026-12-01T10:00:00.000Z',         // later than taskDone, but a photo row is never counted
    photoChatOlderRow: '2026-12-04T10:00:00.000Z', // rows the companion can write in a person\'s name, not counted
    existing: '2026-12-05T07:00:00.000Z',
  };
  let secondBoot;

  before(async () => {
    scratch = mkdtempSync(join(tmpdir(), 'last-seen-backfill-'));
    const manifest = join(scratch, 'identity.json');
    writeFileSync(manifest, JSON.stringify({ version: 1, tripId: TRIP_ID, owner: { userId: OWNER_USER_ID, username: 'alice' } }));
    port = await freePort();
    const env = { PORT: String(port), CONTROL_PLANE_EXCHANGE_KEY: EXCHANGE_KEY, CONTROL_PLANE_IDENTITY_FILE: manifest, HERMES_API_KEY: AGENT_KEY };
    await startTestServer(env, { configure: (config) => { configureTrip(config); config.participants.push({ username: 'carol', name: 'קרול', name_en: 'Carol', age: 33, family: 'family-b', color: '#112233' }); }, features: { web_chat: true } });
    await loginAsAlice();
    // Seed what people did before this release, beside the running server, then boot again over the same data.
    withDb((db) => {
      db.prepare('UPDATE users SET last_login_at = NULL').run();
      const comment = db.prepare('INSERT INTO venue_comments (venue, username, body, created_at) VALUES (?,?,?,?)');
      const rsvp = db.prepare('INSERT INTO rsvps (activity, username, status, updated_at) VALUES (?,?,?,?)');
      const photo = db.prepare("INSERT INTO photos (id, filename, username, uploaded_at, source) VALUES (?,?,?,?,?)");
      const chat = db.prepare("INSERT INTO chat_messages (author_kind, author, text, audience, created_at) VALUES (?,?,?,?,?)");
      // eve: a comment (old format), an RSVP (newer, old format) and a member chat message (newest, ISO) -> the chat message wins
      comment.run('v1', 'eve', 'nice', T.commentOld);
      rsvp.run('a1', 'eve', 'yes', T.rsvpNewer);
      chat.run('member', 'eve', 'hi', 'all', T.chatNewest);
      // dave: only rows the companion can write in a person's name -> nothing counts (boundary review F1, F2):
      //   a photo it saved for him (source chat), and ONE it uploaded with `uploaded_for` that defaults its source to 'site' (the same
      //   row a member's own upload makes), a trivia row (a trivia the companion runs registers the admin as a player), a moment it
      //   drafted in his name with source 'site', and a companion chat row naming him
      photo.run('p-chat', 'p-chat.jpg', 'dave', T.photoChatOlderRow, 'chat');
      photo.run('p-agent-site', 'p-agent-site.jpg', 'dave', T.photoChatOlderRow, 'site');
      db.prepare('INSERT INTO trivia_scores (game_id, username, name, played_at) VALUES (?,?,?,?)').run('g1', 'dave', 'Dave', T.photoChatOlderRow);
      db.prepare('INSERT INTO trip_moments (id, author, caption, source, created_at) VALUES (?,?,?,?,?)').run('m-agent-site', 'dave', 'drafted', 'site', T.photoChatOlderRow);
      chat.run('companion', 'dave', 'reply', 'all', T.chatNewest);
      // bob: already has a time (kept), with newer activity (ignored)
      db.prepare('UPDATE users SET last_login_at = ? WHERE username = ?').run(T.existing, 'bob');
      comment.run('v1', 'bob', 'later', '2026-12-05 20:00:00');
      // alice: a ticked task -> that time; a LATER legacy photo row (no source) is not counted, so the task time stays the answer
      db.prepare('INSERT INTO task_done (task_id, done_by, done_at) VALUES (?,?,?)').run('t1', 'alice', T.taskDone);
      photo.run('p-legacy', 'p-legacy.jpg', 'alice', T.photoSite, null);
      // carol: a comment dated in the future and one that is not a date at all -> nothing counts
      comment.run('v1', 'carol', 'from the future', '2999-01-01 00:00:00');
      comment.run('v1', 'carol', 'garbage', 'yesterday-ish');
    });
    await stopTestServerKeepData();
    await startTestServer(env, { reuseData: true, features: { web_chat: true } });
    secondBoot = await roster();
  });
  after(() => { stopTestServer(); rmSync(scratch, { recursive: true, force: true }); });

  const at = (rows, username) => rows.find((p) => p.username === username).lastLoginAt;

  test('a person with no time gets the latest thing they wrote, in any table\'s format, as an ISO instant', () => {
    assert.equal(at(secondBoot, 'eve'), T.chatNewest, 'the web chat message is the newest of eve\'s three');
    assert.equal(at(secondBoot, 'alice'), '2026-11-29T07:45:00.000Z', 'the ticked task, not the later photo row (photos are never counted)');
    for (const row of secondBoot) assert.ok(row.lastLoginAt === null || ISO_INSTANT.test(row.lastLoginAt), `${row.username}: ${row.lastLoginAt}`);
  });

  test('a time already there is never overwritten, even by newer activity', () => {
    assert.equal(at(secondBoot, 'bob'), T.existing);
  });

  test('never invented: an agent-run trivia row, an agent-uploaded photo and an agent-drafted moment with source "site", a companion chat row, a future time and an unreadable one count for nothing', () => {
    assert.equal(at(secondBoot, 'dave'), null);
    assert.equal(at(secondBoot, 'carol'), null);
  });

  test('idempotent: another boot over the same data changes nothing', async () => {
    const before = withDb((db) => db.prepare('SELECT username, last_login_at FROM users ORDER BY username').all());
    await stopTestServerKeepData();
    await startTestServer({ PORT: String(port), CONTROL_PLANE_EXCHANGE_KEY: EXCHANGE_KEY, CONTROL_PLANE_IDENTITY_FILE: join(scratch, 'identity.json'), HERMES_API_KEY: AGENT_KEY }, { reuseData: true, features: { web_chat: true } });
    const after = withDb((db) => db.prepare('SELECT username, last_login_at FROM users ORDER BY username').all());
    assert.deepEqual(after, before);
  });
});

describe('the backfill module on its own', () => {
  const { backfillLastSeen, instantOf } = require('../server/last-seen-backfill.js');

  test('a source that is missing is named in the report and does not stop the others', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE users (username TEXT PRIMARY KEY, last_login_at TEXT)');
    db.exec('CREATE TABLE venue_comments (venue TEXT, username TEXT, body TEXT, created_at TEXT)');
    db.prepare('INSERT INTO users (username) VALUES (?)').run('eve');
    db.prepare('INSERT INTO venue_comments VALUES (?,?,?,?)').run('v', 'eve', 'x', '2026-12-02 10:00:00');
    const lines = [];
    const result = backfillLastSeen(db, { now: Date.parse('2026-12-06T00:00:00Z'), log: (line) => lines.push(line) });
    assert.equal(result.written, 1);
    assert.equal(db.prepare('SELECT last_login_at AS at FROM users').get().at, '2026-12-02T10:00:00.000Z');
    assert.ok(result.report.some((entry) => entry.startsWith('rsvps=unreadable')), result.report.join(' '));
    assert.ok(!result.report.some((entry) => /^(photos|trip_moments|trivia_scores)=/.test(entry)), 'the sources the companion can write in a person\'s name are not read at all');
    assert.match(lines[0], /venue_comments=1/);
    assert.equal(backfillLastSeen(db, { now: Date.parse('2026-12-06T00:00:00Z'), log: () => {} }).written, 0, 'a second run writes nothing');
    db.close();
  });

  test('what counts as a time: SQLite\'s format and ISO instants, as UTC; nothing else', () => {
    assert.equal(instantOf('2026-12-02 18:30:00'), Date.parse('2026-12-02T18:30:00.000Z'));
    assert.equal(instantOf('2026-12-03T08:00:00.123Z'), Date.parse('2026-12-03T08:00:00.123Z'));
    for (const bad of [null, undefined, 12, '', 'yesterday', '2026-12-02', '2026-13-45 99:99:99', '2026-12-02 18:30:00+02:00']) assert.equal(instantOf(bad), null, String(bad));
  });
});
