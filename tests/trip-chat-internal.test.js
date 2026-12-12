/**
 * trip-chat-internal.test.js — the trip site's half of the relay's chat routes
 * (docs/specs/sprint-9/x-web-group-chat.md, slice S5). The relay (S6) reaches these through the runtime gateway with the
 * trip's own key; nothing here is a member route.
 *
 *   GET   /api/internal/control-plane/chat/pending?after&wait   long-poll for member rows
 *   POST  /api/internal/control-plane/chat/ack                  an addressed pending row was delivered
 *   POST  /api/internal/control-plane/chat/state                delivered -> answered|unanswered, pending -> expired, local -> delivered (an
 *                                                               unaddressed row the relay forwarded: D11, AC-54)
 *   POST  /api/internal/control-plane/chat/messages             the companion writes into the room
 *   PATCH /api/internal/control-plane/chat/messages/<seq>       the companion edits its own message
 *   POST  /api/internal/control-plane/chat/typing               "the companion is writing"
 *   POST  /api/internal/control-plane/chat/status               the room's status line ("the companion is checking": a closed key, never words)
 *
 * Criteria pinned here: AC-16 (the site half: the exchange key and a matching trip id, else refused with no body), AC-21 (a
 * pending row older than ten minutes expires and is never delivered), AC-22 (an unaddressed row is still served, as context),
 * and from "Security and boundary notes": the companion's row is written with audience 'all' explicitly, a member never sees an
 * internal field, and the agent key and a member's session are not the exchange key.
 *
 * The `--require` preload is the same seam trip-chat.test.js uses for the `web_chat` switch until the registry names it.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, cpSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort } from './helpers/port-guard.js';

const require = createRequire(import.meta.url);
const Database = require('../server/node_modules/better-sqlite3');
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..');
const FIXTURE = JSON.parse(readFileSync(join(HERE, 'fixtures', 'trip.config.json'), 'utf8'));
const AGENT_KEY = 'test-hermes-key';
const EXCHANGE_KEY = 'test-dedicated-exchange-key';
const TRIP_ID = 'trip_chatinternal01';
const BASE = '/api/internal/control-plane/chat';

const preloadDir = mkdtempSync(join(tmpdir(), 'chat-internal-switch-'));
const preload = join(preloadDir, 'web-chat-switch.cjs');
writeFileSync(preload, `
const registry = require(${JSON.stringify(join(REPO, 'shared', 'feature-switches.js'))});
if (!registry.findSwitch('web_chat')) {
  const original = registry.findSwitch;
  registry.findSwitch = (name) => (name === 'web_chat'
    ? { name: 'web_chat', summary: 'test stand-in', surfaces: ['site'], memberVisible: true }
    : original(name));
}
`);
after(() => rmSync(preloadDir, { recursive: true, force: true }));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function withServer(features, fn) {
  const port = await freePort();
  const base = `http://localhost:${port}`;
  const dataDir = mkdtempSync(join(tmpdir(), 'trip-chat-internal-'));
  const tripDir = join(dataDir, 'trip');
  cpSync(join(HERE, 'fixtures'), tripDir, { recursive: true });
  const cfg = JSON.parse(JSON.stringify(FIXTURE));
  if (features !== undefined) cfg.features = features;
  writeFileSync(join(tripDir, 'trip.config.json'), JSON.stringify(cfg, null, 2));
  mkdirSync(join(dataDir, 'site'), { recursive: true });
  const manifest = join(dataDir, 'identity.json');
  writeFileSync(manifest, JSON.stringify({ version: 1, tripId: TRIP_ID, owner: { userId: 'user_chatowner001', username: 'alice' } }));
  const proc = spawn('node', [join(REPO, 'server', 'server.js')], {
    cwd: join(REPO, 'server'),
    env: { ...process.env, PORT: String(port), TRIP_DIR: tripDir, DATA_DIR: dataDir, NODE_OPTIONS: `--require ${preload}`,
      SITE_DIR: join(dataDir, 'site'), AVATARS_DIR: join(dataDir, 'avatars'),
      JWT_SECRET: 'test-secret-000', IMMICH_URL: '', IMMICH_API_KEY: '', HERMES_API_KEY: AGENT_KEY, SEED_PASSWORD: '1234',
      CONTROL_PLANE_EXCHANGE_KEY: EXCHANGE_KEY, CONTROL_PLANE_IDENTITY_FILE: manifest },
  });
  let log = '';
  proc.stderr.on('data', (c) => { log += c; });
  proc.stdout.on('data', (c) => { log += c; });
  const db = () => { const d = new Database(join(dataDir, 'trip.db')); d.pragma('busy_timeout = 3000'); return d; };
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
        await sleep(100);
      }
      throw new Error(`${username} could not log in`);
    };
    const tokens = { bob: await tokenFor('bob'), eve: await tokenFor('eve'), alice: await tokenFor('alice') };
    const call = async (headers, path, init = {}) => {
      const res = await fetch(`${base}${path}`, { ...init, headers: { ...headers, ...(init.body ? { 'Content-Type': 'application/json' } : {}) } });
      const text = await res.text();
      let body = null;
      try { body = JSON.parse(text); } catch { /* not JSON */ }
      return { status: res.status, text, body, headers: res.headers };
    };
    const asMember = (name) => ({ Authorization: `Bearer ${tokens[name]}` });
    const internal = ({ key = EXCHANGE_KEY, trip = TRIP_ID } = {}) => ({ ...(key ? { 'x-api-key': key } : {}), ...(trip ? { 'x-control-plane-trip-id': trip } : {}) });
    // The relay's calls. A body carries the trip id the way the gateway sends it; GET carries it in a header.
    const pending = (query = '', opts) => call(internal(opts), `${BASE}/pending${query}`);
    const send = (method, path, fields, { key = EXCHANGE_KEY, trip = TRIP_ID } = {}) => call(
      internal({ key, trip: null }), `${BASE}${path}`, { method, body: JSON.stringify({ ...(trip ? { tripId: trip } : {}), ...fields }) });
    const ack = (seq, opts) => send('POST', '/ack', { seq }, opts);
    const state = (seq, relay_state, opts) => send('POST', '/state', { seq, relay_state }, opts);
    const say = (fields, opts) => send('POST', '/messages', fields, opts);
    const edit = (seq, fields, opts) => send('PATCH', `/messages/${seq}`, fields, opts);
    const typing = (seconds, opts) => send('POST', '/typing', { seconds }, opts);
    const memberPost = (name, body) => call(asMember(name), '/api/chat/messages', { method: 'POST', body: JSON.stringify(body) });
    const memberRead = async (name, path = '/api/chat/messages') => (await call(asMember(name), path)).body;
    await fn({ call, asMember, internal, pending, send, ack, state, say, edit, typing, memberPost, memberRead, db, base, tokens });
  } finally {
    proc.kill();
    await new Promise((resolve) => { proc.on('exit', resolve); setTimeout(resolve, 2000); });
    rmSync(dataDir, { recursive: true, force: true });
  }
}

const insertMember = (d, author, text, { addressed = 1, state = 'pending', createdAt = new Date().toISOString(), audience = 'all' } = {}) =>
  Number(d.prepare(`INSERT INTO chat_messages (author_kind, author, text, addressed, audience, relay_state, created_at)
    VALUES ('member', ?, ?, ?, ?, ?, ?)`).run(author, text, addressed, audience, state, createdAt).lastInsertRowid);
const stateOf = (d, seq) => d.prepare('SELECT relay_state FROM chat_messages WHERE seq = ?').get(seq)?.relay_state;
const count = (d) => d.prepare('SELECT count(*) n FROM chat_messages').get().n;

describe('web_chat OFF', () => {
  test('every internal chat route answers 409 feature_off to the exchange key, and 401 with no body to anyone else', async () => {
    await withServer(undefined, async (t) => {
      const authed = [
        await t.pending(), await t.ack(1), await t.state(1, 'answered'), await t.say({ text: 'hi', request_id: 'r1' }),
        await t.edit(1, { text: 'x' }), await t.typing(3), await t.send('POST', '/status', { key: 'checking', seconds: 5 }),
        await t.send('POST', '/images', { request_id: 'off-1', png_base64: 'iVBORw0KGgo=' }),
      ];
      for (const res of authed) { assert.equal(res.status, 409); assert.deepEqual(res.body, { error: 'feature_off' }); }
      const refused = [
        await t.pending('', { key: null }), await t.ack(1, { key: 'nope' }), await t.say({ text: 'hi', request_id: 'r1' }, { key: AGENT_KEY }),
        await t.send('POST', '/images', { request_id: 'off-2', png_base64: 'iVBORw0KGgo=' }, { key: AGENT_KEY }),
      ];
      for (const res of refused) { assert.equal(res.status, 401); assert.equal(res.text, ''); }
      const d = t.db();
      try { assert.equal(count(d), 0); } finally { d.close(); }
    });
  });
});

