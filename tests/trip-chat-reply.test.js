/**
 * trip-chat-reply.test.js — reply to a message, the site's half (docs/specs/sprint-10/x-web-chat-private-conversations.md,
 * slice S0, decision D-7; AC-20 and AC-21 in the room as it is today).
 *
 *   POST /api/chat/messages {text, reply_to_seq}   a member's reply: stored as chat_messages.reply_to_seq, nothing copied
 *   GET  /api/chat/messages | /changes             a reply row carries `reply_to`, built at READ time from the original, FOR THE VIEWER
 *
 * What is pinned, in the order the spec's security note asks for it:
 *   - the switch `web_chat_reply`: off, a POST naming a message is refused (not `feature_off`: the browser reads that as the whole chat
 *     being off) and no row is served with a quote;
 *   - the audience rule: a reply to a row the caller may not read is refused with the SAME answer as a reply to a row that does not exist;
 *     an organizer who CAN read an organizers-only row is told the reply would be wider than it (`reply_audience_wider`), never quoted into
 *     the room; a quote of a row a viewer may not read is never served (no quote at all, not even a placeholder; only a row that is GONE reads as
 *     `unavailable`, with no seq and no text);
 *   - the quote is the original's first line, cut, built from the original as it is now (an edit shows, nothing stale is stored);
 *   - the relay's /pending page carries the quote for the COMPANION's view (follow-up to S0): an original everyone may read, switch on only;
 *     never an organizers-only one, never the stored column.
 * The live request and response pairs of the audience cases are printed as diagnostics (the boundary review reads them).
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startTestServer, stopTestServer, api, testDataDir } from './helpers/server.js';
import { freePort } from './helpers/port-guard.js';

const require = createRequire(import.meta.url);
const Database = require('../server/node_modules/better-sqlite3');
const HERE = dirname(fileURLToPath(import.meta.url));
const EXCHANGE_KEY = 'test-reply-exchange-key';
const TRIP_ID = 'trip_chatreply0001';
const identityDir = mkdtempSync(join(tmpdir(), 'chat-reply-id-'));
const manifest = join(identityDir, 'identity.json');
writeFileSync(manifest, JSON.stringify({ version: 1, tripId: TRIP_ID, owner: { userId: 'user_chatreply0001', username: 'alice' } }));
after(() => rmSync(identityDir, { recursive: true, force: true }));

async function login(username) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const res = await api('/api/auth/login', { method: 'POST', body: { username, password: '1234' } });
    if (res.ok) return (await res.json()).token;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`login as ${username} never succeeded`);
}
const sqlite = () => { const db = new Database(join(testDataDir(), 'trip.db')); db.pragma('busy_timeout = 3000'); return db; };
async function boot(features) {
  const port = await freePort();
  await startTestServer({ PORT: port, CONTROL_PLANE_EXCHANGE_KEY: EXCHANGE_KEY, CONTROL_PLANE_IDENTITY_FILE: manifest }, { features });
}
const post = async (token, body) => { const res = await api('/api/chat/messages', { method: 'POST', token, body }); return { status: res.status, body: await res.json().catch(() => null) }; };
const get = async (token, path) => { const res = await api(path, { token }); return { status: res.status, body: await res.json().catch(() => null) }; };
const insert = (db, { kind = 'member', author = 'eve', text = 'x', audience = 'all', replyTo = null } = {}) => Number(db.prepare(
  'INSERT INTO chat_messages (author_kind, author, text, addressed, audience, relay_state, created_at, reply_to_seq) VALUES (?, ?, ?, 0, ?, ?, ?, ?)')
  .run(kind, author, text, audience, 'local', new Date().toISOString(), replyTo).lastInsertRowid);
const rowOf = (page, seq) => page.body.messages.find((m) => m.seq === seq);
const show = (t, label, request, response) => t.diagnostic(`${label}  ||  request: ${request}  ||  response: ${JSON.stringify(response)}`);

describe('web_chat_reply OFF', () => {
  let bob;
  before(async () => { await boot({ web_chat: true }); bob = await login('bob'); });
  after(() => stopTestServer());

  test('a POST that names a message to reply to is refused with its own code (never feature_off), nothing is stored, and a plain message still works', async () => {
    const db = sqlite();
    let target;
    try { target = insert(db, { text: 'THE-ORIGINAL' }); } finally { db.close(); }
    const refused = await post(bob, { text: 'a reply', reply_to_seq: target });
    assert.equal(refused.status, 400);
    assert.deepEqual(refused.body, { error: 'reply_not_enabled' });
    assert.notEqual(refused.body.error, 'feature_off', 'the browser turns feature_off into "the chat is gone"');
    const check = sqlite();
    try { assert.equal(check.prepare("SELECT count(*) n FROM chat_messages WHERE text = 'a reply'").get().n, 0); } finally { check.close(); }
    assert.equal((await post(bob, { text: 'plain, no reply' })).status, 201);
  });

  test('a reply that is already stored is served WITHOUT a quote while the switch is off', async () => {
    const db = sqlite();
    let reply;
    try { const original = insert(db, { text: 'ORIGINAL-OFF' }); reply = insert(db, { author: 'bob', text: 'the reply', replyTo: original }); } finally { db.close(); }
    const page = await get(bob, '/api/chat/messages?limit=50');
    const served = rowOf(page, reply);
    assert.ok(served, 'the reply is served');
    assert.ok(!('reply_to' in served), 'no quote with the switch off');
    assert.ok(!JSON.stringify(page.body).includes('reply_to_seq'), 'the stored column is never served');
  });
});

describe('web_chat_reply ON', () => {
  let alice, bob, eve;
  before(async () => { await boot({ web_chat: true, web_chat_reply: true }); alice = await login('alice'); bob = await login('bob'); eve = await login('eve'); });
  after(() => stopTestServer());

  test('a reply to a member row is stored as a seq only, and served with a quote built from the original', async () => {
    const db = sqlite();
    let target;
    try { target = insert(db, { author: 'eve', text: 'Dinner at 8 near the harbour\nsecond line is not quoted' }); } finally { db.close(); }
    const sent = await post(bob, { text: 'Count me in', reply_to_seq: target, client_nonce: 'reply-1' });
    assert.equal(sent.status, 201);
    assert.deepEqual(sent.body.reply_to, { seq: target, author_kind: 'member', author: 'eve', text: 'Dinner at 8 near the harbour' });
    assert.ok(!('reply_to_seq' in sent.body), 'the stored column is not part of the row');
    const check = sqlite();
    try {
      const stored = check.prepare('SELECT reply_to_seq, text FROM chat_messages WHERE seq = ?').get(sent.body.seq);
      assert.equal(stored.reply_to_seq, target);
      assert.equal(stored.text, 'Count me in', 'no text of the original is copied into the reply');
      // the quote follows the original as it is now: an edit shows in the quote (nothing stale is stored)
      check.prepare('UPDATE chat_messages SET text = ? WHERE seq = ?').run('Dinner moved to 9', target);
    } finally { check.close(); }
    for (const path of ['/api/chat/messages?limit=50', '/api/chat/changes?after=0']) {
      const page = await get(eve, path);
      const rows = page.body.messages ?? page.body.changes;
      assert.equal(rows.find((m) => m.seq === sent.body.seq).reply_to.text, 'Dinner moved to 9', path);
    }
    // a retry of the same message is the stored row, quote included
    const retry = await post(bob, { text: 'Count me in', reply_to_seq: target, client_nonce: 'reply-1' });
    assert.equal(retry.status, 200);
    assert.equal(retry.body.seq, sent.body.seq);
    assert.equal(retry.body.reply_to.seq, target);
  });

  test('a reply works on a companion row and a system row, and an attachment-only original says so; a long line is cut by code points', async () => {
    const db = sqlite();
    let companion, system, picture, long;
    try {
      companion = insert(db, { kind: 'companion', author: null, text: 'The museum opens at ten.' });
      system = insert(db, { kind: 'system', author: null, text: 'Trip dates changed' });
      picture = insert(db, { kind: 'member', author: 'eve', text: '' });
      db.prepare("INSERT INTO chat_attachments (id, message_seq, filename, mime, size, created_at, owner) VALUES ('a'||hex(randomblob(15))||'b', ?, 'p.png', 'image/png', 1, 'now', 'eve')").run(picture);
      long = insert(db, { kind: 'member', author: 'eve', text: `\n\n  ${'א'.repeat(300)}` });
    } finally { db.close(); }
    const c = await post(bob, { text: 'thanks', reply_to_seq: companion });
    assert.equal(c.status, 201);
    assert.deepEqual(c.body.reply_to, { seq: companion, author_kind: 'companion', author: null, text: 'The museum opens at ten.' });
    const s = await post(bob, { text: 'noted', reply_to_seq: system });
    assert.equal(s.status, 201);
    assert.deepEqual(s.body.reply_to, { seq: system, author_kind: 'system', author: null, text: 'Trip dates changed' });
    const p = await post(bob, { text: 'nice one', reply_to_seq: picture });
    assert.equal(p.status, 201);
    assert.equal(p.body.reply_to.text, ''); assert.equal(p.body.reply_to.attached, true);
    const l = await post(bob, { text: 'wow', reply_to_seq: long });
    assert.equal(l.status, 201);
    assert.equal([...l.body.reply_to.text].length, 141, '140 code points and an ellipsis');
    assert.ok(l.body.reply_to.text.endsWith('…') && l.body.reply_to.text.startsWith('א'));
  });

  test('a message that is not a reply carries no reply_to; null is the same as not saying', async () => {
    const plain = await post(bob, { text: 'no reply here' });
    assert.equal(plain.status, 201); assert.ok(!('reply_to' in plain.body));
    const nulled = await post(bob, { text: 'null reply', reply_to_seq: null });
    assert.equal(nulled.status, 201); assert.ok(!('reply_to' in nulled.body));
  });

  test('AC-21: a seq that is not a seq is refused with one code, whatever it is', async () => {
    for (const bad of [0, -1, 1.5, '3', [3], { seq: 3 }, true, 1e21, Number.MAX_SAFE_INTEGER + 2]) {
      const res = await post(bob, { text: `bad ${JSON.stringify(bad)}`, reply_to_seq: bad });
      assert.equal(res.status, 400, JSON.stringify(bad));
      assert.deepEqual(res.body, { error: 'invalid_reply_to' }, JSON.stringify(bad));
    }
  });

  test('AC-21: a member replying to an organizers-only row, and to a row that does not exist, get the SAME answer; nothing is stored', async (t) => {
    const db = sqlite();
    let hidden;
    try { hidden = insert(db, { kind: 'system', author: null, text: 'ORGANIZERS-ONLY-SECRET', audience: 'organizers' }); } finally { db.close(); }
    const missing = hidden + 5000;
    const toHidden = await post(bob, { text: 'reply to a row I cannot read', reply_to_seq: hidden });
    const toMissing = await post(bob, { text: 'reply to nothing', reply_to_seq: missing });
    show(t, 'member -> organizers-only row', `POST /api/chat/messages {"text":"reply to a row I cannot read","reply_to_seq":${hidden}}  (bob, a member)`, { status: toHidden.status, body: toHidden.body });
    show(t, 'member -> a seq that does not exist', `POST /api/chat/messages {"text":"reply to nothing","reply_to_seq":${missing}}  (bob, a member)`, { status: toMissing.status, body: toMissing.body });
    assert.deepEqual(toHidden, toMissing, 'the refusal confirms nothing about the row');
    assert.equal(toHidden.status, 400);
    assert.deepEqual(toHidden.body, { error: 'invalid_reply_to' });
    assert.ok(!JSON.stringify(toHidden).includes('SECRET'));
    const check = sqlite();
    try { assert.equal(check.prepare("SELECT count(*) n FROM chat_messages WHERE text IN ('reply to a row I cannot read', 'reply to nothing')").get().n, 0); } finally { check.close(); }
  });

  test('AC-21: an organizer who can read an organizers-only row may not reply to it (the reply would be wider); a reply to a room row is fine', async (t) => {
    const db = sqlite();
    let hidden, open;
    try { hidden = insert(db, { kind: 'system', author: null, text: 'FOR-ORGANIZERS', audience: 'organizers' }); open = insert(db, { text: 'for everyone' }); } finally { db.close(); }
    const refused = await post(alice, { text: 'organizer reply', reply_to_seq: hidden });
    show(t, 'organizer -> organizers-only row (refused: the reply would be for everyone)', `POST /api/chat/messages {"text":"organizer reply","reply_to_seq":${hidden}}  (alice, an organizer)`, { status: refused.status, body: refused.body });
    assert.equal(refused.status, 400);
    assert.deepEqual(refused.body, { error: 'reply_audience_wider' });
    const allowed = await post(alice, { text: 'organizer reply ok', reply_to_seq: open });
    assert.equal(allowed.status, 201);
    assert.equal(allowed.body.reply_to.text, 'for everyone');
  });

  test('AC-21 belt: a reply row that points at an organizers-only row is served to a member with NO quote at all (not even a placeholder), and to an organizer with the quote', async (t) => {
    // Not reachable through the API (the two tests above). Written straight into the database, as a bug or a later version could.
    const db = sqlite();
    let hidden, reply;
    try {
      hidden = insert(db, { kind: 'system', author: null, text: 'ORGANIZERS-EYES-ONLY', audience: 'organizers' });
      reply = insert(db, { author: 'eve', text: 'a reply that points at it', replyTo: hidden });
    } finally { db.close(); }
    for (const path of ['/api/chat/messages?limit=50', '/api/chat/changes?after=0']) {
      const member = await get(bob, path);
      const rows = member.body.messages ?? member.body.changes;
      const served = rows.find((m) => m.seq === reply);
      show(t, `member reads the reply (${path})`, `GET ${path}  (bob, a member)`, { status: member.status, row: served });
      assert.ok(served, 'the reply itself is theirs to read');
      assert.ok(!('reply_to' in served), 'no quote, no placeholder, no seq: nothing that says the original exists');
      assert.ok(!JSON.stringify(member.body).includes('ORGANIZERS-EYES-ONLY'));
      assert.ok(!rows.some((m) => m.seq === hidden), 'the original itself is not served either');
    }
    const organizer = await get(alice, '/api/chat/messages?limit=50');
    const orgRow = rowOf(organizer, reply);
    show(t, 'organizer reads the same reply', 'GET /api/chat/messages?limit=50  (alice, an organizer)', { status: organizer.status, row: orgRow });
    assert.equal(orgRow.reply_to.text, 'ORGANIZERS-EYES-ONLY');
    assert.equal(orgRow.reply_to.seq, hidden);
  });

  test('a deleted original is "unavailable", with no seq (unlike one that exists but is hidden: no quote at all); a stored value that is not a seq it could point at is no quote at all', async () => {
    const db = sqlite();
    let gone, reply, backwards, forwards, garbage;
    try {
      gone = insert(db, { text: 'about to go' });
      reply = insert(db, { author: 'bob', text: 'reply to the vanished', replyTo: gone });
      db.prepare('DELETE FROM chat_messages WHERE seq = ?').run(gone);
      forwards = insert(db, { author: 'bob', text: 'points forward' });
      db.prepare('UPDATE chat_messages SET reply_to_seq = ? WHERE seq = ?').run(forwards + 999, forwards);
      backwards = insert(db, { author: 'bob', text: 'points at itself' });
      db.prepare('UPDATE chat_messages SET reply_to_seq = ? WHERE seq = ?').run(backwards, backwards);
      garbage = insert(db, { author: 'bob', text: 'text in the column' });
      db.prepare("UPDATE chat_messages SET reply_to_seq = 'not a number' WHERE seq = ?").run(garbage);
    } finally { db.close(); }
    const page = await get(eve, '/api/chat/messages?limit=50');
    assert.deepEqual(rowOf(page, reply).reply_to, { unavailable: true });
    for (const seq of [forwards, backwards, garbage]) assert.ok(!('reply_to' in rowOf(page, seq)), `row ${seq}: unknown values fail safe, no quote`);
  });

  // The relay's pull (follow-up to S0): a swipe reply must reach the companion as context. The pending page carries the quote for the
  // COMPANION's view: an original everyone may read, and only while the switch is on. Never an organizers-only original.
  const pendingPage = async () => {
    const origin = new URL((await api('/')).url).origin; // the test server's own address, as api() resolved it
    const res = await fetch(`${origin}/api/internal/control-plane/chat/pending?after=0`, {
      headers: { 'x-api-key': EXCHANGE_KEY, 'x-control-plane-trip-id': TRIP_ID } });
    return { status: res.status, text: await res.text() };
  };
  const pendingRow = (page, seq) => JSON.parse(page.text).messages.find((m) => m.seq === seq);

  test('the relay\'s /pending page carries the quote of a member original (display name, first line) and never the stored column', async (t) => {
    const db = sqlite();
    let original;
    try { original = insert(db, { author: 'eve', text: 'RELAY-ORIGINAL line one\nline two stays out' }); } finally { db.close(); }
    const sent = await post(bob, { text: 'RELAY-REPLY', reply_to_seq: original, addressed: true });
    assert.equal(sent.status, 201);
    const page = await pendingPage();
    assert.equal(page.status, 200);
    const row = pendingRow(page, sent.body.seq);
    assert.ok(row, 'the reply is on the relay page as a message');
    const eveName = pendingRow(page, original).display_name;
    assert.deepEqual(row.reply_to, { seq: original, author_kind: 'member', author: eveName, text: 'RELAY-ORIGINAL line one' });
    assert.ok(!page.text.includes('reply_to_seq'), 'the stored column is never served');
    assert.ok(!pendingRow(page, original).reply_to, 'a message that replies to nothing carries no quote');
    show(t, 'pending, reply to a member', `GET /api/internal/control-plane/chat/pending?after=0 (reply seq ${sent.body.seq})`, row.reply_to);
  });

  test('a reply to the companion carries author_kind companion and no author name', async () => {
    const db = sqlite();
    let answer;
    try { answer = insert(db, { kind: 'companion', author: null, text: 'Try the harbour at eight.' }); } finally { db.close(); }
    const sent = await post(bob, { text: 'and the kids?', reply_to_seq: answer, addressed: true });
    assert.equal(sent.status, 201);
    const row = pendingRow(await pendingPage(), sent.body.seq);
    assert.deepEqual(row.reply_to, { seq: answer, author_kind: 'companion', author: null, text: 'Try the harbour at eight.' });
  });

  test('an original for organizers only is NEVER on the pending page, not even as a placeholder (fail safe)', async (t) => {
    const db = sqlite();
    let hidden, reply;
    try {
      hidden = insert(db, { kind: 'system', author: null, text: 'ORGANIZERS-ONLY-NEVER-TO-THE-BOT', audience: 'organizers' });
      // A row written some other way than the API (which refuses it): a pending, addressed reply that points at the hidden row.
      reply = Number(db.prepare(`INSERT INTO chat_messages (author_kind, author, text, addressed, audience, relay_state, created_at, reply_to_seq)
        VALUES ('member', 'bob', 'SNEAKY-REPLY', 1, 'all', 'pending', ?, ?)`).run(new Date().toISOString(), hidden).lastInsertRowid);
    } finally { db.close(); }
    const page = await pendingPage();
    assert.ok(pendingRow(page, reply), 'the reply itself is served');
    assert.ok(!('reply_to' in pendingRow(page, reply)), 'no quote key at all');
    assert.ok(!page.text.includes('ORGANIZERS-ONLY-NEVER-TO-THE-BOT'), 'the hidden text is nowhere on the page');
    assert.ok(!page.text.includes(`"seq":${hidden}`), 'nor does its seq appear');
    show(t, 'pending, reply to an organizers-only original', `GET /api/internal/control-plane/chat/pending?after=0 (reply seq ${reply} points at ${hidden})`, pendingRow(page, reply));
  });

  test('a reply whose original is gone carries no quote (the companion is told nothing about a vanished message)', async () => {
    const db = sqlite();
    let reply;
    try {
      const original = insert(db, { text: 'WILL-VANISH' });
      reply = Number(db.prepare(`INSERT INTO chat_messages (author_kind, author, text, addressed, audience, relay_state, created_at, reply_to_seq)
        VALUES ('member', 'bob', 'ORPHAN-REPLY', 1, 'all', 'pending', ?, ?)`).run(new Date().toISOString(), original).lastInsertRowid);
      db.prepare('DELETE FROM chat_messages WHERE seq = ?').run(original);
    } finally { db.close(); }
    const page = await pendingPage();
    assert.ok(!('reply_to' in pendingRow(page, reply)), 'neither a quote nor {unavailable}');
  });
});

describe('web_chat_reply OFF: the pending page', () => {
  let bob;
  before(async () => { await boot({ web_chat: true }); bob = await login('bob'); });
  after(() => stopTestServer());

  test('a stored reply is on the pending page WITHOUT a quote while the switch is off', async () => {
    const db = sqlite();
    let reply;
    try {
      const original = insert(db, { text: 'ORIGINAL-SWITCH-OFF' });
      reply = Number(db.prepare(`INSERT INTO chat_messages (author_kind, author, text, addressed, audience, relay_state, created_at, reply_to_seq)
        VALUES ('member', 'bob', 'REPLY-SWITCH-OFF', 1, 'all', 'pending', ?, ?)`).run(new Date().toISOString(), original).lastInsertRowid);
    } finally { db.close(); }
    const origin = new URL((await api('/')).url).origin;
    const res = await fetch(`${origin}/api/internal/control-plane/chat/pending?after=0`, { headers: { 'x-api-key': EXCHANGE_KEY, 'x-control-plane-trip-id': TRIP_ID } });
    const text = await res.text();
    assert.equal(res.status, 200);
    assert.ok(JSON.parse(text).messages.find((m) => m.seq === reply), 'the reply is served');
    assert.ok(!/reply_to/.test(text), 'no quote, no reply field (the original is a member row, so it is on the page as itself)');
    assert.ok(bob);
  });
});

describe('the schema step', () => {
  test('a chat database at version 6 gains reply_to_seq as version 7; its rows read NULL and old inserts (no column named) still work', () => {
    const { createSchema, CHAT_MIGRATIONS } = require('../server/trip-chat.js');
    const db = new Database(':memory:');
    try {
      createSchema(db, { migrations: CHAT_MIGRATIONS.filter((m) => m.version <= 6) });
      db.prepare("INSERT INTO chat_messages (author_kind, author, text, audience, created_at) VALUES ('member', 'bob', 'old', 'all', 'now')").run();
      assert.ok(!db.prepare('PRAGMA table_info(chat_messages)').all().some((c) => c.name === 'reply_to_seq'));
      createSchema(db);
      assert.deepEqual(db.prepare('SELECT version FROM chat_schema_version').all(), [{ version: 8 }], 'every step after 6 ran (7 is this one, 8 is the private conversations)');
      assert.ok(db.prepare('PRAGMA table_info(chat_messages)').all().some((c) => c.name === 'reply_to_seq'));
      assert.equal(db.prepare("SELECT reply_to_seq FROM chat_messages WHERE text = 'old'").get().reply_to_seq, null);
      // what the previous build writes (it names no such column) still works on the new schema: the migration is compatible
      db.prepare("INSERT INTO chat_messages (author_kind, author, text, audience, created_at) VALUES ('member', 'bob', 'from the old build', 'all', 'now')").run();
    } finally { db.close(); }
  });
});
