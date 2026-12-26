/**
 * trip-chat-private-relay.test.js — private conversations, the site's half of the relay (docs/specs/sprint-10/x-web-chat-private-conversations.md,
 * slice S3; AC-7 to AC-9, AC-11, and the S1 boundary review's carry-forward). Real server, real routes, a throwaway trip.
 *
 *   GET   /api/internal/control-plane/chat/pending       a private row, only with the companion in its conversation (AC-9), under `sender`, never `author`
 *   POST  .../ack, .../state                             a private turn is delivered and settled like a room's
 *   POST  .../messages {conversation_id, reply_to_seq}   the reply is bound to its turn's conversation, or refused with nothing written (AC-11)
 *   PATCH .../messages/<seq> {conversation_id}           an edit is scoped to the conversation the row is in
 *   POST  .../images                                    a private turn has no picture route (the files of a private turn are tested in trip-chat-private-files.test.js, S4b)
 *
 * The live request and response pairs are printed as diagnostics (the boundary review reads them).
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTestServer, stopTestServer, api, testDataDir } from './helpers/server.js';
import { freePort } from './helpers/port-guard.js';

const require = createRequire(import.meta.url);
const Database = require('../server/node_modules/better-sqlite3');
const EXCHANGE_KEY = 'test-private-relay-key';
const TRIP_ID = 'trip_chatprivrelay1';
const identityDir = mkdtempSync(join(tmpdir(), 'chat-priv-relay-id-'));
const manifest = join(identityDir, 'identity.json');
writeFileSync(manifest, JSON.stringify({ version: 1, tripId: TRIP_ID, owner: { userId: 'user_chatprivrelay1', username: 'alice' } }));
after(() => rmSync(identityDir, { recursive: true, force: true }));

const ON = { web_chat: true, web_chat_private: true, web_chat_reply: true };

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
const call = async (method, path, { token, body, apiKey } = {}) => {
  const res = await api(path, { method, token, body, apiKey });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const get = (token, path) => call('GET', path, { token });
const open = (token, parties, with_bot) => call('POST', '/api/chat/conversations', { token, body: with_bot === undefined ? { parties } : { parties, with_bot } });
const send = (token, conversation_id, text, extra = {}) => call('POST', '/api/chat/messages', { token, body: { text, ...(conversation_id === null ? {} : { conversation_id }), ...extra } });
const texts = (page) => (page.body.messages ?? page.body.changes).map((m) => m.text);
const show = (t, label, request, response) => t.diagnostic(`${label}  ||  request: ${request}  ||  response: ${JSON.stringify(response)}`);

let origin = '';
const relay = async (method, path, body) => {
  origin ||= new URL((await api('/')).url).origin;
  const res = await fetch(`${origin}/api/internal/control-plane/chat${path}`, {
    method, headers: { 'x-api-key': EXCHANGE_KEY, 'x-control-plane-trip-id': TRIP_ID, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify({ tripId: TRIP_ID, ...body }) }),
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* bodiless */ }
  return { status: res.status, text, body: json };
};
const pending = async (after = 0) => { const r = await relay('GET', `/pending?after=${after}`); return { ...r, messages: r.body?.messages ?? [] }; };
const rows = (sql, ...args) => { const db = sqlite(); try { return db.prepare(sql).all(...args); } finally { db.close(); } };
const companionCount = () => rows("SELECT count(*) n FROM chat_messages WHERE author_kind = 'companion'")[0].n;
const reset = () => { origin = ''; };

