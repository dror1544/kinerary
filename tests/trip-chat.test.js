/**
 * trip-chat.test.js — the trip site's live group chat, server half (docs/specs/sprint-9/x-web-group-chat.md, slice S3).
 *
 * Criteria pinned here: AC-6 (switch off -> 409), AC-7 (author from the session, agent refused), AC-8 (a POST reaches the
 * live event stream), AC-9 (one message per author and nonce), AC-10 (tables and triggers exist at boot), AC-11 (history
 * pages of 50, per-member unread), and from "Security and boundary notes": a row whose audience is not `all` never reaches
 * a member, and an unknown audience reads as organizers-only.
 *
 * The switch. `web_chat` is registered in shared/feature-switches.js by slice S1; until that is on the base, a name the
 * registry does not hold reads OFF whatever the trip file says. So the "on" boot below starts the real server with a
 * `--require` preload that makes the registry answer for `web_chat`, and writes the real `features` block into the trip file.
 * The preload does nothing once S1 has registered the name, and can be deleted then.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startTestServer, stopTestServer, api, testDataDir } from './helpers/server.js';
import { freePort } from './helpers/port-guard.js';

const require = createRequire(import.meta.url);
const Database = require('../server/node_modules/better-sqlite3');
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..');
const AGENT_KEY = 'test-hermes-key';

const preloadDir = mkdtempSync(join(tmpdir(), 'chat-switch-'));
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

async function login(username) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const res = await api('/api/auth/login', { method: 'POST', body: { username, password: '1234' } });
    if (res.ok) return (await res.json()).token;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`login as ${username} never succeeded`);
}
let port;
const bootOn = async () => {
  port = await freePort();
  return startTestServer({ PORT: port, HERMES_API_KEY: AGENT_KEY, NODE_OPTIONS: `--require ${preload}` }, { features: { web_chat: true } });
};
const sqlite = () => { const db = new Database(join(testDataDir(), 'trip.db')); db.pragma('busy_timeout = 3000'); return db; };
const post = (token, body, extra = {}) => api('/api/chat/messages', { method: 'POST', token, body, ...extra });
const get = async (token, path) => { const res = await api(path, { token }); return { status: res.status, body: await res.json().catch(() => null) }; };

describe('web_chat OFF (AC-6, AC-10)', () => {
  let alice, bob;
  before(async () => {
    await startTestServer({ PORT: await freePort(), HERMES_API_KEY: AGENT_KEY, NODE_OPTIONS: `--require ${preload}` });
    alice = await login('alice'); bob = await login('bob');
  });
  after(() => stopTestServer());

  test('AC-6: every /api/chat route answers 409 for a signed-in caller, member, organizer or agent; 401 without a session', async () => {
    const calls = [
      ['GET', '/api/chat/changes?after=0'], ['GET', '/api/chat/messages'],
      ['POST', '/api/chat/messages', { text: 'hi' }], ['POST', '/api/chat/read', { seq: 1 }],
      ['GET', '/api/chat/anything-else'],
    ];
    for (const [method, path, body] of calls) {
      for (const token of [bob, alice]) {
        const res = await api(path, { method, body, token });
        assert.equal(res.status, 409, `${method} ${path}`);
        assert.deepEqual(await res.json(), { error: 'feature_off' });
      }
      assert.equal((await api(path, { method, body, apiKey: AGENT_KEY })).status, 409, `agent ${method} ${path}`);
      assert.equal((await api(path, { method, body })).status, 401, `anonymous ${method} ${path}`);
    }
  });

  test('AC-10: the site booted, and the tables and the live-update triggers exist with the switch off', () => {
    const db = sqlite();
    try {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
      for (const t of ['chat_messages', 'chat_attachments', 'chat_read_state', 'chat_room_state']) assert.ok(tables.includes(t), t);
      const triggers = db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all().map((r) => r.name);
      for (const t of ['chat_messages', 'chat_room_state']) {
        for (const op of ['INSERT', 'UPDATE', 'DELETE']) assert.ok(triggers.includes(`trip_change_${t}_${op}`), `${t} ${op}`);
      }
      assert.deepEqual(triggers.filter((n) => n.startsWith('trip_change_chat_read_state')), [], 'reading must not wake every browser');
      const resources = db.prepare('SELECT resource FROM trip_resource_revisions').all().map((r) => r.resource);
      assert.ok(resources.includes('chat'));
    } finally { db.close(); }
  });

  // Regression plan finding: IF NOT EXISTS freezes a schema at first boot, so later changes go through CHAT_MIGRATIONS.
  test('the chat schema is versioned: boot records version 1; a later migration runs once, in order, and is recorded', () => {
    const { createSchema } = require('../server/trip-chat.js');
    const db = new Database(':memory:');
    try {
      createSchema(db, { migrations: [] });
      createSchema(db, { migrations: [] });
      assert.deepEqual(db.prepare('SELECT version FROM chat_schema_version').all(), [{ version: 1 }]);
      let runs = 0;
      const migrations = [
        { version: 4, up: (d) => { runs++; d.exec("CREATE TABLE chat_m3 (x)"); } },
        { version: 3, up: (d) => { runs++; d.exec("CREATE TABLE chat_m2 (x)"); } },
      ];
      createSchema(db, { migrations });
      createSchema(db, { migrations });
      assert.equal(runs, 2, 'each migration runs once');
      assert.deepEqual(db.prepare('SELECT version FROM chat_schema_version').all(), [{ version: 4 }]);
      assert.throws(() => createSchema(db, { migrations: [{ version: 1, up() {} }] }), /bad migration version/);
      const failing = [{ version: 5, up: (d) => { d.exec('CREATE TABLE chat_m4 (x)'); throw new Error('boom'); } }];
      assert.throws(() => createSchema(db, { migrations: failing }), /boom/);
      assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name = 'chat_m4'").get().n, 0, 'a failed step is rolled back');
      assert.deepEqual(db.prepare('SELECT version FROM chat_schema_version').all(), [{ version: 4 }]);
    } finally { db.close(); }
  });

  test('the shipped migrations: a database created at version 1 gains the companion request index as version 2 (the attachment and location tables as version 3, the status line of the room as version 4, the room\'s Bot behavior as version 5, the places behind a companion map picture as version 6, the message a reply answers as version 7, the private conversations as version 8)', () => {
    const { createSchema } = require('../server/trip-chat.js');
    const db = new Database(':memory:');
    try {
      createSchema(db, { migrations: [] }); // what #730 created on a trip
      assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name = 'chat_messages_companion_request'").get().n, 0);
      createSchema(db); // this release
      assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name = 'chat_messages_companion_request'").get().n, 1);
      assert.deepEqual(db.prepare('SELECT version FROM chat_schema_version').all(), [{ version: 8 }]);
      assert.deepEqual(db.prepare('PRAGMA table_info(chat_room_state)').all().map((c) => c.name).filter((n) => n.startsWith('status')), ['status', 'status_until']);
      // v5: one nullable column, no default: a room nobody has set reads NULL, which is `default` (existing trips are unchanged)
      const behavior = db.prepare('PRAGMA table_info(chat_room_state)').all().find((c) => c.name === 'bot_behavior');
      assert.ok(behavior, 'bot_behavior exists');
      assert.equal(behavior.notnull, 0); assert.equal(behavior.dflt_value, null);
      assert.equal(db.prepare('SELECT bot_behavior FROM chat_room_state WHERE id = 1').get().bot_behavior, null);
      // v6 (#879): the places behind a companion map picture, one nullable column with no default and no CHECK; every row from before reads NULL
      const map = db.prepare('PRAGMA table_info(chat_messages)').all().find((c) => c.name === 'map');
      assert.ok(map, 'chat_messages.map exists');
      assert.equal(map.notnull, 0); assert.equal(map.dflt_value, null);
      // v7 (D-7, reply to a message): the seq of the message a member's message answers; nullable, no default, no CHECK, no foreign key
      const replyTo = db.prepare('PRAGMA table_info(chat_messages)').all().find((c) => c.name === 'reply_to_seq');
      assert.ok(replyTo, 'chat_messages.reply_to_seq exists');
      assert.equal(replyTo.notnull, 0); assert.equal(replyTo.dflt_value, null);
      assert.equal(db.prepare('PRAGMA foreign_key_list(chat_messages)').all().length, 0, 'reply_to_seq has no foreign key');
      // v8 (private conversations, S1): the conversation a row belongs to, nullable (NULL is the room), no default, no CHECK, no foreign key
      const conversation = db.prepare('PRAGMA table_info(chat_messages)').all().find((c) => c.name === 'conversation_id');
      assert.ok(conversation, 'chat_messages.conversation_id exists');
      assert.equal(conversation.notnull, 0); assert.equal(conversation.dflt_value, null);
    } finally { db.close(); }
  });

  test('the tables already carry every column the later slices need (no ALTER later)', () => {
    const db = sqlite();
    try {
      const cols = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
      for (const c of ['seq', 'author_kind', 'author', 'text', 'blocks', 'addressed', 'audience', 'client_nonce', 'relay_state', 'change_seq', 'created_at']) {
        assert.ok(cols('chat_messages').includes(c), `chat_messages.${c}`);
      }
      for (const c of ['id', 'message_seq', 'filename', 'mime', 'size', 'read_at']) assert.ok(cols('chat_attachments').includes(c), `chat_attachments.${c}`);
      for (const c of ['username', 'last_seq']) assert.ok(cols('chat_read_state').includes(c), `chat_read_state.${c}`);
      assert.ok(cols('chat_room_state').includes('typing_until'));
      const audience = db.prepare('PRAGMA table_info(chat_messages)').all().find((c) => c.name === 'audience');
      assert.equal(audience.dflt_value, "'organizers'"); // fail safe: no audience named means organizers only
    } finally { db.close(); }
  });

  test('the stream route is unbuffered in the trip site nginx config', () => {
    const conf = readFileSync(join(REPO, 'provisioning', 'trip-site-nginx.conf'), 'utf8');
    const block = conf.match(/location = \/api\/events \{[^}]*\}/);
    assert.ok(block, 'an exact-match /api/events location (a ^~ /api/ prefix would shadow a regex one)');
    assert.match(block[0], /proxy_buffering off;/);
    assert.match(block[0], /proxy_read_timeout/);
  });
});

describe('web_chat ON', () => {
  let alice, bob, eve;
  before(async () => { await bootOn(); alice = await login('alice'); bob = await login('bob'); eve = await login('eve'); });
  after(() => stopTestServer());

  test('AC-7: the author comes from the session; nothing else the body names is trusted', async () => {
    const res = await post(bob, {
      text: '  hello room  ', author: 'alice', author_kind: 'companion', audience: 'organizers', relay_state: 'answered',
      blocks: [{ type: 'day', id: '2026-01-01' }], seq: 999, change_seq: 5, created_at: '1999-01-01T00:00:00Z',
    });
    assert.equal(res.status, 201);
    const row = await res.json();
    assert.equal(row.author, 'bob');
    assert.equal(row.author_kind, 'member');
    assert.equal(row.text, 'hello room');
    assert.equal(row.relay_state, 'pending');
    assert.equal(row.addressed, 1);
    assert.notEqual(row.seq, 999);
    assert.equal(row.blocks ?? null, null);
    assert.ok(row.created_at > '2000');
    assert.ok(row.change_seq > 5 || row.change_seq >= 1);
    const db = sqlite();
    try {
      const stored = db.prepare('SELECT * FROM chat_messages WHERE seq = ?').get(row.seq);
      assert.equal(stored.author, 'bob'); assert.equal(stored.author_kind, 'member'); assert.equal(stored.audience, 'all');
      assert.equal(stored.relay_state, 'pending'); assert.equal(stored.blocks, null);
    } finally { db.close(); }
    // The row is public to a member, so it is served without the organizer-only columns.
    const seen = (await get(eve, '/api/chat/messages')).body.messages.find((m) => m.seq === row.seq);
    assert.equal(seen.author, 'bob');
    assert.ok(!('audience' in seen) && !('client_nonce' in seen));
  });

  test('AC-7: the agent key is refused on every member route, with the body it would need', async () => {
    const calls = [
      ['GET', '/api/chat/changes?after=0'], ['GET', '/api/chat/messages'],
      ['POST', '/api/chat/messages', { text: 'I am the agent', author: 'bob' }], ['POST', '/api/chat/read', { seq: 1 }],
    ];
    for (const [method, path, body] of calls) {
      const res = await api(path, { method, body, apiKey: AGENT_KEY });
      assert.equal(res.status, 403, `${method} ${path}`);
      assert.deepEqual(await res.json(), { error: 'agent_not_allowed' });
    }
    const db = sqlite();
    try { assert.equal(db.prepare("SELECT count(*) n FROM chat_messages WHERE text = 'I am the agent'").get().n, 0); } finally { db.close(); }
  });

  test('text is stored and served as plain text, never interpreted', async () => {
    const text = '<img src=x onerror=alert(1)> [[day:2026-01-01]] <script>1</script>';
    const res = await post(bob, { text });
    assert.equal(res.status, 201);
    assert.match(res.headers.get('content-type'), /application\/json/);
    assert.equal((await res.json()).text, text);
  });

  test('input validation: every bad field is a 400 and stores nothing', async () => {
    const db = sqlite(); const before = () => db.prepare('SELECT count(*) n FROM chat_messages').get().n;
    const start = before();
    const bad = [
      {}, { text: '' }, { text: '   \n ' }, { text: 5 }, { text: ['a'] }, { text: { a: 1 } }, { text: 'a'.repeat(4001) }, { text: 'a\u0000b' },
      { text: 'ok', addressed: 'yes' }, { text: 'ok', addressed: 1 }, { text: 'ok', addressed: null },
      { text: 'ok', client_nonce: 'n'.repeat(65) }, { text: 'ok', client_nonce: 5 }, { text: 'ok', client_nonce: '' }, { text: 'ok', client_nonce: 'a b<>' },
    ];
    try {
      for (const body of bad) assert.equal((await post(bob, body)).status, 400, JSON.stringify(body).slice(0, 80));
      for (const raw of ['[1,2]', '"text"', 'null', '5']) {
        const res = await fetch(`http://localhost:${port}/api/chat/messages`, { method: 'POST', body: raw, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bob}` } });
        assert.equal(res.status, 400, `body ${raw}`);
      }
      assert.equal(before(), start);
      assert.equal((await post(bob, { text: 'a'.repeat(4000) })).status, 201, '4000 characters is allowed');
      assert.equal((await post(bob, { text: 'ok', client_nonce: 'n'.repeat(64) })).status, 201, 'a 64-character nonce is allowed');
    } finally { db.close(); }
  });

  test('"Ask companion" off: addressed false is stored as local; the default is addressed and pending', async () => {
    const off = await (await post(bob, { text: 'family only', addressed: false })).json();
    assert.equal(off.addressed, 0); assert.equal(off.relay_state, 'local');
    const on = await (await post(bob, { text: 'for the companion', addressed: true })).json();
    assert.equal(on.addressed, 1); assert.equal(on.relay_state, 'pending');
  });

  test('AC-9: the same nonce from the same author stores one message; another author may reuse it', async () => {
    const nonce = 'n-0001';
    const first = await post(bob, { text: 'once', client_nonce: nonce });
    assert.equal(first.status, 201);
    const again = await post(bob, { text: 'once (retry, even edited)', client_nonce: nonce });
    assert.equal(again.status, 200);
    const a = await first.json(); const b = await again.json();
    assert.equal(b.seq, a.seq); assert.equal(b.text, 'once');
    const other = await post(eve, { text: 'mine', client_nonce: nonce });
    assert.equal(other.status, 201);
    assert.notEqual((await other.json()).seq, a.seq);
    const db = sqlite();
    try { assert.equal(db.prepare("SELECT count(*) n FROM chat_messages WHERE client_nonce = ?").get(nonce).n, 2); } finally { db.close(); }
  });

  // Boundary review F1: the schema default is the restrictive option, so a later writer that forgets the audience hides the row.
  test('a row written without an audience is organizers-only: a member never gets it, an organizer does', async () => {
    const db = sqlite();
    try {
      db.prepare("INSERT INTO chat_messages (author_kind, author, text, created_at) VALUES ('system', NULL, 'NO-AUDIENCE-NAMED', ?)")
        .run(new Date().toISOString());
    } finally { db.close(); }
    const member = JSON.stringify((await get(bob, '/api/chat/changes?after=0')).body);
    assert.ok(!member.includes('NO-AUDIENCE-NAMED'), 'a member must not receive a row with no audience named');
    const organizer = JSON.stringify((await get(alice, '/api/chat/changes?after=0')).body);
    assert.ok(organizer.includes('NO-AUDIENCE-NAMED'));
    const clean = sqlite(); // leave the room as the later counting tests expect it
    try { clean.prepare("DELETE FROM chat_messages WHERE text = 'NO-AUDIENCE-NAMED'").run(); } finally { clean.close(); }
  });

  // Boundary review F3: the nonce replay never returns a row the caller may not see, and a non-member row never blocks it.
  test('a nonce taken by a hidden row answers 409 without its text; a companion row with the same nonce blocks nothing', async () => {
    const db = sqlite();
    const now = new Date().toISOString();
    try {
      db.prepare("INSERT INTO chat_messages (author_kind, author, text, audience, client_nonce, created_at) VALUES ('member', 'bob', 'HIDDEN-MEMBER-ROW', 'organizers', 'n-hidden', ?)").run(now);
      db.prepare("INSERT INTO chat_messages (author_kind, author, text, audience, client_nonce, created_at) VALUES ('companion', 'bob', 'COMPANION-ROW', 'all', 'n-comp', ?)").run(now);
    } finally { db.close(); }
    const hidden = await post(bob, { text: 'try', client_nonce: 'n-hidden' });
    assert.equal(hidden.status, 409);
    assert.ok(!(await hidden.text()).includes('HIDDEN-MEMBER-ROW'));
    const comp = await post(bob, { text: 'mine', client_nonce: 'n-comp' });
    assert.equal(comp.status, 201);
    const body = await comp.json();
    assert.equal(body.text, 'mine'); assert.equal(body.author_kind, 'member');
    const clean = sqlite(); // leave the room as the later counting tests expect it
    try { clean.prepare("DELETE FROM chat_messages WHERE client_nonce IN ('n-hidden', 'n-comp')").run(); } finally { clean.close(); }
  });

  test('AC-11: history pages backwards 50 at a time and the unread count is per member and clears on read', async () => {
    const db = sqlite();
    try {
      const ins = db.prepare("INSERT INTO chat_messages (author_kind, author, text, audience, created_at) VALUES ('member', ?, ?, 'all', ?)");
      db.transaction(() => { for (let i = 0; i < 250; i++) ins.run(i % 2 ? 'alice' : 'eve', `bulk ${i}`, new Date(Date.now() + i).toISOString()); })();
    } finally { db.close(); }
    const total = (await get(bob, '/api/chat/messages?limit=50')).body;
    assert.equal(total.messages.length, 50);
    assert.equal(total.has_more, true);
    const seqs = total.messages.map((m) => m.seq);
    assert.deepEqual(seqs, [...seqs].sort((x, y) => x - y), 'a page is oldest first');
    const newest = seqs.at(-1);
    let page = total; let seen = [...seqs]; let pages = 1;
    while (page.has_more) {
      page = (await get(bob, `/api/chat/messages?before=${page.messages[0].seq}`)).body;
      assert.ok(page.messages.length <= 50);
      assert.ok(page.messages.every((m) => m.seq < seen[0]), 'strictly older than the previous page');
      seen = [...page.messages.map((m) => m.seq), ...seen]; pages++;
    }
    assert.ok(pages >= 3, 'more than 100 rows take at least three pages');
    assert.equal(new Set(seen).size, seen.length);
    const dbc = sqlite();
    try { assert.equal(seen.length, dbc.prepare("SELECT count(*) n FROM chat_messages WHERE audience='all'").get().n); } finally { dbc.close(); }
    assert.equal((await get(bob, '/api/chat/messages?limit=500')).body.messages.length, 50, 'the page size is capped at 50');
    assert.equal((await get(bob, '/api/chat/messages?limit=3')).body.messages.length, 3);
    for (const q of ['limit=0', 'limit=abc', 'limit=1.5', 'before=-1', 'before=x', 'limit=1&limit=2', 'before[]=1']) {
      assert.equal((await get(bob, `/api/chat/messages?${q}`)).status, 400, q);
    }

    // Unread: per member, counts other people's messages, never one's own.
    const unreadOf = async (token) => (await get(token, '/api/chat/changes?after=0')).body.unread;
    const ownRows = (name) => { const d = sqlite(); try { return d.prepare("SELECT count(*) n FROM chat_messages WHERE author = ? AND author_kind='member'").get(name).n; } finally { d.close(); } };
    const all = (await get(bob, '/api/chat/messages?limit=50')).body;
    const rowsTotal = seen.length;
    assert.equal(await unreadOf(bob), rowsTotal - ownRows('bob'));
    assert.equal(await unreadOf(alice), rowsTotal - ownRows('alice'));
    assert.equal(all.unread, await unreadOf(bob), 'history and changes agree');
    // Read up to the middle.
    const middle = seen[Math.floor(seen.length / 2)];
    const read = await api('/api/chat/read', { method: 'POST', token: bob, body: { seq: middle } });
    assert.equal(read.status, 200);
    const afterRead = await unreadOf(bob);
    const dbm = sqlite();
    try { assert.equal(afterRead, dbm.prepare("SELECT count(*) n FROM chat_messages WHERE seq > ? AND NOT (author_kind='member' AND author='bob')").get(middle).n); } finally { dbm.close(); }
    assert.equal(await unreadOf(alice), rowsTotal - ownRows('alice'), "bob's reading does not clear alice's");
    // Never backwards.
    await api('/api/chat/read', { method: 'POST', token: bob, body: { seq: 1 } });
    assert.equal(await unreadOf(bob), afterRead);
    // Clears at the newest; a seq beyond the end is clamped, so a later message still counts.
    await api('/api/chat/read', { method: 'POST', token: bob, body: { seq: 10_000_000 } });
    assert.equal(await unreadOf(bob), 0);
    await post(eve, { text: 'after the clamp' });
    assert.equal(await unreadOf(bob), 1);
    await api('/api/chat/read', { method: 'POST', token: bob, body: { seq: newest + 100_000 } });
    // Bad seq values.
    for (const body of [{}, { seq: 'a' }, { seq: -1 }, { seq: 1.5 }, { seq: null }, { seq: [1] }]) {
      assert.equal((await api('/api/chat/read', { method: 'POST', token: bob, body })).status, 400, JSON.stringify(body));
    }
  });

  test('changes: a cursor, at most 200 rows, edits are fetched by their new change_seq', async () => {
    const first = (await get(bob, '/api/chat/changes?after=0')).body;
    assert.equal(first.changes.length, 200);
    assert.equal(first.has_more, true);
    assert.equal(first.cursor, first.changes.at(-1).change_seq);
    const strictly = first.changes.map((m) => m.change_seq);
    assert.deepEqual(strictly, [...strictly].sort((x, y) => x - y));
    let cursor = first.cursor; let pages = 1; let last;
    for (;;) {
      last = (await get(bob, `/api/chat/changes?after=${cursor}`)).body;
      if (!last.changes.length) break;
      assert.ok(last.changes.every((m) => m.change_seq > cursor));
      cursor = last.cursor; pages++;
    }
    assert.ok(pages >= 1);
    assert.equal(last.cursor, cursor, 'an empty page keeps the cursor');
    assert.equal(last.has_more, false);
    // An edit moves the row to the front of the changes after the old cursor.
    const db = sqlite();
    let target;
    try {
      target = db.prepare("SELECT seq, change_seq FROM chat_messages WHERE text = 'bulk 3'").get();
      db.prepare("UPDATE chat_messages SET relay_state = 'answered' WHERE seq = ?").run(target.seq);
      const moved = db.prepare('SELECT change_seq FROM chat_messages WHERE seq = ?').get(target.seq).change_seq;
      assert.ok(moved > target.change_seq && moved > cursor, 'an update stamps a new, larger change_seq');
    } finally { db.close(); }
    const edited = (await get(bob, `/api/chat/changes?after=${cursor}`)).body;
    assert.equal(edited.changes.length, 1);
    assert.equal(edited.changes[0].seq, target.seq);
    assert.equal(edited.changes[0].relay_state, 'answered');
    assert.ok(edited.cursor > cursor);
    for (const q of ['after=-1', 'after=x', 'after=1.5', 'after=1&after=2', '']) {
      assert.equal((await get(bob, `/api/chat/changes${q ? `?${q}` : ''}`)).status, q === '' ? 200 : 400, q);
    }
  });

  test('audience: a member never receives a row whose audience is not all; an unknown value is organizers-only', async () => {
    const db = sqlite();
    const ins = db.prepare("INSERT INTO chat_messages (author_kind, author, text, audience, created_at) VALUES ('system', NULL, ?, ?, ?)");
    const now = new Date().toISOString();
    try {
      ins.run('SECRET-ORG-ONLY', 'organizers', now);
      ins.run('SECRET-TYPO', 'organisers', now);
      ins.run('SECRET-UPPER', 'ALL', now);
      ins.run('SECRET-EMPTY', '', now);
      ins.run('PUBLIC-ROW', 'all', now);
    } finally { db.close(); }
    const mine = [
      await get(bob, '/api/chat/changes?after=0'), await get(bob, '/api/chat/messages?limit=50'),
      await get(eve, '/api/chat/changes?after=300'), await get(bob, '/api/chat/messages?before=100000&limit=50'),
    ];
    for (const r of mine) { assert.equal(r.status, 200); assert.ok(!JSON.stringify(r.body).includes('SECRET'), 'no hidden row text'); }
    const memberTail = (await get(bob, '/api/chat/messages?limit=50')).body.messages.map((m) => m.text);
    assert.ok(memberTail.includes('PUBLIC-ROW'));
    // Unread does not count what the member cannot see.
    const unreadBefore = (await get(eve, '/api/chat/changes?after=0')).body.unread;
    const dbc = sqlite();
    try {
      const visible = dbc.prepare("SELECT count(*) n FROM chat_messages WHERE audience = 'all' AND NOT (author_kind='member' AND author='eve') AND seq > COALESCE((SELECT last_seq FROM chat_read_state WHERE username='eve'),0)").get().n;
      assert.equal(unreadBefore, visible);
    } finally { dbc.close(); }
    // An organizer (alice, the configured one) sees all of them, with the audience named.
    const orgView = (await get(alice, '/api/chat/messages?limit=50')).body.messages;
    for (const text of ['SECRET-ORG-ONLY', 'SECRET-TYPO', 'SECRET-UPPER', 'SECRET-EMPTY', 'PUBLIC-ROW']) assert.ok(orgView.some((m) => m.text === text), text);
    assert.equal(orgView.find((m) => m.text === 'SECRET-TYPO').audience, 'organisers');
    const orgChanges = (await get(alice, '/api/chat/changes?after=0')).body.changes;
    assert.equal(orgChanges.length, 200);
    // A member reading "up to" a hidden row's seq is clamped to what they can see.
    const hiddenSeq = orgView.find((m) => m.text === 'SECRET-EMPTY').seq;
    await post(eve, { text: 'visible after hidden' });
    await api('/api/chat/read', { method: 'POST', token: bob, body: { seq: hiddenSeq } });
    assert.ok((await get(bob, '/api/chat/changes?after=0')).body.unread >= 1, 'only the visible rows up to the clamp are read');
  });

  test('AC-8: a POST wakes the live stream within two seconds with a revision only; reading does not', async () => {
    const controller = new AbortController();
    const response = await fetch(`http://localhost:${port}/api/events`, { headers: { Authorization: `Bearer ${alice}` }, signal: controller.signal });
    assert.equal(response.status, 200);
    const reader = response.body.getReader(); let buffer = '';
    let pending = null; // one outstanding read at a time, so a timed-out wait never swallows the next chunk
    const frame = async (ms) => {
      const deadline = Date.now() + ms;
      while (!buffer.includes('\n\n')) {
        const left = deadline - Date.now(); if (left <= 0) return null;
        pending ||= reader.read();
        const got = await Promise.race([pending, new Promise((r) => setTimeout(() => r(null), left))]);
        if (!got) return null;
        pending = null;
        buffer += new TextDecoder().decode(got.value);
      }
      const end = buffer.indexOf('\n\n'); const f = buffer.slice(0, end); buffer = buffer.slice(end + 2); return f;
    };
    try {
      assert.match(await frame(2000), /event: ready/);
      await new Promise((r) => setTimeout(r, 600));
      while (await frame(100)) { /* drain changes caused by earlier tests */ }
      const startedAt = Date.now();
      assert.equal((await post(bob, { text: 'LIVE-SECRET-TEXT' })).status, 201);
      const got = await frame(2000);
      assert.ok(got, 'a change frame within 2 seconds');
      assert.ok(Date.now() - startedAt < 2000);
      assert.match(got, /event: change/); assert.match(got, /"chat":\d+/);
      assert.doesNotMatch(got, /LIVE-SECRET|bob|text|author/);
      while (await frame(400)) { /* settle */ }
      assert.equal((await api('/api/chat/read', { method: 'POST', token: alice, body: { seq: 1 } })).status, 200);
      const quiet = await frame(900);
      assert.ok(!quiet || !/"chat"/.test(quiet), 'reading moves no chat revision');
    } finally { controller.abort(); }
  });

  test('a member route sits behind the gate in order: session, then switch, then agent refusal', async () => {
    assert.equal((await api('/api/chat/messages')).status, 401);
    assert.equal((await api('/api/chat/messages', { apiKey: AGENT_KEY })).status, 403);
    assert.equal((await api('/api/chat/nothing-here', { token: bob })).status, 404);
  });

  test('a flood from one member is answered 429 with Retry-After; a nonce retry does not count', async () => {
    let limited;
    const retried = [];
    for (let i = 0; i < 45 && !limited; i++) {
      const res = await post(eve, { text: `flood ${i}`, client_nonce: `f-${i}` });
      if (res.status === 429) limited = res; else assert.equal(res.status, 201);
      if (i === 3) retried.push(await post(eve, { text: 'flood 3 again', client_nonce: 'f-3' }));
    }
    assert.ok(limited, 'the limiter answers within 45 messages in a minute');
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
    assert.deepEqual(await limited.json(), { error: 'rate_limited' });
    assert.equal(retried[0].status, 200, 'a duplicate is answered before the limiter');
    assert.equal((await post(bob, { text: 'bob is not limited by eve' })).status, 201);
  });
});