describe('web_chat ON', () => {
  let stop; let t;
  before(async () => {
    await new Promise((resolve, reject) => {
      withServer({ web_chat: true }, async (ctx) => { t = ctx; resolve(); await new Promise((r) => { stop = r; }); }).catch(reject);
    });
  });
  after(() => stop?.());

  const routes = () => [
    ['pending', () => t.pending('?after=0')],
    ['ack', (o) => t.ack(1, o)],
    ['state', (o) => t.state(1, 'answered', o)],
    ['messages', (o) => t.say({ text: 'should never be stored', request_id: 'auth-probe' }, o)],
    ['messages/1', (o) => t.edit(1, { text: 'should never be stored' }, o)],
    ['typing', (o) => t.typing(5, o)],
    ['status', (o) => t.send('POST', '/status', { key: 'checking', seconds: 5 }, o)],
    ['images', (o) => t.send('POST', '/images', { request_id: 'auth-probe-img', png_base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==' }, o)],
  ];

  test('AC-16: no exchange key, a wrong key, the agent key, a member session: 401 with no body, and nothing is stored', async () => {
    const d = t.db();
    try {
      const before = count(d);
      const mk = (name) => ({ Authorization: `Bearer ${t.tokens[name]}` });
      for (const [name] of routes()) {
        const method = name === 'pending' ? 'GET' : name === 'messages/1' ? 'PATCH' : 'POST';
        const body = method === 'GET' ? undefined : JSON.stringify({ tripId: TRIP_ID, seq: 1, relay_state: 'answered', text: 'should never be stored', request_id: 'auth-probe', seconds: 5 });
        const path = `${BASE}/${name}${name === 'pending' ? '?after=0' : ''}`;
        const attempts = {
          'no key': { 'x-control-plane-trip-id': TRIP_ID },
          'wrong key': { 'x-api-key': 'not-the-key', 'x-control-plane-trip-id': TRIP_ID },
          'the agent key': { 'x-api-key': AGENT_KEY, 'x-control-plane-trip-id': TRIP_ID },
          'a member session': { ...mk('bob'), 'x-control-plane-trip-id': TRIP_ID },
          'a member session in the key header': { 'x-api-key': t.tokens.bob, 'x-control-plane-trip-id': TRIP_ID },
          'an organizer session': { ...mk('alice'), 'x-control-plane-trip-id': TRIP_ID },
        };
        for (const [who, headers] of Object.entries(attempts)) {
          const res = await t.call(headers, path, { method, ...(body ? { body } : {}) });
          assert.equal(res.status, 401, `${method} ${name} with ${who}`);
          assert.equal(res.text, '', `${method} ${name} with ${who}: no body`);
        }
      }
      assert.equal(count(d), before);
    } finally { d.close(); }
  });

  test('AC-16: the right key with another trip id, or none, is 403 with no body', async () => {
    const d = t.db();
    try {
      const before = count(d);
      for (const trip of ['trip_someoneelse01', '', null]) {
        const got = [
          await t.pending('?after=0', { trip }),
          await t.ack(1, { trip }), await t.state(1, 'answered', { trip }), await t.say({ text: 'x', request_id: 'r' }, { trip }),
          await t.edit(1, { text: 'x' }, { trip }), await t.typing(2, { trip }), await t.send('POST', '/status', { key: 'checking', seconds: 2 }, { trip }),
        ];
        for (const res of got) { assert.equal(res.status, 403, `trip ${JSON.stringify(trip)}`); assert.equal(res.text, ''); }
      }
      assert.equal(count(d), before);
    } finally { d.close(); }
  });

  test('every internal answer is uncacheable', async () => {
    assert.equal((await t.pending('?after=0')).headers.get('cache-control'), 'no-store');
    assert.equal((await t.pending('?after=0', { key: null })).headers.get('cache-control'), 'no-store');
  });

  describe('pending', () => {
    test('member rows after a cursor, oldest first, addressed or not, with the author and the name the trip uses; never a companion row', async () => {
      const d = t.db();
      let a; let b; let c;
      try {
        const base = Number(d.prepare('SELECT COALESCE(MAX(seq),0) m FROM chat_messages').get().m);
        a = insertMember(d, 'bob', 'first');
        b = insertMember(d, 'eve', 'overheard', { addressed: 0, state: 'local' });
        d.prepare("INSERT INTO chat_messages (author_kind, author, text, audience, relay_state, created_at) VALUES ('companion', NULL, 'COMPANION-ROW', 'all', 'local', ?)").run(new Date().toISOString());
        c = insertMember(d, 'bob', 'third');
        insertMember(d, 'alice', 'ORGANIZERS-ONLY-ROW', { audience: 'organizers' });
        insertMember(d, 'alice', 'NO-SUCH-AUDIENCE-ROW', { audience: 'nobody' });
        const res = await t.pending(`?after=${base}`);
        assert.equal(res.status, 200);
        assert.deepEqual(res.body.messages.map((m) => m.seq), [a, b, c]);
        const [m1, m2] = res.body.messages;
        assert.deepEqual(Object.keys(m1).sort(), ['addressed', 'author', 'created_at', 'display_name', 'relay_state', 'seq', 'text'].sort());
        assert.equal(m1.author, 'bob'); assert.equal(m1.text, 'first'); assert.equal(m1.addressed, 1); assert.equal(m1.relay_state, 'pending');
        assert.equal(m2.addressed, 0); assert.equal(m2.relay_state, 'local');
        const name = d.prepare("SELECT COALESCE(NULLIF(name_en, ''), name) n FROM users WHERE username = 'bob'").get().n;
        assert.equal(m1.display_name, name);
        assert.ok(!res.text.includes('COMPANION-ROW'));
        assert.ok(!res.text.includes('ORGANIZERS-ONLY-ROW') && !res.text.includes('NO-SUCH-AUDIENCE-ROW'), 'only audience all reaches the companion');
        assert.equal(res.body.cursor, c, 'the cursor is the highest row returned');
        assert.equal(res.body.has_more, false);
      } finally { d.close(); }
    });

    test('a page is at most 50 rows and has_more says so; the cursor is the highest row examined', async () => {
      const d = t.db();
      try {
        const base = Number(d.prepare('SELECT COALESCE(MAX(seq),0) m FROM chat_messages').get().m);
        d.transaction(() => { for (let i = 0; i < 60; i++) insertMember(d, 'bob', `bulk ${i}`, { addressed: 0, state: 'local' }); })();
        const one = await t.pending(`?after=${base}`);
        assert.equal(one.body.messages.length, 50);
        assert.equal(one.body.has_more, true);
        assert.equal(one.body.cursor, base + 50);
        const two = await t.pending(`?after=${one.body.cursor}`);
        assert.equal(two.body.messages.length, 10); assert.equal(two.body.has_more, false);
      } finally { d.close(); }
    });

    test('a page is bounded by bytes (at least one row), so the relay\'s answer cap cannot be outgrown by legal rows', async () => {
      const d = t.db();
      try {
        const base = Number(d.prepare('SELECT COALESCE(MAX(seq),0) m FROM chat_messages').get().m);
        const big = 'ש'.repeat(8000); // a row a member could not post (4000) but the page bound must hold for anyway
        d.transaction(() => { for (let i = 0; i < 40; i++) insertMember(d, 'bob', big, { addressed: 0, state: 'local' }); })();
        const res = await t.pending(`?after=${base}`);
        assert.ok(Buffer.byteLength(res.text) <= 200_000, `${Buffer.byteLength(res.text)} bytes`);
        assert.ok(res.body.messages.length >= 1 && res.body.messages.length < 40);
        assert.equal(res.body.has_more, true);
        assert.equal(res.body.cursor, res.body.messages[res.body.messages.length - 1].seq);
        d.prepare('DELETE FROM chat_messages WHERE seq > ?').run(base);
      } finally { d.close(); }
    });

    test('AC-21: an addressed row pending for over ten minutes expires, is served as expired, and is never delivered', async () => {
      const d = t.db();
      try {
        const base = Number(d.prepare('SELECT COALESCE(MAX(seq),0) m FROM chat_messages').get().m);
        const old = new Date(Date.now() - 11 * 60_000).toISOString();
        const fresh = new Date(Date.now() - 9 * 60_000).toISOString();
        const stale = insertMember(d, 'bob', 'too old', { createdAt: old });
        const young = insertMember(d, 'bob', 'young enough', { createdAt: fresh });
        const staleDelivered = insertMember(d, 'bob', 'old but delivered', { createdAt: old, state: 'delivered' });
        const res = await t.pending(`?after=${base}`);
        const byseq = Object.fromEntries(res.body.messages.map((m) => [m.seq, m.relay_state]));
        assert.equal(byseq[stale], 'expired');
        assert.equal(byseq[young], 'pending');
        assert.equal(byseq[staleDelivered], 'delivered');
        assert.equal(stateOf(d, stale), 'expired');
        // Acknowledging an expired row does not revive it; neither does a state call.
        const a = await t.ack(stale);
        assert.equal(a.status, 200); assert.equal(a.body.relay_state, 'expired');
        assert.equal(stateOf(d, stale), 'expired');
        // A row that went stale between the relay's pull and its ack is expired by the ack, not delivered.
        const late = insertMember(d, 'bob', 'went stale', { createdAt: old });
        const lateAck = await t.ack(late);
        assert.equal(lateAck.body.relay_state, 'expired');
        assert.equal(stateOf(d, late), 'expired');
      } finally { d.close(); }
    });

    test('a long-poll with nothing new holds for the wait and answers an empty page, cursor unchanged', async () => {
      const d = t.db(); const top = Number(d.prepare('SELECT COALESCE(MAX(seq),0) m FROM chat_messages').get().m); d.close();
      const started = Date.now();
      const res = await t.pending(`?after=${top}&wait=1`);
      const took = Date.now() - started;
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { messages: [], cursor: top, has_more: false, bot_behavior: 'default' });
      assert.ok(took >= 900 && took < 2500, `held ${took} ms`);
    });

    test('a long-poll wakes on a member\'s message, well before its wait is up', async () => {
      const d = t.db(); const top = Number(d.prepare('SELECT COALESCE(MAX(seq),0) m FROM chat_messages').get().m); d.close();
      const started = Date.now();
      const waiting = t.pending(`?after=${top}&wait=20`);
      await sleep(300);
      const posted = await t.memberPost('bob', { text: 'wake up' });
      assert.equal(posted.status, 201);
      const res = await waiting;
      const took = Date.now() - started;
      assert.equal(res.status, 200);
      assert.deepEqual(res.body.messages.map((m) => m.text), ['wake up']);
      assert.ok(took < 1500, `woke after ${took} ms`);
    });

    // Boundary review of S5, F3: the held long-polls are capped; the relay holds one per trip.
    test('at most PENDING_MAX_HELD long-polls are held; one more answers 429 at once; a short poll still works', async () => {
      const { PENDING_MAX_HELD } = require('../server/trip-chat.js');
      const d = t.db(); const top = Number(d.prepare('SELECT COALESCE(MAX(seq),0) m FROM chat_messages').get().m); d.close();
      const held = Array.from({ length: PENDING_MAX_HELD }, () => t.pending(`?after=${top}&wait=3`));
      await sleep(300);
      const extra = await t.pending(`?after=${top}&wait=3`);
      assert.equal(extra.status, 429);
      assert.equal((await t.pending(`?after=${top}&wait=0`)).status, 200, 'a poll that does not hold is never refused');
      for (const r of await Promise.all(held)) assert.equal(r.status, 200);
    });

    test('a client that goes away leaves no waiter behind (the next poll still works)', async () => {
      const d = t.db(); const top = Number(d.prepare('SELECT COALESCE(MAX(seq),0) m FROM chat_messages').get().m); d.close();
      const controller = new AbortController();
      const gone = fetch(`${t.base}${BASE}/pending?after=${top}&wait=20`, { headers: t.internal(), signal: controller.signal }).catch(() => 'aborted');
      await sleep(200); controller.abort(); assert.equal(await gone, 'aborted');
      await t.memberPost('bob', { text: 'after the abort' });
      const res = await t.pending(`?after=${top}&wait=1`);
      assert.equal(res.body.messages.at(-1).text, 'after the abort');
    });

    test('query validation: after and wait are plain integers, wait at most 25', async () => {
      for (const q of ['?after=-1', '?after=x', '?after=1.5', '?after=1&after=2', '?wait=26', '?wait=-1', '?wait=x', '?wait=1e1', '?wait[a]=1', '?after[a]=1']) {
        const res = await t.pending(q);
        assert.equal(res.status, 400, q);
      }
      assert.equal((await t.pending('?wait=0')).status, 200);
    });
  });

  describe('ack', () => {
    test('an addressed pending row becomes delivered; again is the same; a local row and a companion row are not delivered', async () => {
      const d = t.db();
      try {
        const row = insertMember(d, 'bob', 'ack me');
        const first = await t.ack(row);
        assert.equal(first.status, 200); assert.deepEqual(first.body, { seq: row, relay_state: 'delivered' });
        assert.equal(stateOf(d, row), 'delivered');
        const again = await t.ack(row);
        assert.equal(again.status, 200); assert.equal(again.body.relay_state, 'delivered');
        const local = insertMember(d, 'bob', 'family only', { addressed: 0, state: 'local' });
        assert.equal((await t.ack(local)).body.relay_state, 'local');
        assert.equal(stateOf(d, local), 'local');
        const answered = insertMember(d, 'bob', 'done', { state: 'answered' });
        assert.equal((await t.ack(answered)).body.relay_state, 'answered');
        const companion = Number(d.prepare("INSERT INTO chat_messages (author_kind, text, audience, relay_state, created_at) VALUES ('companion', 'c', 'all', 'local', ?)").run(new Date().toISOString()).lastInsertRowid);
        assert.equal((await t.ack(companion)).status, 404);
        assert.equal((await t.ack(99999999)).status, 404);
        assert.equal(stateOf(d, companion), 'local');
      } finally { d.close(); }
    });

    // Boundary review of S5, F2: a row pending never served does not exist for the relay.
    test('an organizers-only member row: ack, state and reply_to_seq answer as if it did not exist, and change nothing', async () => {
      const d = t.db();
      try {
        const hidden = insertMember(d, 'bob', 'ORGANIZERS ONLY', { audience: 'organizers' });
        assert.equal((await t.ack(hidden)).status, 404);
        assert.equal((await t.state(hidden, 'expired')).status, 404);
        const reply = await t.say({ text: 'a reply', request_id: 'f2-reply', reply_to_seq: hidden });
        assert.equal(reply.status, 404);
        assert.equal(stateOf(d, hidden), 'pending');
        d.prepare("UPDATE chat_messages SET created_at = ? WHERE seq = ?").run(new Date(Date.now() - 11 * 60_000).toISOString(), hidden);
        await t.ack(insertMember(d, 'bob', 'sweep trigger'));
        assert.equal(stateOf(d, hidden), 'pending', 'the expiry sweep leaves an organizers-only row alone');
      } finally { d.close(); }
    });

    test('input validation', async () => {
      for (const body of [{}, { seq: 0 }, { seq: -1 }, { seq: '1' }, { seq: 1.5 }, { seq: null }, { seq: [1] }, { seq: 1, extra: true }]) {
        const res = await t.send('POST', '/ack', body);
        assert.equal(res.status, 400, JSON.stringify(body));
      }
      assert.equal((await t.call(t.internal({ trip: null }), `${BASE}/ack`, { method: 'POST', body: JSON.stringify({ tripId: TRIP_ID, seq: [1] }) })).status, 400);
    });
  });

  describe('state', () => {
    const ladder = async (from, to) => {
      const d = t.db();
      try {
        // A `local` member row is one nobody addressed to the companion (addressed 0): that is the only kind the site ever stores as local.
        const row = insertMember(d, 'bob', `${from} to ${to}`, { state: from, addressed: from === 'local' ? 0 : 1 });
        const res = await t.state(row, to);
        return { res, now: stateOf(d, row) };
      } finally { d.close(); }
    };

    test('the allowed moves: delivered to answered or unanswered, a late answer unanswered to answered, pending to expired, a forwarded local row to delivered', async () => {
      for (const [from, to] of [['delivered', 'answered'], ['delivered', 'unanswered'], ['unanswered', 'answered'], ['pending', 'expired'], ['local', 'delivered']]) {
        const { res, now } = await ladder(from, to);
        assert.equal(res.status, 200, `${from} -> ${to}`); assert.equal(res.body.relay_state, to); assert.equal(now, to);
      }
    });

    test('the same state again is a no-op 200 (a retried call); every other move is 409 and changes nothing', async () => {
      const states = ['pending', 'delivered', 'answered', 'unanswered', 'expired', 'local'];
      const allowed = new Set(['delivered>answered', 'delivered>unanswered', 'unanswered>answered', 'pending>expired', 'local>delivered']);
      for (const from of states) {
        for (const to of states) {
          const { res, now } = await ladder(from, to);
          if (from === to) { assert.equal(res.status, 200, `${from} -> ${to}`); assert.equal(now, from); continue; }
          if (allowed.has(`${from}>${to}`)) continue;
          assert.equal(res.status, 409, `${from} -> ${to}`);
          assert.equal(now, from, `${from} -> ${to} must change nothing`);
        }
      }
    });

    // D11 / AC-54: a switch-off row the relay forwarded (judge YES, quiet named) is moved local -> delivered by the relay's own state route, and by
    // nothing else. The move is for a member row nobody addressed (addressed 0) and for the whole room; every other `local` row stays put.
    test('local to delivered is for an unaddressed member row only: an addressed one (which the site never stores as local), an organizers-only row and a companion row are refused', async () => {
      const d = t.db();
      try {
        const addressed = insertMember(d, 'bob', 'odd: addressed and local', { state: 'local', addressed: 1 });
        const res = await t.state(addressed, 'delivered');
        assert.equal(res.status, 409); assert.equal(res.body.error, 'transition_not_allowed');
        assert.equal(stateOf(d, addressed), 'local');
        const hidden = insertMember(d, 'bob', 'organizers only', { state: 'local', addressed: 0, audience: 'organizers' });
        assert.equal((await t.state(hidden, 'delivered')).status, 404);
        assert.equal(stateOf(d, hidden), 'local');
        const companion = Number(d.prepare("INSERT INTO chat_messages (author_kind, text, audience, relay_state, created_at) VALUES ('companion', 'c', 'all', 'local', ?)").run(new Date().toISOString()).lastInsertRowid);
        assert.equal((await t.state(companion, 'delivered')).status, 404);
        assert.equal(stateOf(d, companion), 'local');
        // The promoted row then walks the ordinary ladder, and cannot go back to local or be moved by /ack.
        const ok = insertMember(d, 'bob', 'judged', { state: 'local', addressed: 0 });
        assert.equal((await t.state(ok, 'delivered')).status, 200);
        assert.equal((await t.ack(ok)).body.relay_state, 'delivered');
        assert.equal((await t.state(ok, 'local')).status, 409);
        assert.equal(stateOf(d, ok), 'delivered');
        assert.equal((await t.state(ok, 'answered')).status, 200);
        assert.equal((await t.state(ok, 'local')).status, 409);
        assert.equal(stateOf(d, ok), 'answered');
        // /ack never promotes a local row: it stays the addressed-pending route.
        const stays = insertMember(d, 'bob', 'ack must not promote', { state: 'local', addressed: 0 });
        assert.equal((await t.ack(stays)).body.relay_state, 'local');
        assert.equal(stateOf(d, stays), 'local');
      } finally { d.close(); }
    });

    test('a forwarded unaddressed row, once delivered, is answered by the companion\'s reply that names it, and a member reads the state as it reads any row (same fields, nothing added)', async () => {
      const d = t.db();
      try {
        const row = insertMember(d, 'bob', 'anyone know a good place?', { state: 'local', addressed: 0 });
        const before = (await t.memberRead('eve')).messages.find((m) => m.seq === row);
        assert.equal((await t.state(row, 'delivered')).status, 200);
        const mid = (await t.memberRead('eve')).messages.find((m) => m.seq === row);
        assert.equal(mid.relay_state, 'delivered'); assert.equal(mid.addressed, 0);
        assert.deepEqual(Object.keys(mid).sort(), Object.keys(before).sort(), 'a member sees no field it did not see before');
        assert.equal((await t.say({ text: 'Try the place by the river.', request_id: 'local-reply-1', reply_to_seq: row })).status, 201);
        assert.equal(stateOf(d, row), 'answered', 'the companion\'s reply is linked to the row');
        const after = (await t.memberRead('eve')).messages.find((m) => m.seq === row);
        assert.equal(after.relay_state, 'answered');
      } finally { d.close(); }
    });

    test('unanswered back to pending is refused: the row sits below the relay\'s cursor and its age would expire it again', async () => {
      const { res, now } = await ladder('unanswered', 'pending');
      assert.equal(res.status, 409); assert.equal(now, 'unanswered');
    });

    test('a stale pending row cannot be moved on by anything but expiry', async () => {
      const d = t.db();
      try {
        const row = insertMember(d, 'bob', 'stale', { createdAt: new Date(Date.now() - 20 * 60_000).toISOString() });
        const res = await t.state(row, 'delivered');
        assert.equal(res.status, 409);
        assert.equal(stateOf(d, row), 'expired');
      } finally { d.close(); }
    });

    test('unknown seq 404, a companion row 404, an unknown or non-string relay_state 400', async () => {
      const d = t.db();
      try {
        assert.equal((await t.state(99999999, 'answered')).status, 404);
        const companion = Number(d.prepare("INSERT INTO chat_messages (author_kind, text, audience, relay_state, created_at) VALUES ('companion', 'c', 'all', 'local', ?)").run(new Date().toISOString()).lastInsertRowid);
        assert.equal((await t.state(companion, 'answered')).status, 404);
        const row = insertMember(d, 'bob', 'x', { state: 'delivered' });
        for (const bad of ['done', '', 5, null, ['answered'], 'ANSWERED']) assert.equal((await t.state(row, bad)).status, 400, JSON.stringify(bad));
        assert.equal((await t.send('POST', '/state', { seq: row })).status, 400);
        assert.equal((await t.send('POST', '/state', { seq: row, relay_state: 'answered', text: 'extra' })).status, 400);
        assert.equal(stateOf(d, row), 'delivered');
      } finally { d.close(); }
    });
  });

  describe('messages', () => {
    test('a companion row is stored with audience all, local, no author; members see it and none of its internals', async () => {
      const d = t.db();
      try {
        const res = await t.say({ text: '  Hello family  ', request_id: 'req-0001' });
        assert.equal(res.status, 201);
        assert.deepEqual(Object.keys(res.body), ['seq']);
        const stored = d.prepare('SELECT * FROM chat_messages WHERE seq = ?').get(res.body.seq);
        assert.equal(stored.author_kind, 'companion'); assert.equal(stored.author, null);
        assert.equal(stored.audience, 'all'); assert.equal(stored.relay_state, 'local');
        assert.equal(stored.text, 'Hello family');
        for (const who of ['bob', 'eve']) {
          const room = await t.memberRead(who);
          const seen = room.messages.find((m) => m.seq === res.body.seq);
          assert.ok(seen, `${who} sees the companion's row`);
          assert.equal(seen.author_kind, 'companion');
          assert.ok(!('audience' in seen) && !('client_nonce' in seen) && !('request_id' in seen));
          const changes = await t.memberRead(who, '/api/chat/changes?after=0');
          assert.ok(changes.changes.some((m) => m.seq === res.body.seq));
          assert.ok(!JSON.stringify(room).includes('req-0001') && !JSON.stringify(changes).includes('req-0001'), 'the request id is internal');
        }
        // And the relay never gets its own row back.
        assert.ok(!(await t.pending('?after=0')).text.includes('Hello family'));
      } finally { d.close(); }
    });

    test('a late reply that names a row already marked unanswered makes it answered (a slow answer is still an answer)', async () => {
      const d = t.db();
      try {
        const asked = insertMember(d, 'bob', 'a question the companion took its time over', { state: 'unanswered' });
        const late = await t.say({ text: 'sorry for the wait: here is the answer', request_id: 'req-late', reply_to_seq: asked });
        assert.equal(late.status, 201);
        assert.equal(stateOf(d, asked), 'answered');
        // A reply that names nothing, or an expired row, changes nothing.
        const expired = insertMember(d, 'bob', 'too old', { state: 'expired' });
        await t.say({ text: 'about the old one', request_id: 'req-late2', reply_to_seq: expired });
        assert.equal(stateOf(d, expired), 'expired');
      } finally { d.close(); }
    });

    test('the same request_id stores one row and answers the stored seq, and does not mark a reply a second time', async () => {
      const d = t.db();
      try {
        const asked = insertMember(d, 'bob', 'question', { state: 'delivered' });
        const first = await t.say({ text: 'answer', request_id: 'req-idem', reply_to_seq: asked });
        assert.equal(first.status, 201);
        assert.equal(stateOf(d, asked), 'answered');
        d.prepare("UPDATE chat_messages SET relay_state = 'unanswered' WHERE seq = ?").run(asked);
        const again = await t.say({ text: 'answer (retry, edited)', request_id: 'req-idem', reply_to_seq: asked });
        assert.equal(again.status, 200);
        assert.equal(again.body.seq, first.body.seq);
        assert.equal(stateOf(d, asked), 'unanswered', 'a replay does not touch the reply target');
        assert.equal(d.prepare("SELECT count(*) n FROM chat_messages WHERE client_nonce = 'req-idem'").get().n, 1);
        assert.equal(d.prepare('SELECT text FROM chat_messages WHERE seq = ?').get(first.body.seq).text, 'answer');
      } finally { d.close(); }
    });

    test('reply_to_seq marks a delivered member row answered in the same call; any other state is left alone; unknown stores nothing', async () => {
      const d = t.db();
      try {
        const delivered = insertMember(d, 'bob', 'q1', { state: 'delivered' });
        const pending = insertMember(d, 'bob', 'q2', { state: 'pending' });
        const local = insertMember(d, 'bob', 'q3', { addressed: 0, state: 'local' });
        assert.equal((await t.say({ text: 'a1', request_id: 'r-d', reply_to_seq: delivered })).status, 201);
        assert.equal((await t.say({ text: 'a2', request_id: 'r-p', reply_to_seq: pending })).status, 201);
        assert.equal((await t.say({ text: 'a3', request_id: 'r-l', reply_to_seq: local })).status, 201);
        assert.equal(stateOf(d, delivered), 'answered'); assert.equal(stateOf(d, pending), 'pending'); assert.equal(stateOf(d, local), 'local');
        const before = count(d);
        assert.equal((await t.say({ text: 'a4', request_id: 'r-u', reply_to_seq: 99999999 })).status, 404);
        assert.equal(count(d), before);
      } finally { d.close(); }
    });

    test('a request_id taken by a MEMBER nonce or another author does not collide; member nonces do not see companion ids', async () => {
      const posted = await t.memberPost('bob', { text: 'mine', client_nonce: 'shared-id' });
      assert.equal(posted.status, 201);
      const res = await t.say({ text: 'companion', request_id: 'shared-id' });
      assert.equal(res.status, 201);
      const again = await t.memberPost('eve', { text: 'eve too', client_nonce: 'shared-id' });
      assert.equal(again.status, 201);
    });

    test('input validation: text 1..8000, request_id at most 64 of a plain alphabet, no unknown fields; nothing stored', async () => {
      const d = t.db();
      try {
        const before = count(d);
        const bad = [
          {}, { request_id: 'r' }, { text: 'x' }, { text: '', request_id: 'r' }, { text: '  \n ', request_id: 'r' }, { text: 5, request_id: 'r' },
          { text: ['a'], request_id: 'r' }, { text: 'a'.repeat(8001), request_id: 'r' }, { text: 'a\u0000b', request_id: 'r' },
          { text: 'ok', request_id: '' }, { text: 'ok', request_id: 'r'.repeat(65) }, { text: 'ok', request_id: 'a b' }, { text: 'ok', request_id: 5 },
          { text: 'ok', request_id: 'r', reply_to_seq: 0 }, { text: 'ok', request_id: 'r', reply_to_seq: '1' }, { text: 'ok', request_id: 'r', reply_to_seq: 1.5 },
          { text: 'ok', request_id: 'r', audience: 'organizers' }, { text: 'ok', request_id: 'r', author: 'bob' }, { text: 'ok', request_id: 'r', relay_state: 'pending' },
        ];
        for (const body of bad) assert.equal((await t.say(body)).status, 400, JSON.stringify(body).slice(0, 80));
        for (const raw of ['[1,2]', '"x"', 'null']) {
          const res = await t.call(t.internal({ trip: null }), `${BASE}/messages`, { method: 'POST', body: raw });
          assert.ok([400, 403].includes(res.status), raw);
        }
        assert.equal(count(d), before);
        assert.equal((await t.say({ text: 'a'.repeat(8000), request_id: 'r'.repeat(64) })).status, 201);
      } finally { d.close(); }
    });

    test('PATCH edits only a companion row; the edit reaches members\' change feed; a member row, a missing row and a bad seq are 404/400', async () => {
      const d = t.db();
      try {
        const made = await t.say({ text: 'first draft', request_id: 'req-edit' });
        const before = (await t.memberRead('bob', '/api/chat/changes?after=0')).cursor;
        const res = await t.edit(made.body.seq, { text: 'second draft' });
        assert.equal(res.status, 200); assert.deepEqual(res.body, { seq: made.body.seq });
        const changes = await t.memberRead('bob', `/api/chat/changes?after=${before}`);
        assert.deepEqual(changes.changes.map((m) => [m.seq, m.text]), [[made.body.seq, 'second draft']]);
        const member = insertMember(d, 'bob', 'not yours to edit');
        assert.equal((await t.edit(member, { text: 'hijack' })).status, 404);
        assert.equal(d.prepare('SELECT text FROM chat_messages WHERE seq = ?').get(member).text, 'not yours to edit');
        const system = Number(d.prepare("INSERT INTO chat_messages (author_kind, text, audience, created_at) VALUES ('system', 's', 'all', ?)").run(new Date().toISOString()).lastInsertRowid);
        assert.equal((await t.edit(system, { text: 'hijack' })).status, 404);
        assert.equal((await t.edit(99999999, { text: 'x' })).status, 404);
        for (const bad of [{}, { text: '' }, { text: 'a'.repeat(8001) }, { text: 5 }, { text: 'ok', author: 'bob' }, { text: 'ok', audience: 'organizers' }]) {
          assert.equal((await t.edit(made.body.seq, bad)).status, 400, JSON.stringify(bad));
        }
        assert.equal((await t.call(t.internal({ trip: null }), `${BASE}/messages/abc`, { method: 'PATCH', body: JSON.stringify({ tripId: TRIP_ID, text: 'x' }) })).status, 400);
        assert.equal((await t.call(t.internal({ trip: null }), `${BASE}/messages/0`, { method: 'PATCH', body: JSON.stringify({ tripId: TRIP_ID, text: 'x' }) })).status, 400);
        assert.equal(d.prepare('SELECT text FROM chat_messages WHERE seq = ?').get(made.body.seq).text, 'second draft');
        // An edit never changes who wrote the row, who may see it, or its state.
        const row = d.prepare('SELECT author_kind, audience, relay_state FROM chat_messages WHERE seq = ?').get(made.body.seq);
        assert.deepEqual({ ...row }, { author_kind: 'companion', audience: 'all', relay_state: 'local' });
      } finally { d.close(); }
    });
  });

  describe('blocks (S8: AC-28, AC-29)', () => {
    const blockRow = async (who, seq) => (await t.memberRead(who)).messages.find((m) => m.seq === seq);
    // WEB_CHAT_EVIDENCE=1 prints the request and the response a member's browser then gets (the handover's live evidence).
    const EVIDENCE = process.env.WEB_CHAT_EVIDENCE === '1';

    test('evidence: a hostile companion message and a member message with tokens, as a member reads them', { skip: !EVIDENCE }, async () => {
      const hostile = 'Hi [[item:<script>alert(1)</script>]] [[item:javascript:alert(1)]] [[action:call tel:+15551234567]] [[item:itm_real]] [[action:navigate item:itm_real]]';
      const sent = await t.say({ text: hostile, request_id: 'evidence-1' });
      console.log(`EVIDENCE S8 relay -> site: POST ${BASE}/messages ${JSON.stringify({ text: hostile, request_id: 'evidence-1' })} => ${sent.status} ${JSON.stringify(sent.body)}`);
      const read = await t.call(t.asMember('bob'), '/api/chat/messages?limit=1');
      console.log(`EVIDENCE S8 member bob: GET /api/chat/messages?limit=1 => ${read.status} ${JSON.stringify(read.body)}`);
      const memberText = 'try [[item:itm_real]] [[action:navigate item:itm_real]]';
      const posted = await t.memberPost('eve', { text: memberText, client_nonce: 'evidence-m1' });
      console.log(`EVIDENCE S8 member eve: POST /api/chat/messages ${JSON.stringify({ text: memberText })} => ${posted.status} ${JSON.stringify(posted.body)}`);
    });

    test('AC-28: a companion row\'s tokens become blocks, leave the text, and reach every member through the existing routes', async () => {
      const res = await t.say({ text: 'Dinner is at 20:30. [[item:itm_8f2c]] [[action:navigate item:itm_8f2c]] [[booking:17]]', request_id: 'blk-1' });
      assert.equal(res.status, 201);
      const expected = [
        { type: 'item', id: 'itm_8f2c', at: 19 },
        { type: 'action', action: 'navigate', id: 'itm_8f2c', target: { type: 'item', id: 'itm_8f2c' }, at: 19 },
        { type: 'booking', id: '17', at: 19 },
      ];
      const d = t.db();
      try {
        const stored = d.prepare('SELECT text, blocks FROM chat_messages WHERE seq = ?').get(res.body.seq);
        assert.equal(stored.text, 'Dinner is at 20:30.');
        assert.deepEqual(JSON.parse(stored.blocks), expected);
      } finally { d.close(); }
      for (const who of ['bob', 'eve']) {
        const seen = await blockRow(who, res.body.seq);
        assert.equal(seen.text, 'Dinner is at 20:30.'); assert.deepEqual(seen.blocks, expected);
        const changes = await t.memberRead(who, '/api/chat/changes?after=0');
        assert.deepEqual(changes.changes.find((m) => m.seq === res.body.seq).blocks, expected);
      }
    });

    test('AC-28/AC-29: a token that is not exactly a known type with a well-formed id stays in the text; no block is made', async () => {
      const text = 'x [[item:<script>alert(1)</script>]] [[item:javascript:alert(1)]] [[action:call tel:+15551234567]] [[action:navigate item:a extra]] [[day:2026-02-30]] [[booking:0]] [[photo:1]] y';
      const res = await t.say({ text, request_id: 'blk-2' });
      assert.equal(res.status, 201);
      const seen = await blockRow('bob', res.body.seq);
      assert.equal(seen.text, text); assert.equal(seen.blocks, null);
      const d = t.db();
      try { assert.equal(d.prepare('SELECT blocks FROM chat_messages WHERE seq = ?').get(res.body.seq).blocks, null); } finally { d.close(); }
    });

    test('a message of nothing but tokens is stored with empty text and its blocks (the raw text was checked first); real nothing is still 400', async () => {
      const res = await t.say({ text: '[[day:2026-12-03]]', request_id: 'blk-3' });
      assert.equal(res.status, 201);
      const seen = await blockRow('bob', res.body.seq);
      assert.equal(seen.text, ''); assert.deepEqual(seen.blocks, [{ type: 'day', id: '2026-12-03', at: 0 }]);
      assert.equal((await t.say({ text: '   ', request_id: 'blk-3b' })).status, 400);
    });

    test('a retried request id stores one row with one set of blocks', async () => {
      const a = await t.say({ text: 'Here [[item:itm_r1]]', request_id: 'blk-4' });
      const b = await t.say({ text: 'Here [[item:itm_r1]]', request_id: 'blk-4' });
      assert.equal(a.body.seq, b.body.seq);
      assert.deepEqual((await blockRow('bob', a.body.seq)).blocks, [{ type: 'item', id: 'itm_r1', at: 4 }]);
    });

    test('PATCH re-reads the blocks: tokens in the edit replace the old ones, an edit with none clears them, a half-written token is text', async () => {
      const made = await t.say({ text: 'draft [[booking:3]]', request_id: 'blk-5' });
      assert.deepEqual((await blockRow('bob', made.body.seq)).blocks, [{ type: 'booking', id: '3', at: 5 }]);
      assert.equal((await t.edit(made.body.seq, { text: 'draft [[item:itm_' })).status, 200);
      let seen = await blockRow('bob', made.body.seq);
      assert.equal(seen.text, 'draft [[item:itm_'); assert.equal(seen.blocks, null);
      assert.equal((await t.edit(made.body.seq, { text: 'final [[item:itm_ab]] [[action:ride item:itm_ab]]' })).status, 200);
      seen = await blockRow('bob', made.body.seq);
      assert.equal(seen.text, 'final');
      assert.deepEqual(seen.blocks.map((b) => b.type === 'action' ? `${b.action}:${b.target.id}` : `${b.type}:${b.id}`), ['item:itm_ab', 'ride:itm_ab']);
      const changes = await t.memberRead('bob', '/api/chat/changes?after=0');
      assert.deepEqual(changes.changes.find((m) => m.seq === made.body.seq).blocks, seen.blocks, 'the edited row reaches the change feed with its new blocks');
    });

    test('a member\'s message is never parsed: tokens stay in its text and it has no blocks, whoever reads it', async () => {
      const text = 'try [[item:itm_8f2c]] [[action:navigate item:itm_8f2c]] [[booking:17]]';
      const res = await t.memberPost('bob', { text, client_nonce: 'blk-member-1' });
      assert.equal(res.status, 201);
      assert.equal(res.body.text, text); assert.equal(res.body.blocks, null);
      const seen = await blockRow('eve', res.body.seq);
      assert.equal(seen.text, text); assert.equal(seen.blocks, null);
      // The relay hands the companion the text as written, too.
      const pulled = (await t.pending(`?after=${res.body.seq - 1}`)).body.messages.find((m) => m.seq === res.body.seq);
      assert.equal(pulled.text, text);
      const d = t.db();
      try {
        assert.equal(d.prepare('SELECT blocks FROM chat_messages WHERE seq = ?').get(res.body.seq).blocks, null);
        // Even a value that got into a member row's column some other way is never served.
        d.prepare('UPDATE chat_messages SET blocks = ? WHERE seq = ?').run(JSON.stringify([{ type: 'item', id: 'itm_x' }]), res.body.seq);
      } finally { d.close(); }
      assert.equal((await blockRow('eve', res.body.seq)).blocks, null);
    });

    test('a block that is not in the registry is dropped on the way out, not served', async () => {
      const made = await t.say({ text: 'plain words', request_id: 'blk-6' });
      const d = t.db();
      try {
        d.prepare('UPDATE chat_messages SET blocks = ? WHERE seq = ?').run(JSON.stringify([
          { type: 'item', id: '<img onerror=x>' }, { type: 'link', id: 'https://evil.test' }, { type: 'item', id: 'itm_ok' },
        ]), made.body.seq);
      } finally { d.close(); }
      assert.deepEqual((await blockRow('bob', made.body.seq)).blocks, [{ type: 'item', id: 'itm_ok' }]);
    });

    // Position: each place's tokens stand where they were written, and the row hands that back to every member.
    test('a two-place message round-trips `at`: stored with the block, served to members and in the change feed, each place\'s blocks at its own text', async () => {
      const text = 'Cafe Lumiere is cosy.\n[[item:cafe1]]\n[[action:navigate item:cafe1]]\n\nBistro Aurore has fine soup.\n[[item:bistro2]]\n[[action:navigate item:bistro2]]';
      const res = await t.say({ text, request_id: 'blk-at-1' });
      assert.equal(res.status, 201);
      const d = t.db();
      let storedBlocks;
      try { storedBlocks = JSON.parse(d.prepare('SELECT blocks FROM chat_messages WHERE seq = ?').get(res.body.seq).blocks); } finally { d.close(); }
      assert.deepEqual(storedBlocks.map((b) => b.at), [22, 23, 51, 51]);
      for (const who of ['bob', 'eve']) {
        const seen = await blockRow(who, res.body.seq);
        assert.equal(seen.text, 'Cafe Lumiere is cosy.\n\nBistro Aurore has fine soup.');
        assert.deepEqual(seen.blocks, storedBlocks);
        assert.ok(seen.text.slice(0, seen.blocks[0].at).trimEnd().endsWith('cosy.'));
        assert.ok(seen.text.slice(0, seen.blocks[1].at).trimEnd().endsWith('cosy.'));
        assert.equal(seen.blocks[2].at, seen.text.length); assert.equal(seen.blocks[3].at, seen.text.length);
        const changes = await t.memberRead(who, '/api/chat/changes?after=0');
        assert.deepEqual(changes.changes.find((m) => m.seq === res.body.seq).blocks, storedBlocks);
      }
    });

    test('an `at` that is not a safe integer inside the text is left off the block (the block stays), and an old row without `at` is served as it was', async () => {
      const made = await t.say({ text: 'plain words', request_id: 'blk-at-2' }); // 11 characters
      const d = t.db();
      const stash = (blocks) => d.prepare('UPDATE chat_messages SET blocks = ? WHERE seq = ?').run(JSON.stringify(blocks), made.body.seq);
      try {
        stash([{ type: 'item', id: 'a', at: 11 }, { type: 'item', id: 'b', at: 12 }, { type: 'item', id: 'c', at: -1 }, { type: 'item', id: 'd', at: 1.5 },
          { type: 'item', id: 'e', at: '3' }, { type: 'item', id: 'f' }, { type: 'item', id: 'g', at: 0, url: 'javascript:x' },
          { type: 'action', action: 'navigate', id: 'h', target: { type: 'item', id: 'h', at: 3 }, at: 4 }]);
        assert.deepEqual((await blockRow('bob', made.body.seq)).blocks, [
          { type: 'item', id: 'a', at: 11 }, { type: 'item', id: 'b' }, { type: 'item', id: 'c' }, { type: 'item', id: 'd' },
          { type: 'item', id: 'e' }, { type: 'item', id: 'f' }, { type: 'item', id: 'g', at: 0 },
          { type: 'action', action: 'navigate', id: 'h', target: { type: 'item', id: 'h' }, at: 4 },
        ]);
        stash([{ type: 'item', id: 'a', at: 2 }, { type: 'item', id: 'a', at: 5 }]);
        assert.deepEqual((await blockRow('bob', made.body.seq)).blocks, [{ type: 'item', id: 'a', at: 2 }], 'one block, whatever its positions');
      } finally { d.close(); }
    });

    test('PATCH re-reads the positions too: the edited text\'s tokens stand where the edit put them', async () => {
      const made = await t.say({ text: 'one [[item:p1]]', request_id: 'blk-at-3' });
      assert.equal((await t.edit(made.body.seq, { text: 'Alpha place.\n[[item:p1]]\n\nBeta place.\n[[item:p2]]' })).status, 200);
      const seen = await blockRow('bob', made.body.seq);
      assert.equal(seen.text, 'Alpha place.\n\nBeta place.');
      assert.deepEqual(seen.blocks.map((b) => [b.id, seen.text.slice(0, b.at).trimEnd().split('\n').pop()]), [['p1', 'Alpha place.'], ['p2', 'Beta place.']]);
    });
  });

  describe('images (the companion\'s map picture)', () => {
    const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    const picture = (fields, opts) => t.send('POST', '/images', fields, opts);

    test('a PNG becomes a companion row for everyone with no text and one inline attachment a member can fetch; a retry stores nothing more', async () => {
      const first = await picture({ request_id: 'map-req-1', png_base64: PNG });
      assert.equal(first.status, 201);
      const again = await picture({ request_id: 'map-req-1', png_base64: PNG });
      assert.equal(again.status, 200);
      assert.equal(again.body.seq, first.body.seq);
      const d = t.db();
      try {
        const row = d.prepare('SELECT author_kind, author, audience, relay_state, text FROM chat_messages WHERE seq = ?').get(first.body.seq);
        assert.deepEqual({ ...row }, { author_kind: 'companion', author: null, audience: 'all', relay_state: 'local', text: '' });
        assert.equal(d.prepare('SELECT count(*) n FROM chat_attachments WHERE message_seq = ?').get(first.body.seq).n, 1, 'one file, even after the retry');
      } finally { d.close(); }
      const seen = (await t.memberRead('eve')).messages.find((m) => m.seq === first.body.seq);
      assert.equal(seen.attachments.length, 1);
      assert.deepEqual({ filename: seen.attachments[0].filename, mime: seen.attachments[0].mime }, { filename: 'map.png', mime: 'image/png' });
      const file = await fetch(`${t.base}/api/chat/attachments/${seen.attachments[0].id}`, { headers: t.asMember('eve') });
      assert.equal(file.status, 200);
      assert.equal(file.headers.get('content-type'), 'image/png');
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), Buffer.from(PNG, 'base64'));
      const pulled = await t.pending('?after=0');
      assert.ok(!pulled.body.messages.some((m) => m.seq === first.body.seq), 'a companion picture is never pulled back to the relay');
    });

    test('only a PNG by its own bytes, only base64, at most 2 MB, no unknown field, a real reply target: else nothing is stored', async () => {
      const d = t.db();
      try {
        const before = count(d);
        const files = d.prepare('SELECT count(*) n FROM chat_attachments').get().n;
        const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]).toString('base64');
        const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64');
        const big = Buffer.concat([Buffer.from(PNG, 'base64'), Buffer.alloc(2 * 1024 * 1024)]).toString('base64');
        for (const [fields, status] of [
          [{ request_id: 'bad-1', png_base64: jpeg }, 400],
          [{ request_id: 'bad-2', png_base64: svg }, 400],
          [{ request_id: 'bad-3', png_base64: 'not base64!' }, 400],
          [{ request_id: 'bad-4', png_base64: big }, 400],
          [{ request_id: 'bad-5' }, 400],
          [{ request_id: 'bad 6', png_base64: PNG }, 400],
          [{ request_id: 'bad-7', png_base64: PNG, filename: 'x.html' }, 400],
          [{ request_id: 'bad-8', png_base64: PNG, reply_to_seq: 999999 }, 404],
        ]) {
          const r = await picture(fields);
          assert.equal(r.status, status, JSON.stringify(Object.keys(fields)));
        }
        assert.equal(count(d), before);
        assert.equal(d.prepare('SELECT count(*) n FROM chat_attachments').get().n, files);
      } finally { d.close(); }
    });

    test('the boundary: no key, a member session or another trip id is refused and stores nothing', async () => {
      const d = t.db();
      try {
        const before = count(d);
        assert.equal((await picture({ request_id: 'probe-1', png_base64: PNG }, { key: null })).status, 401);
        assert.equal((await picture({ request_id: 'probe-2', png_base64: PNG }, { key: 'wrong' })).status, 401);
        assert.equal((await picture({ request_id: 'probe-3', png_base64: PNG }, { trip: 'trip_anothertrip001' })).status, 403);
        const member = await t.call(t.asMember('bob'), `${BASE}/images`, { method: 'POST', body: JSON.stringify({ tripId: TRIP_ID, request_id: 'probe-4', png_base64: PNG }) });
        assert.equal(member.status, 401);
        assert.equal(count(d), before);
      } finally { d.close(); }
    });

    // #879 slice A. The places behind the picture ride the same call, are validated and capped by the site, and come back only through
    // the chat's member-authenticated message endpoints (AC-27, AC-28).
    const PLACES = [
      { n: 1, name: 'Petite Venise', address: 'Petite Venise, Colmar, Haut-Rhin, France', lat: 48.0735, lng: 7.3552 },
      { n: 2, name: 'Café de la Poste', kind: 'cafe', lat: 48.0791, lng: 7.3588 },
    ];
    const mapOf = async (seq, name = 'eve') => (await t.memberRead(name)).messages.find((m) => m.seq === seq);
    const refusedMaps = (extra = {}) => ({
      'more than 8 places': { places: Array.from({ length: 9 }, (_, i) => ({ n: i + 1, name: `Stop ${i}`, lat: 48 + i / 100, lng: 7 })) },
      'no places': { places: [] },
      'markup in a name': { places: [{ n: 1, name: '<img src=x onerror=alert(1)>', lat: 48, lng: 7 }] },
      'markup in an address': { places: [{ n: 1, name: 'A place', address: '"><script>alert(1)</script>', lat: 48, lng: 7 }] },
      'a bidi override in a name': { places: [{ n: 1, name: 'Caf\u202Eeoj.exe', lat: 48, lng: 7 }] },
      'places not an array': { places: { n: 1 } },
      'a place that is not an object': { places: ['Petite Venise'] },
      'latitude out of range': { places: [{ n: 1, name: 'A place', lat: 91, lng: 7 }] },
      'longitude out of range': { places: [{ n: 1, name: 'A place', lat: 48, lng: -181 }] },
      'latitude as a string': { places: [{ n: 1, name: 'A place', lat: '48.07', lng: 7.35 }] },
      'latitude not finite': { places: [{ n: 1, name: 'A place', lat: null, lng: 7.35 }] },
      'name over 90': { places: [{ n: 1, name: 'x'.repeat(91), lat: 48, lng: 7 }] },
      'address over 160': { places: [{ n: 1, name: 'A place', address: 'y'.repeat(161), lat: 48, lng: 7 }] },
      'kind over 40': { places: [{ n: 1, name: 'A place', kind: 'k'.repeat(41), lat: 48, lng: 7 }] },
      'name not a string': { places: [{ n: 1, name: 42, lat: 48, lng: 7 }] },
      'address not a string': { places: [{ n: 1, name: 'A place', address: { a: 1 }, lat: 48, lng: 7 }] },
      'name missing': { places: [{ n: 1, lat: 48, lng: 7 }] },
      'n missing': { places: [{ name: 'A place', lat: 48, lng: 7 }] },
      'n repeated': { places: [{ n: 1, name: 'A', lat: 48, lng: 7 }, { n: 1, name: 'B', lat: 48, lng: 7 }] },
      'a control character': { places: [{ n: 1, name: 'A\u0000place', lat: 48, lng: 7 }] },
      'map is a string': 'places',
      'map is an array': [PLACES[0]],
      'map is null': null,
      ...extra,
    });

    test('AC-27: a well-formed map is stored with the row and the member sees it; unknown keys are dropped, optional fields stay optional', async () => {
      const posted = await picture({ request_id: 'map-ok-1', png_base64: PNG, map: { places: [{ ...PLACES[0], rating: 5, href: 'javascript:alert(1)' }, PLACES[1]], bbox: [1, 2, 3, 4], route_links: { route: 'https://evil.example/' } } });
      assert.equal(posted.status, 201);
      assert.deepEqual(posted.body, { seq: posted.body.seq, map_stored: true });
      const seen = await mapOf(posted.body.seq);
      assert.deepEqual(seen.map, { places: PLACES });
      assert.equal(seen.attachments.length, 1, 'the picture is still there');
      const raw = JSON.stringify(seen);
      assert.ok(!/evil\.example|javascript:|bbox|route_links|rating/.test(raw), 'nothing outside the contract is served');
      const again = await picture({ request_id: 'map-ok-1', png_base64: PNG, map: { places: PLACES } });
      assert.equal(again.status, 200);
      assert.equal(again.body.seq, posted.body.seq);
    });

    test('AC-27: a map at the caps is accepted (8 places, name 90, address 160, kind 40, coordinates on the edge)', async () => {
      const places = Array.from({ length: 8 }, (_, i) => ({ n: i + 1, name: 'n'.repeat(90), address: 'a'.repeat(160), kind: 'k'.repeat(40), lat: i % 2 ? -90 : 90, lng: i % 2 ? 180 : -180 }));
      const r = await picture({ request_id: 'map-caps-1', png_base64: PNG, map: { places } });
      assert.equal(r.status, 201);
      assert.equal(r.body.map_stored, true);
      assert.equal((await mapOf(r.body.seq)).map.places.length, 8);
    });

    test('AC-27: a malformed map is refused and nothing of it is stored, but the picture is still posted; the answer says so', async () => {
      const d = t.db();
      try {
        let i = 0;
        for (const [why, map] of Object.entries(refusedMaps())) {
          i += 1;
          const r = await picture({ request_id: `map-bad-${i}`, png_base64: PNG, map });
          assert.equal(r.status, 201, why);
          assert.deepEqual(r.body, { seq: r.body.seq, map_stored: false }, why);
          assert.equal(d.prepare('SELECT map FROM chat_messages WHERE seq = ?').get(r.body.seq).map, null, `${why}: nothing stored`);
          assert.equal(d.prepare('SELECT count(*) n FROM chat_attachments WHERE message_seq = ?').get(r.body.seq).n, 1, `${why}: the picture is there`);
          const seen = await mapOf(r.body.seq);
          assert.ok(seen && !('map' in seen), `${why}: no map served`);
        }
      } finally { d.close(); }
    });

    test('a picture without a map keeps its answer and its row exactly as before', async () => {
      const r = await picture({ request_id: 'map-none-1', png_base64: PNG });
      assert.deepEqual(r.body, { seq: r.body.seq });
      const seen = await mapOf(r.body.seq);
      assert.ok(!('map' in seen));
    });

    test('AC-27: a value that reached the column some other way is re-checked on the way out and never served', async () => {
      const r = await picture({ request_id: 'map-tamper-1', png_base64: PNG, map: { places: PLACES } });
      const d = t.db();
      try {
        d.prepare('UPDATE chat_messages SET map = ? WHERE seq = ?').run(JSON.stringify({ places: [{ n: 1, name: '<img src=x onerror=alert(1)>'.padEnd(200, 'z'), lat: 48, lng: 7 }] }), r.body.seq);
        assert.ok(!('map' in (await mapOf(r.body.seq))), 'over-long name: dropped');
        d.prepare('UPDATE chat_messages SET map = ? WHERE seq = ?').run('{not json', r.body.seq);
        assert.ok(!('map' in (await mapOf(r.body.seq))), 'not JSON: dropped');
        d.prepare('UPDATE chat_messages SET map = ? WHERE seq = ?').run(JSON.stringify({ places: [{ n: 1, name: 'Fine', lat: 48, lng: 7, secret: 'x' }], extra: 1 }), r.body.seq);
        assert.deepEqual((await mapOf(r.body.seq)).map, { places: [{ n: 1, name: 'Fine', lat: 48, lng: 7 }] }, 'unknown keys never leave');
        // a member row never carries a map, whatever the column says
        const memberSeq = insertMember(d, 'bob', 'hello', {});
        d.prepare('UPDATE chat_messages SET map = ? WHERE seq = ?').run(JSON.stringify({ places: PLACES }), memberSeq);
        assert.ok(!('map' in (await mapOf(memberSeq))));
      } finally { d.close(); }
    });

    test('AC-28: without the viewer\'s session the chat endpoints answer 401 and no place appears; another trip\'s session gets nothing; the relay never gets it back', async () => {
      const r = await picture({ request_id: 'map-auth-1', png_base64: PNG, map: { places: PLACES } });
      assert.equal(r.body.map_stored, true);
      const jwt = require('../server/node_modules/jsonwebtoken');
      const foreign = jwt.sign({ username: 'bob' }, 'another-trips-secret-000', { expiresIn: '1h' });
      for (const [label, headers] of [['no session', {}], ['garbage token', { Authorization: 'Bearer nope' }], ['a session of another trip', { Authorization: `Bearer ${foreign}` }]]) {
        for (const path of ['/api/chat/messages', '/api/chat/changes?after=0', `/api/chat/messages?before=${r.body.seq + 1}`]) {
          const res = await t.call(headers, path);
          assert.equal(res.status, 401, `${label} ${path}`);
          assert.ok(!/Petite Venise|"places"|48\.0735/.test(res.text), `${label} ${path}: no place detail`);
        }
      }
      // the exchange key is not a member session
      const viaKey = await t.call({ 'x-api-key': EXCHANGE_KEY }, '/api/chat/messages');
      assert.equal(viaKey.status, 401);
      // the relay's long-poll serves member rows only: no companion picture, and so no map
      const pulled = await t.pending('?after=0');
      assert.ok(!/places|Petite Venise/.test(JSON.stringify(pulled.body)));
    });
  });

  describe('typing', () => {
    test('typing sets the room\'s typing_until up to ten seconds ahead, wakes the chat resource, and 0 clears it', async () => {
      const d = t.db();
      try {
        const rev = () => d.prepare("SELECT revision FROM trip_resource_revisions WHERE resource = 'chat'").get().revision;
        const typingUntil = () => d.prepare('SELECT typing_until FROM chat_room_state WHERE id = 1').get().typing_until;
        const before = rev();
        const res = await t.typing(10);
        assert.equal(res.status, 200); assert.deepEqual(Object.keys(res.body), ['ok']);
        const until = Date.parse(typingUntil());
        assert.ok(until > Date.now() + 8000 && until <= Date.now() + 10_500, `typing_until ${typingUntil()}`);
        assert.ok(rev() > before, 'the chat revision moved');
        assert.equal((await t.typing(0)).status, 200);
        assert.equal(typingUntil(), null);
      } finally { d.close(); }
    });

    test('seconds is an integer 0..10; anything else is 400 and changes nothing', async () => {
      const d = t.db();
      try {
        await t.typing(0);
        for (const bad of [11, -1, 1.5, '5', null, [5], 1e9, 'NaN']) {
          const res = await t.send('POST', '/typing', { seconds: bad });
          assert.equal(res.status, 400, String(bad));
        }
        assert.equal((await t.send('POST', '/typing', {})).status, 400);
        assert.equal((await t.send('POST', '/typing', { seconds: 3, who: 'bob' })).status, 400);
        assert.equal(d.prepare('SELECT typing_until FROM chat_room_state WHERE id = 1').get().typing_until, null);
      } finally { d.close(); }
    });
  });

  describe('status', () => {
    const roomStatus = (d) => d.prepare('SELECT status, status_until FROM chat_room_state WHERE id = 1').get();
    const rev = (d) => d.prepare("SELECT revision FROM trip_resource_revisions WHERE resource = 'chat'").get().revision;
    const asAgent = { 'x-api-key': AGENT_KEY };

    test('a set stores a KEY and its end, moves the chat revision once, writes no message, and members read it from changes and messages', async () => {
      const d = t.db();
      try {
        await t.send('POST', '/status', { key: null });
        const rows = count(d);
        const before = rev(d);
        const res = await t.send('POST', '/status', { key: 'checking', seconds: 60 });
        assert.equal(res.status, 200); assert.deepEqual(res.body, { ok: true });
        assert.equal(roomStatus(d).status, 'checking');
        const until = Date.parse(roomStatus(d).status_until);
        assert.ok(until > Date.now() + 55_000 && until <= Date.now() + 61_000, 'it ends sixty seconds from now');
        assert.ok(rev(d) > before, 'the chat revision moved, so open browsers refetch');
        assert.equal(count(d), rows, 'a status line is never a chat row');
        for (const name of ['bob', 'alice']) {
          const changes = await t.call(t.asMember(name), '/api/chat/changes?after=999999');
          assert.equal(changes.status, 200, name);
          assert.deepEqual(Object.keys(changes.body.status).sort(), ['key', 'seconds_left']);
          assert.equal(changes.body.status.key, 'checking');
          assert.ok(changes.body.status.seconds_left > 50 && changes.body.status.seconds_left <= 60, String(changes.body.status.seconds_left));
          assert.equal(changes.body.changes.length, 0, 'served even when no message changed');
          const page = await t.call(t.asMember(name), '/api/chat/messages');
          assert.equal(page.body.status.key, 'checking', `${name}: the first page carries it too`);
        }
        const again = rev(d);
        await t.call(t.asMember('bob'), '/api/chat/changes?after=0');
        assert.equal(rev(d), again, 'a read writes nothing');
      } finally { d.close(); }
    });

    test('a clear removes it, and a clear of nothing writes nothing (the revision does not move)', async () => {
      const d = t.db();
      try {
        await t.send('POST', '/status', { key: 'checking', seconds: 30 });
        assert.equal((await t.send('POST', '/status', { key: null })).status, 200);
        assert.deepEqual(roomStatus(d), { status: null, status_until: null });
        assert.equal((await t.call(t.asMember('bob'), '/api/chat/changes?after=0')).body.status, null);
        const before = rev(d);
        assert.equal((await t.send('POST', '/status', { key: null })).status, 200);
        assert.equal(rev(d), before, 'nothing changed, so nobody is woken');
      } finally { d.close(); }
    });

    test('it expires by itself: after its seconds the page says null, and the read wrote nothing', async () => {
      const d = t.db();
      try {
        await t.send('POST', '/status', { key: 'checking', seconds: 1 });
        await sleep(1300);
        const before = rev(d);
        assert.equal((await t.call(t.asMember('bob'), '/api/chat/changes?after=0')).body.status, null);
        assert.equal((await t.call(t.asMember('bob'), '/api/chat/messages')).body.status, null);
        assert.equal(rev(d), before);
        // and an unknown key already in the row (a later version, then a rollback) is no status either
        d.prepare("UPDATE chat_room_state SET status = 'writing-a-novel', status_until = ? WHERE id = 1").run(new Date(Date.now() + 60_000).toISOString());
        assert.equal((await t.call(t.asMember('bob'), '/api/chat/changes?after=0')).body.status, null);
        await t.send('POST', '/status', { key: null });
      } finally { d.close(); }
    });

    test('the companion\'s own row clears it in the same write (a message, and a picture)', async () => {
      const d = t.db();
      try {
        await t.send('POST', '/status', { key: 'checking', seconds: 60 });
        assert.equal((await t.say({ text: 'Dinner is at eight.', request_id: 'status-clear-1' })).status, 201);
        assert.equal(roomStatus(d).status, null);
        await t.send('POST', '/status', { key: 'checking', seconds: 60 });
        const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
        assert.equal((await t.send('POST', '/images', { request_id: 'status-clear-img', png_base64: png })).status, 201);
        assert.equal(roomStatus(d).status, null);
      } finally { d.close(); }
    });

    test('only a key from the closed set and 1..180 whole seconds are accepted; anything else is 400 and changes nothing', async () => {
      const d = t.db();
      try {
        await t.send('POST', '/status', { key: null });
        const before = rev(d);
        const bad = [
          { key: 'writing', seconds: 5 }, { key: 'Checking', seconds: 5 }, { key: 'checking' }, { key: 'checking', seconds: 0 },
          { key: 'checking', seconds: 181 }, { key: 'checking', seconds: 1.5 }, { key: 'checking', seconds: '5' }, { key: 'checking', seconds: null },
          { key: null, seconds: 5 }, { seconds: 5 }, {}, { key: 'checking', seconds: 5, text: 'The companion is checking the Eiffel Tower' },
          { key: ['checking'], seconds: 5 }, { key: { x: 1 }, seconds: 5 },
        ];
        for (const body of bad) assert.equal((await t.send('POST', '/status', body)).status, 400, JSON.stringify(body));
        assert.deepEqual(roomStatus(d), { status: null, status_until: null });
        assert.equal(rev(d), before);
      } finally { d.close(); }
    });

    test('the route is the relay\'s alone: the agent key, a member and an organizer cannot set it; the member routes refuse the exchange key and the agent', async () => {
      const d = t.db();
      try {
        await t.send('POST', '/status', { key: null });
        for (const headers of [asAgent, t.asMember('bob'), t.asMember('alice'), { 'x-api-key': t.tokens.bob }, {}]) {
          const res = await t.call({ ...headers, 'x-control-plane-trip-id': TRIP_ID }, `${BASE}/status`, { method: 'POST', body: JSON.stringify({ tripId: TRIP_ID, key: 'checking', seconds: 30 }) });
          assert.equal(res.status, 401, JSON.stringify(Object.keys(headers)));
          assert.equal(res.text, '');
        }
        assert.deepEqual(roomStatus(d), { status: null, status_until: null }, 'nothing was stored');
        await t.send('POST', '/status', { key: 'checking', seconds: 30 });
        // the line is served to a signed-in member and to nobody else: the agent key is a service account, the exchange key is not a member
        assert.equal((await t.call(asAgent, '/api/chat/changes?after=0')).status, 403);
        assert.equal((await t.call({ 'x-api-key': EXCHANGE_KEY }, '/api/chat/changes?after=0')).status, 401);
        assert.equal((await t.call({}, '/api/chat/changes?after=0')).status, 401);
        await t.send('POST', '/status', { key: null });
      } finally { d.close(); }
    });
  });

  // The web room's "Bot behavior" (spec D11): one three-way setting on the room's single state row, written by an organizer on the member
  // router, read by every member there, and said on every page the relay pulls. NULL (never set) is `default`; a stored value this code
  // does not know is `quiet`, the most restrictive.
  describe('bot behavior (D11)', () => {
    const stored = (d) => d.prepare('SELECT bot_behavior FROM chat_room_state WHERE id = 1').get().bot_behavior;
    const rev = (d) => d.prepare("SELECT revision FROM trip_resource_revisions WHERE resource = 'chat'").get().revision;
    const asAgent = { 'x-api-key': AGENT_KEY };
    const put = (headers, body) => t.call(headers, '/api/chat/settings', { method: 'PUT', body: JSON.stringify(body) });
    const read = (headers) => t.call(headers, '/api/chat/settings');
    const reset = (d) => d.prepare('UPDATE chat_room_state SET bot_behavior = NULL WHERE id = 1').run();

    test('a trip nobody has set is `default` for a member, an organizer and the relay: existing trips are unchanged', async () => {
      const d = t.db();
      try {
        reset(d);
        assert.equal(stored(d), null);
        for (const name of ['bob', 'eve', 'alice']) {
          const res = await read(t.asMember(name));
          assert.equal(res.status, 200, name);
          assert.deepEqual(res.body, { bot_behavior: 'default' }, name);
        }
        const page = await t.pending('?after=999999');
        assert.equal(page.body.bot_behavior, 'default');
      } finally { d.close(); }
    });

    test('an organizer sets each value; every member reads it back, and the read carries that one key and nothing else', async () => {
      const d = t.db();
      try {
        reset(d);
        for (const value of ['judge', 'quiet', 'default']) {
          const res = await put(t.asMember('alice'), { bot_behavior: value });
          assert.equal(res.status, 200, value);
          assert.deepEqual(res.body, { bot_behavior: value });
          assert.equal(stored(d), value);
          for (const name of ['bob', 'alice']) {
            const got = await read(t.asMember(name));
            assert.deepEqual(got.body, { bot_behavior: value }, name);
            assert.deepEqual(Object.keys(got.body), ['bot_behavior'], 'a member GET returns nothing else');
            assert.equal(got.headers.get('cache-control'), 'no-store');
          }
        }
      } finally { reset(d); d.close(); }
    });

    test('BOUNDARY: a member cannot write it (403 organizer_only), the agent key cannot (403), no session cannot (401), the exchange key is not a member credential (401); nothing is stored and the revision does not move', async () => {
      const d = t.db();
      try {
        reset(d);
        const before = rev(d);
        const refused = [
          [await put(t.asMember('bob'), { bot_behavior: 'judge' }), 403, { error: 'organizer_only' }],
          [await put(t.asMember('eve'), { bot_behavior: 'quiet' }), 403, { error: 'organizer_only' }],
          [await put(asAgent, { bot_behavior: 'judge' }), 403, { error: 'agent_not_allowed' }],
          [await put({}, { bot_behavior: 'judge' }), 401, null],
          [await put({ 'x-api-key': EXCHANGE_KEY }, { bot_behavior: 'judge' }), 401, null],
          [await put({ 'x-api-key': t.tokens.bob }, { bot_behavior: 'judge' }), 401, null],
        ];
        for (const [res, status, body] of refused) {
          assert.equal(res.status, status, res.text);
          if (body) assert.deepEqual(res.body, body);
        }
        assert.equal(stored(d), null, 'nothing was stored');
        assert.equal(rev(d), before, 'and nothing woke the open browsers');
        // The read is the member's: the agent and anonymous callers do not get it either.
        assert.equal((await read(asAgent)).status, 403);
        assert.equal((await read({})).status, 401);
        assert.equal((await read({ 'x-api-key': EXCHANGE_KEY })).status, 401);
      } finally { d.close(); }
    });

    test('a write that is not exactly one of the three values is 400 and stores nothing: unknown values, other cases, other fields, other shapes', async () => {
      const d = t.db();
      try {
        reset(d);
        const bad = [
          { bot_behavior: 'loud' }, { bot_behavior: 'Judge' }, { bot_behavior: ' judge' }, { bot_behavior: '' }, { bot_behavior: null },
          { bot_behavior: 1 }, { bot_behavior: true }, { bot_behavior: ['judge'] }, { bot_behavior: { judge: true } },
          {}, { behavior: 'judge' }, { bot_behavior: 'judge', extra: 1 }, { bot_behavior: 'judge', status: 'checking' },
        ];
        for (const body of bad) {
          const res = await put(t.asMember('alice'), body);
          assert.equal(res.status, 400, JSON.stringify(body));
          assert.deepEqual(res.body, { error: 'invalid_settings' });
        }
        for (const raw of ['null', '[]', '"judge"', '7']) {
          const res = await t.call(t.asMember('alice'), '/api/chat/settings', { method: 'PUT', body: raw });
          assert.equal(res.status, 400, raw);
        }
        assert.equal(stored(d), null);
      } finally { d.close(); }
    });

    test('FAIL SAFE: a stored value this code does not know is served as `quiet`, to members and to the relay; NULL is `default`', async () => {
      const d = t.db();
      try {
        for (const garbage of ['chatty', 'JUDGE', '', 'judge ', '0']) {
          d.prepare('UPDATE chat_room_state SET bot_behavior = ? WHERE id = 1').run(garbage);
          assert.deepEqual((await read(t.asMember('bob'))).body, { bot_behavior: 'quiet' }, JSON.stringify(garbage));
          assert.equal((await t.pending('?after=999999')).body.bot_behavior, 'quiet', JSON.stringify(garbage));
        }
        reset(d);
        assert.deepEqual((await read(t.asMember('bob'))).body, { bot_behavior: 'default' });
      } finally { reset(d); d.close(); }
    });

    test('the relay\'s pending page says the setting every time, an empty page too, and follows a write', async () => {
      const d = t.db();
      try {
        reset(d);
        const top = Number(d.prepare('SELECT COALESCE(MAX(seq),0) m FROM chat_messages').get().m);
        assert.deepEqual((await t.pending(`?after=${top}`)).body, { messages: [], cursor: top, has_more: false, bot_behavior: 'default' });
        await put(t.asMember('alice'), { bot_behavior: 'judge' });
        const mine = insertMember(d, 'bob', 'where is the lobby?', { addressed: 0, state: 'local' });
        const page = await t.pending(`?after=${top}`);
        assert.equal(page.body.bot_behavior, 'judge');
        assert.deepEqual(page.body.messages.map((m) => m.seq), [mine]);
        assert.equal(page.body.messages[0].relay_state, 'local', 'the row itself is unchanged: still local');
        await put(t.asMember('alice'), { bot_behavior: 'quiet' });
        assert.equal((await t.pending(`?after=${top}&wait=1`)).body.bot_behavior, 'quiet');
        // it is the relay's page only: a member's session and the agent key cannot read it
        assert.equal((await t.call(t.asMember('bob'), `${BASE}/pending?after=0`)).status, 401);
      } finally { reset(d); d.close(); }
    });

    test('a write moves the chat revision once (open browsers refetch), writes no chat row, and the same value again changes nothing', async () => {
      const d = t.db();
      try {
        reset(d);
        const rows = count(d);
        const before = rev(d);
        await put(t.asMember('alice'), { bot_behavior: 'judge' });
        const after = rev(d);
        assert.ok(after > before, 'the chat revision moved');
        assert.equal(count(d), rows, 'a setting is never a chat row');
        await put(t.asMember('alice'), { bot_behavior: 'judge' });
        assert.equal(rev(d), after, 'the same value again writes nothing, so nothing is refetched');
        await t.call(t.asMember('bob'), '/api/chat/settings');
        assert.equal(rev(d), after, 'a read writes nothing');
      } finally { reset(d); d.close(); }
    });

    test('it does not leak into the rows or the room feed: messages and changes carry no setting, and the settings route is not a way to read the status line or the typing clock', async () => {
      const d = t.db();
      try {
        await put(t.asMember('alice'), { bot_behavior: 'judge' });
        await t.send('POST', '/status', { key: 'checking', seconds: 30 });
        const got = await read(t.asMember('bob'));
        assert.deepEqual(got.body, { bot_behavior: 'judge' });
        assert.ok(!got.text.includes('checking'));
        await t.send('POST', '/status', { key: null });
      } finally { reset(d); d.close(); }
    });
  });

  test('the member routes are unchanged: the exchange key is not a member credential', async () => {
    for (const path of ['/api/chat/changes?after=0', '/api/chat/messages']) {
      const res = await t.call({ 'x-api-key': EXCHANGE_KEY }, path);
      assert.equal(res.status, 401, path);
    }
    const res = await t.call({ ...t.asMember('bob') }, `${BASE}/pending`, { method: 'GET' });
    assert.equal(res.status, 401);
  });
});