describe('S3 site: what the relay is served (AC-7, AC-8, AC-9)', () => {
  let alice, bob, eve, solo, withEve, noBot, roomSeq;
  before(async () => {
    reset(); await boot(ON);
    [alice, bob, eve] = [await login('alice'), await login('bob'), await login('eve')];
    solo = (await open(bob, [], true)).body;             // bob and the companion
    withEve = (await open(bob, ['eve'], true)).body;     // bob, eve and the companion
    noBot = (await open(bob, ['eve'])).body;             // bob and eve
    roomSeq = (await send(eve, null, 'ROOM-QUESTION')).body.seq;
  });
  after(() => stopTestServer());

  test('a companion-only conversation: every message is addressed and pending whatever the body says (AC-7); it is served under sender, with the people by name and no author', async (t) => {
    const asked = await send(bob, solo.id, 'PRIVATE-SOLO-ASK', { addressed: false });
    assert.equal(asked.status, 201);
    assert.equal(asked.body.addressed, 1, 'the conversation decides, not the body');
    assert.equal(asked.body.relay_state, 'pending');
    const page = await pending();
    const row = page.messages.find((m) => m.seq === asked.body.seq);
    assert.ok(row, 'served');
    assert.deepEqual({ ...row, created_at: 'x' }, {
      seq: asked.body.seq, conversation_id: solo.id, sender: 'bob', display_name: 'Bob', text: 'PRIVATE-SOLO-ASK', addressed: 1, relay_state: 'pending',
      created_at: 'x', parties: ['Bob'], with_bot: true,
    });
    assert.ok(!('author' in row), 'a relay from before S3 reads `author` as a room row; a private row has none');
    assert.ok(!('attachments' in row) && !('location' in row));
    const room = page.messages.find((m) => m.seq === roomSeq);
    assert.ok('author' in room && !('conversation_id' in room) && !('sender' in room), 'the room\'s row keeps its shape');
    show(t, 'AC-7/AC-9 relay /pending', 'GET /api/internal/control-plane/chat/pending?after=0 (exchange key)', page.messages.filter((m) => m.seq >= roomSeq));
  });

  test('people and the companion: the member\'s own Ask switch decides (AC-8); an unaddressed row is served `local`, as in the room', async () => {
    const asked = await send(bob, withEve.id, 'PRIVATE-GROUP-ASKED', { addressed: true });
    const overheard = await send(bob, withEve.id, 'PRIVATE-GROUP-OVERHEARD', { addressed: false });
    assert.deepEqual([asked.body.addressed, asked.body.relay_state, overheard.body.addressed, overheard.body.relay_state], [1, 'pending', 0, 'local']);
    const page = await pending();
    const a = page.messages.find((m) => m.seq === asked.body.seq);
    const o = page.messages.find((m) => m.seq === overheard.body.seq);
    assert.deepEqual(a.parties, ['Bob', 'Eve']);
    assert.equal(o.addressed, 0);
    assert.equal(o.relay_state, 'local');
  });

  test('a conversation WITHOUT the companion is never on /pending, never addressed, whatever the body says (AC-9, D-3)', async (t) => {
    const sent = await send(bob, noBot.id, 'PRIVATE-NO-BOT-SECRET', { addressed: true });
    assert.deepEqual([sent.status, sent.body.addressed, sent.body.relay_state], [201, 0, 'local']);
    const page = await pending();
    assert.ok(!page.text.includes('PRIVATE-NO-BOT-SECRET'));
    assert.ok(!page.messages.some((m) => m.seq === sent.body.seq));
    // and a writer who left it addressed and pending is still not served, nor reachable by ack, state or a reply
    const db = sqlite();
    let forced;
    try { forced = Number(db.prepare("INSERT INTO chat_messages (author_kind, author, text, addressed, audience, relay_state, created_at, conversation_id) VALUES ('member', 'bob', 'PRIVATE-FORCED', 1, 'all', 'pending', ?, ?)").run(new Date().toISOString(), noBot.id).lastInsertRowid); } finally { db.close(); }
    assert.ok(!(await pending()).text.includes('PRIVATE-FORCED'));
    assert.equal((await relay('POST', '/ack', { seq: forced })).status, 404);
    assert.equal((await relay('POST', '/state', { seq: forced, relay_state: 'delivered' })).status, 404);
    show(t, 'AC-9', 'GET /api/internal/control-plane/chat/pending after a message in a conversation with no companion', { served_private_rows_for_that_conversation: page.messages.filter((m) => m.conversation_id === noBot.id).length });
  });

  test('a private turn is delivered and settled like a room\'s: ack, state; the expiry sweep covers it', async () => {
    const asked = await send(bob, solo.id, 'PRIVATE-FOR-ACK');
    const seq = asked.body.seq;
    assert.deepEqual((await relay('POST', '/ack', { seq })).body, { seq, relay_state: 'delivered' });
    assert.deepEqual((await relay('POST', '/state', { seq, relay_state: 'unanswered' })).body, { seq, relay_state: 'unanswered' });
    const db = sqlite();
    let old;
    try { old = Number(db.prepare("INSERT INTO chat_messages (author_kind, author, text, addressed, audience, relay_state, created_at, conversation_id) VALUES ('member', 'bob', 'PRIVATE-OLD', 1, 'organizers', 'pending', ?, ?)").run(new Date(Date.now() - 11 * 60_000).toISOString(), solo.id).lastInsertRowid); } finally { db.close(); }
    const served = (await pending()).messages.find((m) => m.seq === old);
    assert.equal(served.relay_state, 'expired', 'past ten minutes it is served as expired, as a room row is');
  });

  test('the typing and working state of a private turn reaches its parties only: a non-party sees no row, no delivered state, no status', async (t) => {
    const asked = await send(bob, solo.id, 'PRIVATE-WORKING');
    await relay('POST', '/ack', { seq: asked.body.seq }); // delivered: "the companion is writing" is drawn from this state
    await relay('POST', '/typing', { seconds: 5 });
    const mine = await get(bob, '/api/chat/changes?after=0');
    assert.equal(mine.body.changes.find((m) => m.seq === asked.body.seq).relay_state, 'delivered', 'the party sees the working state');
    for (const [who, token] of [['eve (member)', eve], ['alice (organizer)', alice]]) {
      const changes = await get(token, '/api/chat/changes?after=0');
      const messages = await get(token, '/api/chat/messages?limit=50');
      const text = JSON.stringify([changes.body, messages.body]);
      assert.ok(!text.includes('PRIVATE-WORKING') && !text.includes('"delivered"'), `${who}: no row and no working state of it`);
    }
    const eves = (await get(eve, '/api/chat/changes?after=0')).body;
    show(t, 'working state', `GET /api/chat/changes?after=0 as eve (not a party of bob's companion-only conversation) while bob's turn seq ${asked.body.seq} is delivered`, { bobs_turn_in_eves_changes: eves.changes.some((m) => m.seq === asked.body.seq), delivered_rows_eve_sees: eves.changes.filter((m) => m.relay_state === 'delivered').length, status: eves.status });
  });

  test('the last use of a conversation counts a party\'s rows and the companion\'s, not a row somebody else put under its id (S1 carry-forward)', async () => {
    const c = (await open(eve, [], true)).body;
    const before = (await get(eve, '/api/chat/conversations')).body.conversations.find((x) => x.id === c.id).last_used_at;
    const db = sqlite();
    try { db.prepare("INSERT INTO chat_messages (author_kind, author, text, addressed, audience, relay_state, created_at, conversation_id) VALUES ('member', 'bob', 'SEEDED', 0, 'organizers', 'local', '2099-01-01T00:00:00.000Z', ?)").run(c.id); } finally { db.close(); }
    const after = (await get(eve, '/api/chat/conversations')).body.conversations.find((x) => x.id === c.id).last_used_at;
    assert.equal(after, before);
  });
});

