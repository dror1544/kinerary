/**
 * companion-group-link.test.js — GET /api/companion/group-link: the trip's Telegram group link for every signed-in member
 * (docs/specs/sprint-9/x-web-group-chat.md, D5 and AC-36: with `web_chat` on, members keep the link the old "Trip conversation" page gave them).
 *
 * The route answers exactly `{ group_url }`: a member never gets the binding command, the bot username or a timestamp from it.
 * The stored value is checked again on the way out, so a hostile row (written by anything but the validated write route) reads null.
 */
import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { startTestServer, stopTestServer, api, loginAsAlice, testDataDir } from './helpers/server.js';
import { freePort } from './helpers/port-guard.js';

const require = createRequire(import.meta.url);
const Database = require('../server/node_modules/better-sqlite3');
const KEY = 'group-link-test-agent';
let owner, member;

before(async () => {
  await startTestServer({ PORT: await freePort(), HERMES_API_KEY: KEY });
  owner = await loginAsAlice();
  member = (await (await api('/api/auth/login', { method: 'POST', body: { username: 'bob', password: '1234' } })).json()).token;
});
after(() => stopTestServer());

const agent = (path, body) => api(path, { ...(body ? { method: 'POST', body } : {}), apiKey: KEY });
const asMember = () => api('/api/companion/group-link', { token: member });
/** Write the row the way nothing legitimate does: straight into the trip database, past the write route's validation. */
function plant(groupUrl) {
  const db = new Database(join(testDataDir(), 'trip.db'));
  try {
    db.prepare('INSERT OR REPLACE INTO companion_connection VALUES (1,?,?,?,?,?)')
      .run(groupUrl, 'trip_bot', '/group KIN-ABCDEFGH', new Date(Date.now() + 60000).toISOString(), new Date().toISOString());
  } finally { db.close(); }
}

test('anonymous is refused', async () => {
  assert.equal((await api('/api/companion/group-link')).status, 401);
});

test('no link stored: a member reads { group_url: null }', async () => {
  const res = await asMember();
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { group_url: null });
});

test('a member and an organizer read exactly { group_url }, never the binding command, bot or timestamp; the response is not cached', async () => {
  const set = await agent('/api/agent/companion/connection', {
    group_url: 'https://t.me/+example', bot_username: 'trip_bot', binding_command: '/group KIN-ABCDEFGH', binding_expires_at: new Date(Date.now() + 60000).toISOString(),
  });
  assert.equal(set.status, 200);
  for (const token of [member, owner]) {
    const res = await api('/api/companion/group-link', { token });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const raw = await res.text();
    assert.deepEqual(JSON.parse(raw), { group_url: 'https://t.me/+example' });
    for (const secret of ['KIN-ABCDEFGH', 'trip_bot', 'Kinerary_bot', 'checked_at', 'binding']) assert.ok(!raw.includes(secret), `${secret} must not be served`);
  }
  // The member still cannot reach the organizer's route, which carries the command.
  assert.equal((await api('/api/companion/connection', { token: member })).status, 403);
});

test('a public username link is accepted by the same pattern the write route uses', async () => {
  assert.equal((await agent('/api/agent/companion/connection', { group_url: 'https://t.me/trip_family' })).status, 200);
  assert.deepEqual(await (await asMember()).json(), { group_url: 'https://t.me/trip_family' });
});

test('a hostile stored value reads null', async () => {
  for (const hostile of ['javascript:alert(1)', 'https://evil.example/+x', 'http://t.me/+example', 'https://t.me.evil.example/+x', 'https://t.me/+x/../../y', 'https://user@t.me/+x', ' https://t.me/+x', '']) {
    plant(hostile);
    const res = await asMember();
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { group_url: null }, `stored ${JSON.stringify(hostile)} must read null`);
  }
  // And a SQL NULL.
  plant(null);
  assert.deepEqual(await (await asMember()).json(), { group_url: null });
});

test('the agent key may read it (a documented choice: the link is data any member reads)', async () => {
  plant('https://t.me/+agentok');
  const res = await agent('/api/companion/group-link');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { group_url: 'https://t.me/+agentok' });
});