// The two halves together: the real trip site behind the real runtime gateway, with a stub of the control plane's route registry. This
// is what the relay (S6) will do, so it is also the request/response evidence for the boundary review.
describe('through the runtime gateway', () => {
  const GATEWAY_ENV = (registry) => ({
    NODE_ENV: 'test', CONTROL_PLANE_INTERNAL_ORIGIN: registry, RUNTIME_EXCHANGE_KEY: EXCHANGE_KEY,
    RUNTIME_COOKIE_SECRET: 'cookie-secret-at-least-random', PORTAL_ORIGIN: 'https://app.example.test', RUNTIME_ORIGIN: 'https://runtime.example.test',
  });
  async function withGateway(features, fn) {
    await withServer(features, async (t) => {
      const { createServer } = await import('node:http');
      const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
      // The registry knows two trip ids and sends both to this one site: the site is what decides which id is its own.
      const registry = createServer((req, res) => {
        res.setHeader('content-type', 'application/json');
        if (req.headers['x-api-key'] !== EXCHANGE_KEY) { res.statusCode = 401; return res.end('{}'); }
        const id = decodeURIComponent((req.url.match(/^\/internal\/runtime-routes\/([^/]+)$/) || [])[1] || '');
        if (id !== TRIP_ID && id !== 'trip_anothertrip001') { res.statusCode = 404; return res.end('{}'); }
        res.end(JSON.stringify({ routeRef: 'route_abcdefgh', upstreamOrigin: t.base, upstreamBasePath: '', tripKey: 'shared' }));
      });
      const registryOrigin = await listen(registry);
      const saved = Object.fromEntries(Object.keys(GATEWAY_ENV('')).map((k) => [k, process.env[k]]));
      for (const [k, v] of Object.entries(GATEWAY_ENV(registryOrigin))) process.env[k] = v;
      const gateway = (await import(`../control-plane/runtime-gateway/server.js?e2e=${Math.random()}`)).createRuntimeGateway();
      const origin = await listen(gateway);
      const via = async (method, trip, path, { body, headers = { 'x-api-key': EXCHANGE_KEY } } = {}) => {
        const res = await fetch(`${origin}/internal/t/${trip}/chat/${path}`, {
          method, headers: { ...headers, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        const text = await res.text();
        let json = null; try { json = JSON.parse(text); } catch { /* no body */ }
        return { status: res.status, text, body: json };
      };
      try { await fn({ ...t, via }); } finally {
        // The gateway reads its environment at import; give it back so a site started later does not inherit it.
        for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
        for (const s of [gateway, registry]) { s.closeAllConnections?.(); await new Promise((r) => s.close(r)); }
      }
    });
  }

  test('the relay\'s whole round trip, six routes through the gateway, on the exchange key', async () => {
    await withGateway({ web_chat: true }, async (t) => {
      const posted = (await t.memberPost('bob', { text: 'Where is dinner?' })).body;
      await t.memberPost('eve', { text: 'just us', addressed: false });
      const got = await t.via('GET', TRIP_ID, 'pending?after=0&wait=1');
      assert.equal(got.status, 200);
      assert.deepEqual(got.body.messages.map((m) => [m.author, m.text, m.relay_state]), [['bob', 'Where is dinner?', 'pending'], ['eve', 'just us', 'local']]);
      assert.equal((await t.via('POST', TRIP_ID, 'ack', { body: { seq: posted.seq } })).body.relay_state, 'delivered');
      assert.equal((await t.via('POST', TRIP_ID, 'typing', { body: { seconds: 5 } })).status, 200);
      const said = await t.via('POST', TRIP_ID, 'messages', { body: { text: 'At seven.', request_id: 'gw-req-1', reply_to_seq: posted.seq } });
      assert.equal(said.status, 201);
      assert.equal((await t.via('POST', TRIP_ID, 'messages', { body: { text: 'At seven.', request_id: 'gw-req-1', reply_to_seq: posted.seq } })).body.seq, said.body.seq);
      assert.equal((await t.via('PATCH', TRIP_ID, `messages/${said.body.seq}`, { body: { text: 'At seven, at the harbour.' } })).status, 200);
      assert.equal((await t.via('POST', TRIP_ID, 'state', { body: { seq: posted.seq, relay_state: 'answered' } })).body.relay_state, 'answered');
      const d = t.db();
      try {
        const row = d.prepare('SELECT author_kind, author, audience, relay_state, text FROM chat_messages WHERE seq = ?').get(said.body.seq);
        assert.deepEqual({ ...row }, { author_kind: 'companion', author: null, audience: 'all', relay_state: 'local', text: 'At seven, at the harbour.' });
        assert.equal(d.prepare('SELECT count(*) n FROM chat_messages WHERE author_kind = ?').get('companion').n, 1, 'the retried send stored one row');
      } finally { d.close(); }
      const seen = await t.memberRead('eve');
      assert.ok(seen.messages.some((m) => m.author_kind === 'companion' && m.text === 'At seven, at the harbour.'), 'a member sees the companion\'s message');
      assert.equal(got.body.bot_behavior, 'default', 'the room\'s Bot behavior reaches the relay through the gateway, resolved');
      const again = await t.via('GET', TRIP_ID, `pending?after=${got.body.cursor}&wait=0`);
      assert.deepEqual(again.body.messages, [], 'a companion row is never pulled back');
      assert.equal((await t.call(t.asMember('alice'), '/api/chat/settings', { method: 'PUT', body: JSON.stringify({ bot_behavior: 'judge' }) })).status, 200);
      assert.equal((await t.via('GET', TRIP_ID, `pending?after=${got.body.cursor}&wait=0`)).body.bot_behavior, 'judge', 'an organizer\'s change is on the next page, empty or not');
      // A long-poll through the gateway wakes on a member's message.
      const started = Date.now();
      const waiting = t.via('GET', TRIP_ID, `pending?after=${got.body.cursor}&wait=20`);
      await sleep(300); await t.memberPost('bob', { text: 'And after?' });
      const woke = await waiting;
      assert.deepEqual(woke.body.messages.map((m) => m.text), ['And after?']);
      assert.ok(Date.now() - started < 1500, "woken by the insert, not by the fallback poll");
    });
  });

  // D11 / AC-54: a forwarded switch-off row is promoted local -> delivered through the gateway, and settled. WEB_CHAT_EVIDENCE=1 prints each
  // request and response (the handover's live evidence for the narrowed route).
  test('a forwarded switch-off row through the gateway: local -> delivered on the exchange key, then answered; a member, the agent key and a wrong key cannot move it; nothing a member reads gains a field', async () => {
    const EVIDENCE = process.env.WEB_CHAT_EVIDENCE === '1';
    const show = (label, req, res) => { if (EVIDENCE) console.log(`EVIDENCE ${label}: ${req} => ${res.status} ${res.text || '(no body)'}`); };
    await withGateway({ web_chat: true }, async (t) => {
      const judged = (await t.memberPost('bob', { text: 'anyone know the wifi password?', addressed: false })).body;
      const hidden = (() => { const d = t.db(); try { return insertMember(d, 'bob', 'organizers only', { addressed: 0, state: 'local', audience: 'organizers' }); } finally { d.close(); } })();
      const memberBefore = (await t.memberRead('eve')).messages.find((m) => m.seq === judged.seq);
      assert.equal(memberBefore.relay_state, 'local');
      show('1 member eve reads the row first', 'GET /api/chat/messages', { status: 200, text: JSON.stringify(memberBefore) });

      // who may NOT move it
      const asMember = await t.call(t.asMember('bob'), `${BASE}/state`, { method: 'POST', body: JSON.stringify({ tripId: TRIP_ID, seq: judged.seq, relay_state: 'delivered' }) });
      show('2 member session (bob, the author) -> site', `POST ${BASE}/state {seq:${judged.seq}, relay_state:'delivered'}`, asMember);
      const viaMember = await t.via('POST', TRIP_ID, 'state', { body: { seq: judged.seq, relay_state: 'delivered' }, headers: t.asMember('bob') });
      show('3 member session -> gateway', `POST /internal/t/${TRIP_ID}/chat/state`, viaMember);
      const viaAgent = await t.via('POST', TRIP_ID, 'state', { body: { seq: judged.seq, relay_state: 'delivered' }, headers: { 'x-api-key': AGENT_KEY } });
      show('4 agent key -> gateway', `POST /internal/t/${TRIP_ID}/chat/state`, viaAgent);
      const viaWrong = await t.via('POST', TRIP_ID, 'state', { body: { seq: judged.seq, relay_state: 'delivered' }, headers: { 'x-api-key': 'not-the-key' } });
      show('5 wrong key -> gateway', `POST /internal/t/${TRIP_ID}/chat/state`, viaWrong);
      const memberRoute = await t.call(t.asMember('bob'), '/api/chat/state', { method: 'POST', body: JSON.stringify({ seq: judged.seq, relay_state: 'delivered' }) });
      show('6 member route that does not exist', 'POST /api/chat/state', memberRoute);
      for (const r of [asMember, viaMember, viaAgent, viaWrong]) assert.equal(r.status, 401, r.text);
      assert.ok(memberRoute.status === 404 || memberRoute.status === 401, `${memberRoute.status}`);
      const d0 = t.db();
      try { assert.equal(d0.prepare('SELECT relay_state FROM chat_messages WHERE seq = ?').get(judged.seq).relay_state, 'local', 'nothing but the exchange key moved it'); } finally { d0.close(); }

      // the exchange key may
      const up = await t.via('POST', TRIP_ID, 'state', { body: { seq: judged.seq, relay_state: 'delivered' } });
      show('7 exchange key: local -> delivered (through the gateway)', `POST /internal/t/${TRIP_ID}/chat/state {seq:${judged.seq}, relay_state:'delivered'}`, up);
      assert.equal(up.status, 200); assert.deepEqual(up.body, { seq: judged.seq, relay_state: 'delivered' });
      const memberMid = (await t.memberRead('eve')).messages.find((m) => m.seq === judged.seq);
      show('8 member eve reads the row now', 'GET /api/chat/messages', { status: 200, text: JSON.stringify(memberMid) });
      assert.equal(memberMid.relay_state, 'delivered');
      assert.deepEqual(Object.keys(memberMid).sort(), Object.keys(memberBefore).sort(), 'the field set a member reads is unchanged');
      const strip = await t.call(t.asMember('alice'), '/api/chat/organizer');
      assert.ok(!strip.body.items.some((i) => i.kind === 'unanswered' && i.seq === judged.seq), 'delivered is not on the strip: it is being worked on');

      // refused moves
      const hiddenUp = await t.via('POST', TRIP_ID, 'state', { body: { seq: hidden, relay_state: 'delivered' } });
      show('9 exchange key: an organizers-only unaddressed row', `POST /internal/t/${TRIP_ID}/chat/state {seq:${hidden}, relay_state:'delivered'}`, hiddenUp);
      assert.equal(hiddenUp.status, 404);
      const ok = await t.via('POST', TRIP_ID, 'state', { body: { seq: judged.seq, relay_state: 'answered' } });
      assert.equal(ok.status, 200);
      const back = await t.via('POST', TRIP_ID, 'state', { body: { seq: judged.seq, relay_state: 'local' } });
      show('10 exchange key: answered -> local', `POST /internal/t/${TRIP_ID}/chat/state {seq:${judged.seq}, relay_state:'local'}`, back);
      assert.equal(back.status, 409); assert.equal(back.body.relay_state, 'answered');
      const addressed = (await t.memberPost('bob', { text: 'Victor, where is dinner?' })).body;
      const pend = await t.via('POST', TRIP_ID, 'state', { body: { seq: addressed.seq, relay_state: 'delivered' } });
      show('11 exchange key: an addressed pending row via /state (that is /ack\'s move)', `POST /internal/t/${TRIP_ID}/chat/state {seq:${addressed.seq}, relay_state:'delivered'}`, pend);
      assert.equal(pend.status, 409);

      // unanswered ends on the organizer strip; answered does not
      const second = (await t.memberPost('bob', { text: 'and the pool hours?', addressed: false })).body;
      assert.equal((await t.via('POST', TRIP_ID, 'state', { body: { seq: second.seq, relay_state: 'delivered' } })).status, 200);
      assert.equal((await t.via('POST', TRIP_ID, 'state', { body: { seq: second.seq, relay_state: 'unanswered' } })).status, 200);
      const strip2 = await t.call(t.asMember('alice'), '/api/chat/organizer');
      const listed = strip2.body.items.filter((i) => i.kind === 'unanswered');
      show('12 organizer alice: GET /api/chat/organizer (unanswered items)', 'GET /api/chat/organizer', { status: strip2.status, text: JSON.stringify(listed) });
      assert.deepEqual(listed.map((i) => i.seq), [second.seq]);
      const memberStrip = await t.call(t.asMember('bob'), '/api/chat/organizer');
      show('13 member bob: GET /api/chat/organizer', 'GET /api/chat/organizer', memberStrip);
      assert.equal(memberStrip.status, 403);
    });
  });

  test('#879: a map picture through the gateway carries its places to the site, which stores them with the row; a malformed map still posts the picture', async () => {
    await withGateway({ web_chat: true }, async (t) => {
      const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
      const places = [{ n: 1, name: 'Petite Venise', address: 'Colmar, France', lat: 48.0735, lng: 7.3552 }];
      const good = await t.via('POST', TRIP_ID, 'images', { body: { request_id: 'gw-mapp-1', png_base64: PNG, map: { places } } });
      assert.deepEqual(good.body, { seq: good.body.seq, map_stored: true });
      const bad = await t.via('POST', TRIP_ID, 'images', { body: { request_id: 'gw-mapp-2', png_base64: PNG, map: { places: [{ n: 1, name: 'x', lat: 200, lng: 0 }] } } });
      assert.deepEqual(bad.body, { seq: bad.body.seq, map_stored: false });
      const seen = (await t.memberRead('eve')).messages;
      assert.deepEqual(seen.find((m) => m.seq === good.body.seq).map, { places });
      assert.ok(!('map' in seen.find((m) => m.seq === bad.body.seq)));
      assert.equal(seen.find((m) => m.seq === bad.body.seq).attachments.length, 1);
    });
  });

  test('a companion picture through the gateway: stored as one row with its PNG; an unknown field is refused at the gateway', async () => {
    await withGateway({ web_chat: true }, async (t) => {
      const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
      const posted = await t.via('POST', TRIP_ID, 'images', { body: { request_id: 'gw-map-1', png_base64: PNG } });
      assert.equal(posted.status, 201);
      assert.equal((await t.via('POST', TRIP_ID, 'images', { body: { request_id: 'gw-map-2', png_base64: PNG, mime: 'text/html' } })).status, 400);
      assert.equal((await t.via('POST', TRIP_ID, 'images', { body: { request_id: 'gw-map-3', png_base64: PNG }, headers: {} })).status, 401);
      const d = t.db();
      try {
        assert.equal(d.prepare('SELECT count(*) n FROM chat_attachments WHERE message_seq = ?').get(posted.body.seq).n, 1);
        assert.equal(d.prepare("SELECT count(*) n FROM chat_messages WHERE client_nonce LIKE 'gw-map-%'").get().n, 1);
      } finally { d.close(); }
    });
  });

  test('the boundary through the gateway: no key, a wrong key, the agent key, a member JWT, another trip id: refused with no body; switch off: 409', async () => {
    await withGateway({ web_chat: true }, async (t) => {
      const jwtHeader = { Authorization: `Bearer ${t.tokens.bob}` };
      const probes = [
        ['no key', TRIP_ID, {}], ['a wrong key', TRIP_ID, { 'x-api-key': 'nope' }], ['the agent key', TRIP_ID, { 'x-api-key': AGENT_KEY }],
        ['a member JWT as the key', TRIP_ID, { 'x-api-key': t.tokens.bob }], ['a member JWT as a bearer', TRIP_ID, jwtHeader],
        ['another trip id (a trip the registry knows, the site does not)', 'trip_anothertrip001', { 'x-api-key': EXCHANGE_KEY }],
        ['a trip id nobody knows', 'trip_nobodyknowsthis', { 'x-api-key': EXCHANGE_KEY }], ['a malformed trip id', 'nope', { 'x-api-key': EXCHANGE_KEY }],
      ];
      for (const [who, trip, headers] of probes) {
        for (const [method, path, body] of [['GET', 'pending?after=0&wait=0'], ['POST', 'ack', { seq: 1 }], ['POST', 'state', { seq: 1, relay_state: 'answered' }],
          ['POST', 'messages', { text: 'NEVER STORED', request_id: 'x' }], ['PATCH', 'messages/1', { text: 'NEVER STORED' }], ['POST', 'typing', { seconds: 4 }]]) {
          const res = await t.via(method, trip, path, { body, headers });
          assert.ok([401, 403, 404].includes(res.status), `${who}: ${method} ${path} -> ${res.status}`);
          assert.equal(res.text, '', `${who}: ${method} ${path} has no body`);
        }
      }
      const d = t.db();
      try {
        assert.equal(d.prepare("SELECT count(*) n FROM chat_messages WHERE text = 'NEVER STORED'").get().n, 0);
        assert.equal(d.prepare('SELECT typing_until FROM chat_room_state WHERE id = 1').get().typing_until, null);
      } finally { d.close(); }
    });
    await withGateway(undefined, async (t) => {
      for (const [method, path, body] of [['GET', 'pending?after=0&wait=0'], ['POST', 'ack', { seq: 1 }], ['POST', 'messages', { text: 'x', request_id: 'x' }]]) {
        const res = await t.via(method, TRIP_ID, path, { body });
        assert.equal(res.status, 409, `${method} ${path}`); assert.deepEqual(res.body, { error: 'feature_off' });
      }
    });
  });
});