describe('S3 site: the reply is bound to its turn\'s conversation (AC-11)', () => {
  let alice, bob, eve, solo, other, roomTurn, privTurn;
  before(async () => {
    reset(); await boot(ON);
    [alice, bob, eve] = [await login('alice'), await login('bob'), await login('eve')];
    solo = (await open(bob, [], true)).body;
    other = (await open(eve, [], true)).body;
    roomTurn = (await send(eve, null, 'ROOM-TURN')).body.seq;
    privTurn = (await send(bob, solo.id, 'PRIVATE-TURN')).body.seq;
    await relay('POST', '/ack', { seq: roomTurn });
    await relay('POST', '/ack', { seq: privTurn });
  });
  after(() => stopTestServer());

  const reply = (body) => relay('POST', '/messages', { text: 'companion answer', request_id: `r-${Math.random().toString(36).slice(2, 12)}`, ...body });

  test('the right conversation: stored in it, for its parties only; the turn is answered; the room\'s status line is not touched', async (t) => {
    await relay('POST', '/status', { key: 'checking', seconds: 60 });
    const res = await reply({ reply_to_seq: privTurn, conversation_id: solo.id, text: 'PRIVATE-ANSWER' });
    assert.equal(res.status, 201);
    const stored = rows('SELECT audience, conversation_id, relay_state, author_kind FROM chat_messages WHERE seq = ?', res.body.seq)[0];
    assert.deepEqual({ ...stored }, { audience: 'organizers', conversation_id: solo.id, relay_state: 'local', author_kind: 'companion' });
    assert.equal(rows('SELECT relay_state FROM chat_messages WHERE seq = ?', privTurn)[0].relay_state, 'answered');
    const mine = await get(bob, '/api/chat/messages?limit=50');
    const answer = mine.body.messages.find((m) => m.seq === res.body.seq);
    assert.deepEqual([answer.author_kind, answer.private, answer.conversation_id], ['companion', true, solo.id]);
    for (const [who, token] of [['eve', eve], ['alice (organizer)', alice]]) {
      assert.ok(!JSON.stringify([(await get(token, '/api/chat/messages?limit=50')).body, (await get(token, '/api/chat/changes?after=0')).body]).includes('PRIVATE-ANSWER'), who);
    }
    assert.equal((await get(eve, '/api/chat/messages?limit=5')).body.status?.key, 'checking', 'a private answer does not clear the room\'s status line');
    show(t, 'AC-11 ok', `POST .../chat/messages {"reply_to_seq":${privTurn},"conversation_id":${solo.id}}`, res.body);
    const roomAnswer = await reply({ reply_to_seq: roomTurn });
    assert.equal(roomAnswer.status, 201);
    assert.equal((await get(eve, '/api/chat/messages?limit=5')).body.status, null, 'a room answer does, as it did');
  });

  test('refused with 409 conversation_refused, and NOTHING written, in every case', async (t) => {
    const before = companionCount();
    const cases = {
      'a mismatch (another conversation)': { reply_to_seq: privTurn, conversation_id: other.id },
      'a private turn answered with no conversation': { reply_to_seq: privTurn },
      'a room turn answered with a conversation': { reply_to_seq: roomTurn, conversation_id: solo.id },
      'a conversation with no turn at all': { conversation_id: solo.id },
      'an unknown conversation': { reply_to_seq: privTurn, conversation_id: 98765 },
      'an unknown turn with a conversation': { reply_to_seq: 99999, conversation_id: solo.id },
    };
    for (const [label, body] of Object.entries(cases)) {
      const res = await reply(body);
      assert.deepEqual({ status: res.status, body: res.body }, { status: 409, body: { error: 'conversation_refused' } }, label);
      show(t, `AC-11 refused: ${label}`, `POST .../chat/messages ${JSON.stringify(body)}`, res.body);
    }
    for (const bad of [0, -1, 1.5, '1', null]) {
      assert.equal((await reply({ reply_to_seq: privTurn, conversation_id: bad })).status, 400, `conversation_id ${JSON.stringify(bad)}`);
    }
    assert.equal(companionCount(), before, 'nothing was written, to the room or anywhere');
  });

  test('a retry of an answer is the same row; the same request id under another conversation is refused', async () => {
    const id = 'retry-priv-1';
    const first = await relay('POST', '/messages', { text: 'again', request_id: id, reply_to_seq: privTurn, conversation_id: solo.id });
    const second = await relay('POST', '/messages', { text: 'again', request_id: id, reply_to_seq: privTurn, conversation_id: solo.id });
    assert.deepEqual([first.status, second.status, second.body.seq], [201, 200, first.body.seq]);
    const swapped = await relay('POST', '/messages', { text: 'again', request_id: id, reply_to_seq: roomTurn });
    assert.deepEqual([swapped.status, swapped.body], [409, { error: 'conversation_refused' }]);
  });

  test('a room reply with no conversation is as it was (a missing turn is 404 reply_to_not_found)', async () => {
    assert.equal((await reply({})).status, 201);
    const missing = await reply({ reply_to_seq: 99999 });
    assert.deepEqual([missing.status, missing.body], [404, { error: 'reply_to_not_found' }]);
  });

  test('a private turn whose author has left the trip is not answerable, and not served', async () => {
    const c = (await open(eve, [], true)).body;
    const seq = (await send(eve, c.id, 'PRIVATE-EVE-LEAVES')).body.seq;
    const db = sqlite();
    try { db.prepare("UPDATE users SET removed_at = ? WHERE username = 'eve'").run(new Date().toISOString()); } finally { db.close(); }
    assert.ok(!(await pending()).text.includes('PRIVATE-EVE-LEAVES'));
    const res = await reply({ reply_to_seq: seq, conversation_id: c.id });
    assert.equal(res.status, 409);
    const db2 = sqlite();
    try { db2.prepare("UPDATE users SET removed_at = NULL WHERE username = 'eve'").run(); } finally { db2.close(); }
  });

  test('an edit is scoped to the conversation the row is in (S1 carry-forward); a room edit takes none', async (t) => {
    const mine = await relay('POST', '/messages', { text: 'first draft', request_id: 'edit-priv-1', reply_to_seq: privTurn, conversation_id: solo.id });
    const room = await relay('POST', '/messages', { text: 'room first draft', request_id: 'edit-room-1' });
    const edit = (seq, body) => relay('PATCH', `/messages/${seq}`, body);
    const wrong = [
      ['no conversation on a private row', edit(mine.body.seq, { text: 'HIJACK' })],
      ['another conversation', edit(mine.body.seq, { conversation_id: other.id, text: 'HIJACK' })],
      ['a conversation on a room row', edit(room.body.seq, { conversation_id: solo.id, text: 'HIJACK' })],
    ];
    for (const [label, pendingCall] of wrong) {
      const res = await pendingCall;
      assert.deepEqual({ status: res.status, body: res.body }, { status: 404, body: { error: 'not_found' } }, label);
    }
    assert.deepEqual(rows('SELECT text FROM chat_messages WHERE seq IN (?, ?) ORDER BY seq', mine.body.seq, room.body.seq).map((r) => r.text), ['first draft', 'room first draft']);
    const ok = await edit(mine.body.seq, { conversation_id: solo.id, text: 'final answer' });
    assert.deepEqual([ok.status, rows('SELECT text FROM chat_messages WHERE seq = ?', mine.body.seq)[0].text], [200, 'final answer']);
    assert.equal((await edit(room.body.seq, { text: 'room final' })).status, 200);
    show(t, 'PATCH scoped', `PATCH .../chat/messages/${mine.body.seq} {"text":"HIJACK"} (no conversation_id, a private row)`, (await wrong[0][1]).body);
  });

  test('a private turn has no picture route (the companion\'s pictures are not posted into a conversation); its files are S4b\'s, in trip-chat-private-files.test.js', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64').toString('base64');
    const image = await relay('POST', '/images', { request_id: 'img-priv-1', png_base64: png, reply_to_seq: privTurn });
    assert.deepEqual([image.status, image.body], [409, { error: 'conversation_refused' }], 'a picture naming a private turn is refused, never "not found" (F2)');
    const withConversation = await relay('POST', '/images', { request_id: 'img-priv-2', png_base64: png, conversation_id: solo.id });
    assert.equal(withConversation.status, 400);
    assert.equal(rows("SELECT count(*) n FROM chat_attachments WHERE filename = 'map.png'")[0].n, 0);
  });

  test('typing and the status line stay the room\'s: neither takes a conversation', async () => {
    assert.equal((await relay('POST', '/typing', { seconds: 3, conversation_id: solo.id })).status, 400);
    assert.equal((await relay('POST', '/status', { key: 'checking', seconds: 5, conversation_id: solo.id })).status, 400);
  });
});

describe('S3 site: quotes inside a conversation (AC-21, the companion\'s view)', () => {
  let bob, solo, roomSeq, first, second;
  before(async () => {
    reset(); await boot(ON);
    bob = await login('bob');
    solo = (await open(bob, [], true)).body;
    roomSeq = (await send(bob, null, 'ROOM-ORIGINAL')).body.seq;
    first = (await send(bob, solo.id, 'PRIVATE-ORIGINAL')).body.seq;
  });
  after(() => stopTestServer());

  test('a private reply is quoted from inside its conversation; a room reply never quotes a private row; a private reply to a room row carries no quote', async () => {
    second = (await send(bob, solo.id, 'PRIVATE-REPLY', { reply_to_seq: first })).body.seq;
    const roomReplyToRoom = (await send(bob, null, 'ROOM-REPLY', { reply_to_seq: roomSeq })).body.seq;
    const db = sqlite();
    let roomToPrivate, privateToRoom;
    try {
      const ins = (text, conv, replyTo) => Number(db.prepare("INSERT INTO chat_messages (author_kind, author, text, addressed, audience, relay_state, created_at, reply_to_seq, conversation_id) VALUES ('member', 'bob', ?, 0, ?, 'local', ?, ?, ?)")
        .run(text, conv === null ? 'all' : 'organizers', new Date().toISOString(), replyTo, conv).lastInsertRowid);
      roomToPrivate = ins('ROOM-QUOTING-PRIVATE', null, first);   // what a bad writer might leave: a room row replying to a private one
      privateToRoom = ins('PRIVATE-QUOTING-ROOM', solo.id, roomSeq);
    } finally { db.close(); }
    const page = await pending();
    const byText = (t) => page.messages.find((m) => m.text === t);
    assert.deepEqual(byText('PRIVATE-REPLY').reply_to, { seq: first, author_kind: 'member', author: 'Bob', text: 'PRIVATE-ORIGINAL' });
    assert.equal(byText('ROOM-REPLY').reply_to.text, 'ROOM-ORIGINAL');
    assert.ok(!('reply_to' in byText('ROOM-QUOTING-PRIVATE')), 'a room turn never quotes a private row');
    assert.ok(!page.text.includes('ROOM-QUOTING-PRIVATE') || !byText('ROOM-QUOTING-PRIVATE').reply_to);
    assert.ok(!('reply_to' in byText('PRIVATE-QUOTING-ROOM')), 'a quote is built only inside the same conversation');
    assert.ok(roomReplyToRoom && second && roomToPrivate && privateToRoom);
  });
});

describe('S3 site: the switch off (AC-1): no private row reaches the relay, no reply is bound', () => {
  let bob, conversation, privateSeq;
  before(async () => {
    reset(); await boot({ web_chat: true });
    bob = await login('bob');
    const db = sqlite();
    try {
      conversation = Number(db.prepare("INSERT INTO chat_conversations (party_key, with_bot, created_by, created_at) VALUES ('[\"bob\"]+bot', 1, 'bob', ?)").run(new Date().toISOString()).lastInsertRowid);
      db.prepare('INSERT INTO chat_conversation_parties (conversation_id, username) VALUES (?, ?)').run(conversation, 'bob');
      privateSeq = Number(db.prepare("INSERT INTO chat_messages (author_kind, author, text, addressed, audience, relay_state, created_at, conversation_id) VALUES ('member', 'bob', 'PRIVATE-WHILE-OFF', 1, 'organizers', 'pending', ?, ?)").run(new Date().toISOString(), conversation).lastInsertRowid);
    } finally { db.close(); }
    assert.ok(bob);
  });
  after(() => stopTestServer());

  test('/pending serves none, /ack and /state answer 404, a reply naming the conversation is refused, an edit is 404', async (t) => {
    assert.ok(!(await pending()).text.includes('PRIVATE-WHILE-OFF'));
    assert.equal((await relay('POST', '/ack', { seq: privateSeq })).status, 404);
    assert.equal((await relay('POST', '/state', { seq: privateSeq, relay_state: 'delivered' })).status, 404);
    const before = companionCount();
    const res = await relay('POST', '/messages', { text: 'x', request_id: 'off-1', reply_to_seq: privateSeq, conversation_id: conversation });
    assert.deepEqual([res.status, res.body], [409, { error: 'conversation_refused' }]);
    const db = sqlite();
    let row;
    try { row = Number(db.prepare("INSERT INTO chat_messages (author_kind, author, text, addressed, audience, relay_state, created_at, conversation_id) VALUES ('companion', NULL, 'EARLIER-ANSWER', 1, 'organizers', 'local', ?, ?)").run(new Date().toISOString(), conversation).lastInsertRowid); } finally { db.close(); }
    assert.equal((await relay('PATCH', `/messages/${row}`, { text: 'EDITED', conversation_id: conversation })).status, 404);
    assert.equal(companionCount(), before + 1, 'only the seeded row');
    assert.equal(rows('SELECT text FROM chat_messages WHERE seq = ?', row)[0].text, 'EARLIER-ANSWER');
    assert.equal(rows('SELECT relay_state FROM chat_messages WHERE seq = ?', privateSeq)[0].relay_state, 'pending');
    show(t, 'AC-1 relay with the switch off', `GET /api/internal/control-plane/chat/pending`, { private_rows: (await pending()).messages.filter((m) => m.conversation_id !== undefined).length });
  });

  // Boundary review 2026-12-26, F2: a trip that had private turns, then the switch went off (the documented undo). The relay drops a reply target
  // the site answers `reply_to_not_found` about and posts to the room, so a reply naming the private row with NO conversation must be refused.
  test('F2: a reply or a picture naming the private row with no conversation is refused (409), never "not found"; the room gets nothing', async (t) => {
    const before = companionCount();
    const reply = await relay('POST', '/messages', { text: 'SECRET-ANSWER', request_id: 'off-f2-1', reply_to_seq: privateSeq });
    assert.deepEqual([reply.status, reply.body], [409, { error: 'conversation_refused' }]);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64').toString('base64');
    const image = await relay('POST', '/images', { request_id: 'off-f2-img', png_base64: png, reply_to_seq: privateSeq });
    assert.deepEqual([image.status, image.body], [409, { error: 'conversation_refused' }]);
    assert.equal(companionCount(), before, 'nothing written');
    assert.equal(rows("SELECT count(*) n FROM chat_attachments WHERE filename = 'map.png'")[0].n, 0);
    // A seq that is no row at all is still 404 reply_to_not_found: the relay's room answer to it still goes, unattached (AC-23).
    const missing = await relay('POST', '/messages', { text: 'room answer', request_id: 'off-f2-2', reply_to_seq: privateSeq + 1000 });
    assert.deepEqual([missing.status, missing.body], [404, { error: 'reply_to_not_found' }]);
    show(t, 'F2 switch off after private turns', `POST /api/internal/control-plane/chat/messages {"reply_to_seq":${privateSeq}} (no conversation_id)`, reply.body);
  });
});
