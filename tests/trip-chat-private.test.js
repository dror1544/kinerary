/**
 * trip-chat-private.test.js — private conversations inside the trip chat, the site's half (docs/specs/sprint-10/x-web-chat-private-conversations.md,
 * slice S1: the model and the read rule; owner decisions D-1 to D-8, 2026-12-19). No UI, no relay, no companion yet.
 *
 *   POST /api/chat/conversations {parties, with_bot}   open or find a conversation by its set of parties (AC-2)
 *   GET  /api/chat/conversations                       mine
 *   GET  /api/chat/conversations/:id/messages          read in one
 *   POST /api/chat/messages {conversation_id, ...}     send to one
 *   GET  /api/chat/organizer/conversations             an organizer who is not a party: parties, started, last used, nothing else (AC-17)
 *
 * What is pinned, in the order the spec's security notes ask for it:
 *   AC-1   switch off or unknown: every private route 404, no private row from any route (its author included), nothing stored
 *   AC-2   the same set of parties is the same conversation; somebody not on the trip, or nobody else and no bot, is 400
 *   AC-3   a message is returned to its parties and to nobody else: party, non-party member, organizer who is not a party, no session
 *          (rows, changes, the conversation's own page, counts, quotes, the list); live request/response pairs are printed
 *   AC-4   a row that claims to be private and cannot be resolved is for its author only
 *   AC-6   the live stream and the unread count tell a non-party nothing beyond an ordinary revision of the room
 *   AC-13  a person removed from the trip cannot read a conversation any more, even with a session issued before; the others still can
 *   AC-17  the organizer's list carries no text, quote, file name or count
 *   AC-21  a reply to a private message is for the same parties; a quote is served only to a viewer who may read the original
 *   D-6    (as amended 2026-12-23) a file on a private message is served to its parties only; a photo reaches the album only when its sender shares it
 *          (the sender's choice and its route are pinned in trip-chat-private-files.test.js)
 *   the relay's /pending serves no private row at all in S1, and never quotes a private original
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
const EXCHANGE_KEY = 'test-private-exchange-key';
const TRIP_ID = 'trip_chatprivate01';
const AGENT_KEY = 'test-hermes-key';
const identityDir = mkdtempSync(join(tmpdir(), 'chat-private-id-'));
const manifest = join(identityDir, 'identity.json');
writeFileSync(manifest, JSON.stringify({ version: 1, tripId: TRIP_ID, owner: { userId: 'user_chatprivate01', username: 'alice' } }));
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
const mix = (page) => page.body.messages ?? page.body.changes;
const texts = (page) => mix(page).map((m) => m.text);
const show = (t, label, request, response) => t.diagnostic(`${label}  ||  request: ${request}  ||  response: ${JSON.stringify(response)}`);
const pending = async () => {
  const origin = new URL((await api('/')).url).origin;
  const res = await fetch(`${origin}/api/internal/control-plane/chat/pending?after=0`, { headers: { 'x-api-key': EXCHANGE_KEY, 'x-control-plane-trip-id': TRIP_ID } });
  const text = await res.text();
  return { status: res.status, text, messages: res.status === 200 ? JSON.parse(text).messages : [] };
};
// Rows written some other way than the API (a bad row, a row from a later build).
const seedConversation = (db, parties, { withBot = false, createdBy = parties[0] ?? 'bob' } = {}) => {
  const key = JSON.stringify([...parties].sort()) + (withBot ? '+bot' : '');
  const id = Number(db.prepare('INSERT INTO chat_conversations (party_key, with_bot, created_by, created_at) VALUES (?, ?, ?, ?)').run(key, withBot ? 1 : 0, createdBy, new Date().toISOString()).lastInsertRowid);
  for (const username of parties) db.prepare('INSERT INTO chat_conversation_parties (conversation_id, username) VALUES (?, ?)').run(id, username);
  return id;
};
const seedRow = (db, { author = 'bob', text, conversation = null, audience = 'organizers', replyTo = null, kind = 'member', addressed = 0, state = 'local' }) => Number(db.prepare(
  'INSERT INTO chat_messages (author_kind, author, text, addressed, audience, relay_state, created_at, reply_to_seq, conversation_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
  .run(kind, author, text, addressed, audience, state, new Date().toISOString(), replyTo, conversation).lastInsertRowid);

describe('web_chat_private ON: opening a conversation (AC-2)', () => {
  let bob, eve, alice;
  before(async () => { await boot(ON); bob = await login('bob'); eve = await login('eve'); alice = await login('alice'); });
  after(() => stopTestServer());

  test('the same set of parties is the same conversation, whoever opens it and in whatever order; the bot is part of the set', async (t) => {
    const first = await open(bob, ['eve']);
    assert.equal(first.status, 201);
    assert.deepEqual(Object.keys(first.body).sort(), ['id', 'last_used_at', 'parties', 'started_at', 'with_bot']);
    assert.equal(first.body.with_bot, false);
    assert.deepEqual(first.body.parties.map((p) => p.username), ['bob', 'eve']);
    assert.deepEqual(Object.keys(first.body.parties[0]).sort(), ['name', 'name_en', 'username']);
    show(t, 'AC-2 open', 'POST /api/chat/conversations {"parties":["eve"]} as bob', first.body);
    const again = await open(bob, ['eve']);
    assert.equal(again.status, 200);
    assert.equal(again.body.id, first.body.id);
    const other = await open(eve, ['bob', 'eve']);
    assert.equal(other.status, 200, 'the caller is always a party, naming oneself changes nothing');
    assert.equal(other.body.id, first.body.id);
    const reverse = await open(eve, ['bob']);
    assert.equal(reverse.body.id, first.body.id, 'eve opening a conversation with bob is the conversation bob opened with eve');
    const withBot = await open(bob, ['eve'], true);
    assert.equal(withBot.status, 201);
    assert.notEqual(withBot.body.id, first.body.id, 'the same people with the companion are another conversation');
    assert.equal(withBot.body.with_bot, true);
    const alone = await open(bob, [], true);
    assert.equal(alone.status, 201, 'a member and the companion, nobody else');
    assert.deepEqual(alone.body.parties.map((p) => p.username), ['bob']);
    assert.equal((await open(bob, [], true)).body.id, alone.body.id);
    const three = await open(alice, ['bob', 'eve']);
    assert.equal(three.status, 201);
    assert.deepEqual(three.body.parties.map((p) => p.username), ['alice', 'bob', 'eve']);
  });

  test('a party who is not on the trip, or nobody else and no bot, is 400; so is anything that is not a list of names', async (t) => {
    const refusals = [
      [['zed'], undefined], [['bob', 'zed'], undefined], [['_guest'], undefined], [[], undefined], [[], false], [['bob'], undefined],
      ['eve', undefined], [[1], undefined], [[null], undefined], [[{ username: 'eve' }], undefined], [Array(13).fill('eve'), undefined],
    ];
    for (const [parties, withBot] of refusals) {
      const res = await open(bob, parties, withBot);
      assert.equal(res.status, 400, JSON.stringify([parties, withBot]));
      assert.deepEqual(res.body, { error: 'invalid_parties' });
    }
    show(t, 'AC-2 not on the trip', 'POST /api/chat/conversations {"parties":["zed"]} as bob', (await open(bob, ['zed'])).body);
    assert.equal((await call('POST', '/api/chat/conversations', { token: bob, body: { parties: ['eve'], with_bot: 'yes' } })).status, 400);
    assert.equal((await call('POST', '/api/chat/conversations', { token: bob, body: { parties: ['eve'], admin: true } })).status, 400);
    assert.equal((await call('POST', '/api/chat/conversations', { token: bob, body: [] })).status, 400);
    const db = sqlite();
    try { assert.equal(db.prepare("SELECT count(*) n FROM chat_conversations WHERE party_key LIKE '%zed%'").get().n, 0, 'nothing stored for a refusal'); } finally { db.close(); }
  });

  test('my conversations, most recently used first; somebody else\'s is not in the list', async () => {
    const quiet = await open(bob, ['eve', 'alice']);
    const busy = await open(bob, [], true);
    await send(bob, busy.body.id, 'newest message in the companion chat');
    const mine = await get(bob, '/api/chat/conversations');
    assert.equal(mine.status, 200);
    assert.equal(mine.body.conversations[0].id, busy.body.id, 'the one used last is first');
    assert.ok(mine.body.conversations.some((c) => c.id === quiet.body.id));
    const eves = await get(eve, '/api/chat/conversations');
    assert.ok(!eves.body.conversations.some((c) => c.id === busy.body.id), 'eve is not a party of the companion chat');
    assert.equal((await get(undefined, '/api/chat/conversations')).status, 401);
  });
});

describe('web_chat_private ON: who reads what (AC-3, D-6 as amended)', () => {
  let alice, bob, eve, c1, c2, p1, p2, room, file;
  before(async () => {
    await boot(ON);
    [alice, bob, eve] = [await login('alice'), await login('bob'), await login('eve')];
    c1 = (await open(bob, [], true)).body;      // bob and the companion
    c2 = (await open(bob, ['eve'])).body;       // bob and eve
    room = (await send(eve, null, 'ROOM-HELLO from eve')).body;
    p1 = (await send(bob, c1.id, 'PRIVATE-BOB-COMPANION-SECRET')).body;
    p2 = (await send(bob, c2.id, 'PRIVATE-BOB-EVE-SECRET')).body;
    // a PDF: a file may be sent with a private message (its parties alone read it: D-6 as amended)
    const form = new FormData();
    form.append('file', new Blob(['%PDF-1.4 private words, public file'], { type: 'application/pdf' }), 'itinerary.pdf');
    const uploaded = await api('/api/chat/attachments', { method: 'POST', token: bob, body: form });
    assert.equal(uploaded.status, 201);
    file = await uploaded.json();
    const withFile = await send(bob, c1.id, 'PRIVATE-FILE-CAPTION', { attachments: [file.id] });
    assert.equal(withFile.status, 201);
  });
  after(() => stopTestServer());

  test('a message sent to a conversation is stored with the conversation and the column\'s restrictive audience; it is pending for the relay only because its conversation has the companion (S3); the reply carries what the browser needs', async (t) => {
    assert.equal(p1.private, true);
    assert.equal(p1.conversation_id, c1.id);
    assert.deepEqual(p1.parties.map((p) => p.username), ['bob']);
    assert.equal(p1.with_bot, true);
    assert.ok(!('audience' in p1) && !('reply_to_seq' in p1));
    assert.ok(!('private' in room) && !('conversation_id' in room) && !('parties' in room), 'the room\'s rows keep their shape');
    show(t, 'send to a conversation', `POST /api/chat/messages {"text":"...","conversation_id":${c1.id}} as bob`, p1);
    const db = sqlite();
    try {
      const stored = db.prepare('SELECT audience, relay_state, conversation_id, author FROM chat_messages WHERE seq = ?').get(p1.seq);
      assert.deepEqual({ ...stored }, { audience: 'organizers', relay_state: 'pending', conversation_id: c1.id, author: 'bob' });
      const withoutBot = db.prepare('SELECT audience, relay_state, addressed FROM chat_messages WHERE seq = ?').get(p2.seq);
      assert.deepEqual({ ...withoutBot }, { audience: 'organizers', relay_state: 'local', addressed: 0 }, 'a conversation without the companion is never pending (AC-9)');
    } finally { db.close(); }
    // the nonce of a stored private message is answered with that message again, for its author
    const first = await send(bob, c2.id, 'PRIVATE-RETRY', { client_nonce: 'n-private-1' });
    const retry = await send(bob, c2.id, 'PRIVATE-RETRY', { client_nonce: 'n-private-1' });
    assert.equal(first.status, 201);
    assert.equal(retry.status, 200);
    assert.equal(retry.body.seq, first.body.seq);
  });

  test('party: the room and the private rows in time order, each private one marked with its conversation and its parties', async (t) => {
    const page = await get(bob, '/api/chat/messages?limit=50');
    assert.equal(page.status, 200);
    const seqs = mix(page).map((m) => m.seq);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), 'one thread, in time order');
    for (const secret of ['ROOM-HELLO', 'PRIVATE-BOB-COMPANION-SECRET', 'PRIVATE-BOB-EVE-SECRET', 'PRIVATE-FILE-CAPTION']) assert.ok(texts(page).some((x) => x.includes(secret)), secret);
    const mark = page.body.messages.find((m) => m.seq === p2.seq);
    assert.deepEqual({ private: mark.private, conversation_id: mark.conversation_id, parties: mark.parties.map((p) => p.username), with_bot: mark.with_bot }, { private: true, conversation_id: c2.id, parties: ['bob', 'eve'], with_bot: false });
    assert.ok(!page.body.messages.find((m) => m.seq === room.seq).private);
    const changes = await get(bob, '/api/chat/changes?after=0');
    assert.ok(texts(changes).some((x) => x.includes('PRIVATE-BOB-COMPANION-SECRET')));
    const own = await get(bob, `/api/chat/conversations/${c1.id}/messages`);
    assert.equal(own.status, 200);
    assert.deepEqual(texts(own).filter((x) => x.startsWith('PRIVATE')).sort(), ['PRIVATE-BOB-COMPANION-SECRET', 'PRIVATE-FILE-CAPTION']);
    assert.ok(!texts(own).some((x) => x.includes('ROOM-HELLO') || x.includes('EVE-SECRET')), 'a conversation\'s own page holds that conversation only');
    show(t, 'AC-3 party', `GET /api/chat/conversations/${c1.id}/messages as bob (a party)`, own.body);
  });

  test('non-party member: no row, no count, no quote, no preview, no conversation, no page of it', async (t) => {
    const before = (await get(eve, '/api/chat/changes?after=0')).body.unread;
    const eves = await get(eve, '/api/chat/messages?limit=50');
    const eveText = JSON.stringify(eves.body);
    assert.ok(!eveText.includes('PRIVATE-BOB-COMPANION-SECRET') && !eveText.includes('PRIVATE-FILE-CAPTION') && !eveText.includes(file.id) && !eveText.includes('itinerary.pdf'), 'eve is no party of the companion chat');
    assert.ok(texts(eves).includes('PRIVATE-BOB-EVE-SECRET'), 'but she is a party of the other one');
    const changes = await get(eve, '/api/chat/changes?after=0');
    assert.ok(!JSON.stringify(changes.body).includes('COMPANION-SECRET'));
    assert.equal(changes.body.cursor, Math.max(...changes.body.changes.map((m) => m.change_seq)), 'the cursor is the newest change SHE can read');
    const page = await get(eve, `/api/chat/conversations/${c1.id}/messages`);
    assert.equal(page.status, 404);
    assert.deepEqual(page.body, { error: 'not_found' });
    const nothing = await get(eve, '/api/chat/conversations/99999/messages');
    assert.deepEqual({ status: nothing.status, body: nothing.body }, { status: page.status, body: page.body }, 'a conversation that is not hers and one that does not exist are one answer');
    assert.ok(!(await get(eve, '/api/chat/conversations')).body.conversations.some((c) => c.id === c1.id));
    // sending into it: the same answer, nothing stored
    const sent = await send(eve, c1.id, 'EVE-BREAKS-IN');
    assert.deepEqual({ status: sent.status, body: sent.body }, { status: 404, body: { error: 'not_found' } });
    const db = sqlite();
    try { assert.equal(db.prepare("SELECT count(*) n FROM chat_messages WHERE text = 'EVE-BREAKS-IN'").get().n, 0); } finally { db.close(); }
    // her unread count: bob writing in the companion chat does not move it, bob writing to her does
    await send(bob, c1.id, 'PRIVATE-AGAIN-COMPANION');
    assert.equal((await get(eve, '/api/chat/changes?after=0')).body.unread, before, 'a conversation she is not in is not counted');
    await send(bob, c2.id, 'PRIVATE-AGAIN-FOR-EVE');
    assert.equal((await get(eve, '/api/chat/changes?after=0')).body.unread, before + 1);
    show(t, 'AC-3 non-party member', `GET /api/chat/conversations/${c1.id}/messages as eve (a member, not a party)`, page.body);
    show(t, 'AC-3 non-party member', 'GET /api/chat/messages?limit=50 as eve: texts', texts(eves));
  });

  test('organizer who is not a party: the organizer shortcut does not reach a private row, in any list, count or page', async (t) => {
    const messages = await get(alice, '/api/chat/messages?limit=50');
    const changes = await get(alice, '/api/chat/changes?after=0');
    for (const page of [messages, changes]) {
      const text = JSON.stringify(page.body);
      for (const secret of ['COMPANION-SECRET', 'EVE-SECRET', 'PRIVATE-FILE-CAPTION', 'PRIVATE-RETRY', file.id, 'itinerary.pdf']) assert.ok(!text.includes(secret), secret);
      assert.ok(texts(page).includes('ROOM-HELLO from eve'), 'the room is still all hers');
    }
    const unreadBefore = changes.body.unread;
    await send(bob, c1.id, 'PRIVATE-UNREAD-CHECK');
    assert.equal((await get(alice, '/api/chat/changes?after=0')).body.unread, unreadBefore);
    const page = await get(alice, `/api/chat/conversations/${c2.id}/messages`);
    assert.deepEqual({ status: page.status, body: page.body }, { status: 404, body: { error: 'not_found' } });
    assert.ok(!(await get(alice, '/api/chat/conversations')).body.conversations.some((c) => [c1.id, c2.id].includes(c.id)));
    show(t, 'AC-3 organizer, not a party', `GET /api/chat/conversations/${c2.id}/messages as alice (organizer)`, page.body);
    // /read cannot be used to measure what she cannot read: marking far ahead clamps to the newest row SHE can read
    const read = await call('POST', '/api/chat/read', { token: alice, body: { seq: 100000 } });
    assert.equal(read.status, 200);
    assert.equal(read.body.unread, 0);
    const db = sqlite();
    try {
      const mark = db.prepare('SELECT last_seq FROM chat_read_state WHERE username = ?').get('alice').last_seq;
      assert.equal(mark, room.seq, 'clamped to the room\'s newest row, not to a private one');
    } finally { db.close(); }
    show(t, 'AC-3 organizer, not a party', 'GET /api/chat/messages?limit=50 as alice (organizer): texts', texts(messages));
  });

  test('no session: every route is 401', async (t) => {
    for (const [method, path] of [['GET', '/api/chat/messages'], ['GET', '/api/chat/changes?after=0'], ['GET', '/api/chat/conversations'], ['POST', '/api/chat/conversations'],
      ['GET', `/api/chat/conversations/${c1.id}/messages`], ['POST', '/api/chat/messages'], ['GET', '/api/chat/organizer/conversations'], ['GET', `/api/chat/attachments/${file.id}`]]) {
      const res = await call(method, path, { body: method === 'POST' ? { text: 'x', conversation_id: c1.id } : undefined });
      assert.equal(res.status, 401, `${method} ${path}`);
      assert.ok(!JSON.stringify(res.body).includes('SECRET'));
    }
    show(t, 'AC-3 no session', `GET /api/chat/conversations/${c1.id}/messages (no token)`, (await get(undefined, `/api/chat/conversations/${c1.id}/messages`)).body);
  });

  test('the agent key (the companion\'s) is refused on every private route, as on every member route', async () => {
    for (const [method, path] of [['GET', '/api/chat/conversations'], ['POST', '/api/chat/conversations'], ['GET', `/api/chat/conversations/${c1.id}/messages`], ['GET', '/api/chat/organizer/conversations']]) {
      const res = await call(method, path, { apiKey: AGENT_KEY, body: method === 'POST' ? { parties: ['bob'] } : undefined });
      assert.equal(res.status, 403, `${method} ${path}`);
      assert.deepEqual(res.body, { error: 'agent_not_allowed' });
    }
  });

  test('D-6 as amended (2026-12-23): a file on a private message is served to its parties only; everybody else gets the answer for a file that does not exist', async (t) => {
    const gone = await api(`/api/chat/attachments/${'0'.repeat(32)}`, { token: eve });
    assert.equal(gone.status, 404);
    const goneBody = await gone.json();
    // bob is a party of the companion conversation (the file is in it)
    const own = await api(`/api/chat/attachments/${file.id}`, { token: bob });
    assert.equal(own.status, 200, 'the sender');
    assert.equal(own.headers.get('content-type'), 'application/pdf');
    assert.match(await own.text(), /private words, public file/);
    assert.match(own.headers.get('content-disposition') || '', /itinerary\.pdf/, 'a party is given the name the sender chose');
    for (const [who, token] of [['eve (not a party)', eve], ['alice (an organizer who is not a party)', alice]]) {
      const res = await api(`/api/chat/attachments/${file.id}`, { token });
      assert.equal(res.status, 404, who);
      assert.deepEqual(await res.json(), goneBody, `${who}: the same answer as a file that does not exist`);
    }
    show(t, 'D-6 amended, non-party', `GET /api/chat/attachments/${file.id} as eve (not a party)`, { status: 404, body: goneBody });
    // no session: the route's own guard answers, as for every member route
    const anonymous = await api(`/api/chat/attachments/${file.id}`);
    assert.equal(anonymous.status, 401);
    show(t, 'D-6 amended, no session', `GET /api/chat/attachments/${file.id} with no session`, { status: 401 });
    assert.ok(!JSON.stringify((await get(eve, '/api/chat/messages?limit=50')).body).includes(file.id));
    // the second party of a conversation reads its file too
    const form2 = new FormData();
    form2.append('file', new Blob(['%PDF-1.4 for eve and bob'], { type: 'application/pdf' }), 'for-eve.pdf');
    const second = await (await api('/api/chat/attachments', { method: 'POST', token: bob, body: form2 })).json();
    assert.equal((await send(bob, c2.id, 'PRIVATE-WITH-EVE-FILE', { attachments: [second.id] })).status, 201);
    for (const [who, token, want] of [['bob', bob, 200], ['eve (the other party)', eve, 200], ['alice (organizer, not a party)', alice, 404]]) {
      assert.equal((await api(`/api/chat/attachments/${second.id}`, { token })).status, want, who);
    }
    // the uploader's own UNCLAIMED upload stays the uploader's
    const form = new FormData();
    form.append('file', new Blob(['%PDF-1.4 unclaimed'], { type: 'application/pdf' }), 'draft.pdf');
    const unclaimed = await (await api('/api/chat/attachments', { method: 'POST', token: bob, body: form })).json();
    assert.equal((await api(`/api/chat/attachments/${unclaimed.id}`, { token: bob })).status, 200);
    assert.equal((await api(`/api/chat/attachments/${unclaimed.id}`, { token: eve })).status, 404);
    // the relay's media route (S4b): serves a private file only for the pending turn of a conversation WITH the companion (c1, which holds `file`);
    // the file of a conversation without it (c2, `second`) is never served to the relay
    const origin = new URL((await api('/')).url).origin;
    const media = (id) => fetch(`${origin}/api/internal/control-plane/chat/media/${id}`, { headers: { 'x-api-key': EXCHANGE_KEY, 'x-control-plane-trip-id': TRIP_ID } });
    assert.equal((await media(second.id)).status, 404, 'no companion in that conversation');
    assert.equal((await media(file.id)).status, 200, 'the companion\'s own conversation, its pending turn (S4b)');
  });

  test('the relay\'s /pending never serves a conversation without the companion, nor a private file, nor an unresolvable row (S3 keeps S1\'s walls)', async () => {
    const db = sqlite();
    let noBotPending, stray;
    try {
      // what a bad writer might leave behind: addressed, pending, even marked for everyone, in a conversation with no companion
      noBotPending = seedRow(db, { author: 'bob', text: 'PRIVATE-ADDRESSED-PENDING', conversation: c2.id, audience: 'all', addressed: 1, state: 'pending' });
      stray = seedRow(db, { author: 'bob', text: 'PRIVATE-STRAY', conversation: 99999, audience: 'all', addressed: 1, state: 'pending' });
    } finally { db.close(); }
    const page = await pending();
    assert.equal(page.status, 200);
    assert.ok(page.messages.some((m) => m.text === 'ROOM-HELLO from eve'), 'the room is served');
    assert.ok(page.messages.some((m) => m.text === 'PRIVATE-BOB-COMPANION-SECRET'), 'a conversation WITH the companion is');
    for (const secret of ['PRIVATE-BOB-EVE-SECRET', 'PRIVATE-ADDRESSED-PENDING', 'PRIVATE-STRAY']) assert.ok(!page.text.includes(secret), secret);
    // S4b: the file of the conversation WITH the companion is described for its pending turn (and only there); no other conversation's file is
    const withFile = page.messages.filter((m) => m.attachments);
    assert.ok(withFile.every((m) => m.conversation_id === c1.id), 'only the companion conversation\'s row describes a file');
    assert.deepEqual(withFile.flatMap((m) => m.attachments.map((a) => a.id)), [file.id]);
    assert.ok(!page.messages.some((m) => m.seq === noBotPending || m.seq === stray));
    const check = sqlite();
    try { assert.equal(check.prepare('SELECT relay_state FROM chat_messages WHERE seq = ?').get(noBotPending).relay_state, 'pending', 'and nothing touched it'); } finally { check.close(); }
  });
});

describe('web_chat_private ON: the relay\'s other routes and the location', () => {
  let bob, c1, noBot, privateSeq;
  before(async () => {
    await boot(ON);
    bob = await login('bob');
    c1 = (await open(bob, [], true)).body;
    noBot = (await open(bob, ['eve'])).body;
    privateSeq = (await send(bob, noBot.id, 'PRIVATE-FOR-RELAY-ROUTES', { addressed: true })).body.seq;
  });
  after(() => stopTestServer());

  test('/ack, /state and the companion\'s reply_to_seq answer 404 for a private row of a conversation WITHOUT the companion, which stays as it was', async (t) => {
    const origin = new URL((await api('/')).url).origin;
    const headers = { 'x-api-key': EXCHANGE_KEY, 'x-control-plane-trip-id': TRIP_ID, 'Content-Type': 'application/json' };
    const post = async (path, body) => { const res = await fetch(`${origin}/api/internal/control-plane/chat${path}`, { method: 'POST', headers, body: JSON.stringify({ tripId: TRIP_ID, ...body }) }); return { status: res.status, body: await res.json().catch(() => null) }; };
    const ack = await post('/ack', { seq: privateSeq });
    const state = await post('/state', { seq: privateSeq, relay_state: 'delivered' });
    const reply = await post('/messages', { text: 'companion answer', request_id: 'req-private-1', reply_to_seq: privateSeq });
    assert.deepEqual([ack.status, state.status], [404, 404]);
    // Was 404 reply_to_not_found (S1's pin). Since the boundary review of 2026-12-26 (F2) a reply that names a private row with no conversation
    // is always refused: the relay posts an answer to the room when the site says it does not know the target.
    assert.deepEqual([reply.status, reply.body], [409, { error: 'conversation_refused' }]);
    const claimed = await post('/messages', { text: 'companion answer', request_id: 'req-private-2', reply_to_seq: privateSeq, conversation_id: noBot.id });
    assert.deepEqual([claimed.status, claimed.body], [409, { error: 'conversation_refused' }], 'and a reply that names the conversation is refused outright');
    show(t, 'relay /ack on a private row of a conversation without the companion', `POST /api/internal/control-plane/chat/ack {"seq":${privateSeq}}`, ack.body);
    const db = sqlite();
    try {
      assert.equal(db.prepare('SELECT relay_state FROM chat_messages WHERE seq = ?').get(privateSeq).relay_state, 'local');
      assert.equal(db.prepare("SELECT count(*) n FROM chat_messages WHERE author_kind = 'companion'").get().n, 0, 'nothing was written to the room');
    } finally { db.close(); }
  });

  test('a private message carries no location: 400, and nothing is stored', async () => {
    const fix = { lat: 48.1, lng: 7.3, accuracy_m: 20, taken_at: new Date().toISOString() };
    const res = await send(bob, c1.id, 'PRIVATE-WITH-LOCATION', { addressed: true, location: fix });
    assert.deepEqual({ status: res.status, body: res.body }, { status: 400, body: { error: 'invalid_location' } });
    const db = sqlite();
    try {
      assert.equal(db.prepare("SELECT count(*) n FROM chat_messages WHERE text = 'PRIVATE-WITH-LOCATION'").get().n, 0);
      assert.equal(db.prepare('SELECT count(*) n FROM chat_locations').get().n, 0);
    } finally { db.close(); }
    const room = await send(bob, null, 'ROOM-WITH-LOCATION', { addressed: true, location: fix });
    assert.equal(room.status, 201, 'the room\'s own rule is unchanged');
  });
});

describe('web_chat_private ON: a photo sent privately does not reach the shared album by itself (D-6 as amended 2026-12-23)', () => {
  const sharp = createRequire(new URL('../server/x.js', import.meta.url))('sharp');
  let bob, eve, c2;
  async function photo(color) {
    const bytes = await sharp({ create: { width: 32, height: 32, channels: 3, background: color } }).jpeg().toBuffer();
    const form = new FormData();
    form.append('file', new Blob([bytes], { type: 'image/jpeg' }), 'p.jpg');
    const res = await api('/api/chat/attachments', { method: 'POST', token: bob, body: form });
    assert.equal(res.status, 201);
    return (await res.json()).id;
  }
  before(async () => {
    const port = await freePort();
    await startTestServer({ PORT: port, PLACE_LOOKUP: 'off', CONTROL_PLANE_EXCHANGE_KEY: EXCHANGE_KEY, CONTROL_PLANE_IDENTITY_FILE: manifest }, { features: { ...ON, chat_photos_to_album: true } });
    [bob, eve] = [await login('bob'), await login('eve')];
    c2 = (await open(bob, ['eve'])).body;
  });
  after(() => stopTestServer());

  test('a photo sent with private words stays in the conversation (no album row, no words anywhere in the album); the same send in the room reaches the album with its caption (the control)', async () => {
    const privateSent = await send(bob, c2.id, 'PRIVATE-CAPTION-WORDS', { addressed: false, attachments: [await photo('#cc3300')] });
    assert.equal(privateSent.status, 201);
    const roomSent = await send(bob, null, 'ROOM-CAPTION-WORDS', { addressed: false, attachments: [await photo('#0033cc')] });
    assert.equal(roomSent.status, 201);
    let rows = [];
    for (let i = 0; i < 40 && rows.length < 1; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const db = sqlite();
      try { rows = db.prepare("SELECT caption, source_ref FROM photos WHERE source = 'chat' ORDER BY uploaded_at").all(); } finally { db.close(); }
    }
    await new Promise((resolve) => setTimeout(resolve, 400)); // a late private add would have landed by now
    const db = sqlite();
    try { rows = db.prepare("SELECT caption, source_ref FROM photos WHERE source = 'chat' ORDER BY uploaded_at").all(); } finally { db.close(); }
    assert.deepEqual(rows.map((r) => r.caption), ['ROOM-CAPTION-WORDS'], 'only the room\'s photo reached the album');
    const album = JSON.stringify((await get(eve, '/api/photos')).body);
    assert.ok(!album.includes('PRIVATE-CAPTION-WORDS'), 'the album every member reads carries none of the private words');
    assert.equal(privateSent.body.attachments.length, 1);
    assert.ok(!('shared' in privateSent.body.attachments[0]), 'and its descriptor does not say it was shared');
  });
});

describe('web_chat_private ON: replies (AC-21)', () => {
  let alice, bob, eve, c1, c2, roomOriginal, privateOriginal;
  before(async () => {
    await boot(ON);
    [alice, bob, eve] = [await login('alice'), await login('bob'), await login('eve')];
    c1 = (await open(bob, [], true)).body;
    c2 = (await open(bob, ['eve'])).body;
    roomOriginal = (await send(eve, null, 'ROOM-ORIGINAL')).body;
    privateOriginal = (await send(bob, c2.id, 'PRIVATE-ORIGINAL line one\nline two')).body;
  });
  after(() => stopTestServer());

  test('a reply to a private message must be in the same conversation: anywhere wider is refused, and nothing is stored', async (t) => {
    const inRoom = await send(eve, null, 'REPLY-INTO-ROOM', { reply_to_seq: privateOriginal.seq });
    assert.deepEqual({ status: inRoom.status, body: inRoom.body }, { status: 400, body: { error: 'reply_audience_wider' } });
    const elsewhere = await send(bob, c1.id, 'REPLY-INTO-OTHER-CONVERSATION', { reply_to_seq: privateOriginal.seq });
    assert.deepEqual({ status: elsewhere.status, body: elsewhere.body }, { status: 400, body: { error: 'reply_audience_wider' } });
    show(t, 'AC-21 reply into the room', `POST /api/chat/messages {"reply_to_seq":${privateOriginal.seq}} (no conversation) as eve`, inRoom.body);
    const db = sqlite();
    try { assert.equal(db.prepare("SELECT count(*) n FROM chat_messages WHERE text LIKE 'REPLY-INTO-%'").get().n, 0); } finally { db.close(); }
    const ok = await send(eve, c2.id, 'REPLY-IN-CONVERSATION', { reply_to_seq: privateOriginal.seq });
    assert.equal(ok.status, 201);
    assert.deepEqual(ok.body.reply_to, { seq: privateOriginal.seq, author_kind: 'member', author: 'bob', text: 'PRIVATE-ORIGINAL line one' });
    assert.equal(ok.body.conversation_id, c2.id);
    // the quote goes to the parties and nowhere else
    const bobs = await get(bob, '/api/chat/messages?limit=50');
    assert.equal(bobs.body.messages.find((m) => m.seq === ok.body.seq).reply_to.text, 'PRIVATE-ORIGINAL line one');
    const aliceText = JSON.stringify((await get(alice, '/api/chat/messages?limit=50')).body) + JSON.stringify((await get(alice, '/api/chat/changes?after=0')).body);
    assert.ok(!aliceText.includes('PRIVATE-ORIGINAL') && !aliceText.includes('REPLY-IN-CONVERSATION'));
  });

  test('a non-party cannot reply to a private message, and is told what she is told about a message that does not exist', async (t) => {
    const intruder = await send(alice, null, 'ALICE-REPLY', { reply_to_seq: privateOriginal.seq });
    const nowhere = await send(alice, null, 'ALICE-REPLY-2', { reply_to_seq: 987654 });
    assert.deepEqual({ status: intruder.status, body: intruder.body }, { status: nowhere.status, body: nowhere.body });
    assert.deepEqual(intruder.body, { error: 'invalid_reply_to' });
    show(t, 'AC-21 non-party reply', `POST /api/chat/messages {"reply_to_seq":${privateOriginal.seq}} as alice (organizer, not a party)`, intruder.body);
  });

  test('inside a conversation a member may reply to a room message: the reply is narrower than its original, and the quote is served to its parties', async () => {
    const reply = await send(bob, c2.id, 'PRIVATE-REPLY-TO-ROOM', { reply_to_seq: roomOriginal.seq });
    assert.equal(reply.status, 201);
    assert.equal(reply.body.reply_to.text, 'ROOM-ORIGINAL');
  });

  test('belt: a room row (or another conversation\'s row) that points at a private original is served WITHOUT a quote, to a party too; the relay is never given one', async (t) => {
    const db = sqlite();
    let sneaky, crossed, addressed;
    try {
      sneaky = seedRow(db, { author: 'bob', text: 'ROOM-ROW-POINTING-AT-PRIVATE', audience: 'all', replyTo: privateOriginal.seq });
      crossed = seedRow(db, { author: 'bob', text: 'OTHER-CONVERSATION-POINTING', conversation: c1.id, replyTo: privateOriginal.seq });
      addressed = seedRow(db, { author: 'bob', text: 'PENDING-POINTING-AT-PRIVATE', audience: 'all', addressed: 1, state: 'pending', replyTo: privateOriginal.seq });
    } finally { db.close(); }
    const served = (await get(bob, '/api/chat/messages?limit=50')).body.messages;
    for (const seq of [sneaky, crossed]) assert.ok(!('reply_to' in served.find((m) => m.seq === seq)), `row ${seq}: no quote of a private message into another audience`);
    const row = (await pending()).messages.find((m) => m.seq === addressed);
    assert.ok(row, 'the room row is on the pending page');
    assert.ok(!('reply_to' in row), 'no quote key at all');
    assert.ok(!JSON.stringify(row).includes('PRIVATE-ORIGINAL'));
    show(t, 'AC-21 /pending', `GET /api/internal/control-plane/chat/pending?after=0 (row ${addressed} points at private ${privateOriginal.seq})`, row);
  });
});

describe('web_chat_private ON: a row that cannot be resolved is for its author only (AC-4)', () => {
  let alice, bob, eve, c2, ids;
  before(async () => {
    await boot(ON);
    [alice, bob, eve] = [await login('alice'), await login('bob'), await login('eve')];
    c2 = (await open(bob, ['eve'])).body;
    const db = sqlite();
    try {
      const empty = seedConversation(db, []); // a conversation with no parties
      ids = {
        dangling: seedRow(db, { author: 'bob', text: 'BAD-DANGLING', conversation: 424242 }),
        noParties: seedRow(db, { author: 'bob', text: 'BAD-NO-PARTIES', conversation: empty }),
        notAnId: seedRow(db, { author: 'bob', text: 'BAD-NOT-AN-ID', conversation: 'abc' }),
        evesDangling: seedRow(db, { author: 'eve', text: 'BAD-EVES-DANGLING', conversation: 424242 }),
        companion: seedRow(db, { kind: 'companion', author: null, text: 'BAD-COMPANION-DANGLING', conversation: 424242 }),
        // marked for everyone, but with a conversation: the conversation decides, never the audience
        wideButPrivate: seedRow(db, { author: 'bob', text: 'PRIVATE-BUT-MARKED-ALL', conversation: c2.id, audience: 'all' }),
        organizersAudience: seedRow(db, { author: 'bob', text: 'PRIVATE-ORGANIZERS-AUDIENCE', conversation: c2.id, audience: 'organizers' }),
      };
    } finally { db.close(); }
  });
  after(() => stopTestServer());

  test('the author reads her own unresolvable row; nobody else does, the organizer and the other members included', async (t) => {
    const bobs = texts(await get(bob, '/api/chat/messages?limit=50'));
    for (const text of ['BAD-DANGLING', 'BAD-NO-PARTIES', 'BAD-NOT-AN-ID']) assert.ok(bobs.includes(text), `the author reads ${text}`);
    assert.ok(!bobs.includes('BAD-EVES-DANGLING'), 'and only her own');
    for (const [who, token] of [['eve', eve], ['alice (organizer)', alice]]) {
      for (const path of ['/api/chat/messages?limit=50', '/api/chat/changes?after=0']) {
        const text = JSON.stringify((await get(token, path)).body);
        for (const bad of ['BAD-DANGLING', 'BAD-NO-PARTIES', 'BAD-NOT-AN-ID', 'BAD-COMPANION-DANGLING']) assert.ok(!text.includes(bad), `${who} ${path} ${bad}`);
      }
    }
    assert.ok(!texts(await get(alice, '/api/chat/messages?limit=50')).includes('BAD-EVES-DANGLING'));
    const evesOwn = texts(await get(eve, '/api/chat/messages?limit=50'));
    assert.ok(evesOwn.includes('BAD-EVES-DANGLING'));
    show(t, 'AC-4 author only', 'GET /api/chat/messages?limit=50 as bob: texts', bobs);
    assert.ok(!(await pending()).text.includes('BAD-'), 'and none of them reaches the relay');
  });

  test('a conversation id decides who reads a row; an audience of "all" on it widens nothing, and an organizer\'s shortcut reaches none of it', async () => {
    for (const [token, who] of [[bob, 'bob'], [eve, 'eve']]) {
      const seen = texts(await get(token, '/api/chat/messages?limit=50'));
      assert.ok(seen.includes('PRIVATE-BUT-MARKED-ALL') && seen.includes('PRIVATE-ORGANIZERS-AUDIENCE'), `${who} is a party`);
    }
    const aliceText = JSON.stringify((await get(alice, '/api/chat/messages?limit=50')).body);
    assert.ok(!aliceText.includes('PRIVATE-BUT-MARKED-ALL') && !aliceText.includes('PRIVATE-ORGANIZERS-AUDIENCE'));
    assert.ok(ids.wideButPrivate && ids.organizersAudience);
  });
});

describe('web_chat_private ON: the live stream and the counts (AC-6)', () => {
  let alice, bob, c1;
  before(async () => {
    await boot(ON);
    [alice, bob] = [await login('alice'), await login('bob')];
    c1 = (await open(bob, [], true)).body;
  });
  after(() => stopTestServer());

  async function stream(token) {
    const origin = new URL((await api('/')).url).origin;
    const controller = new AbortController();
    const response = await fetch(`${origin}/api/events`, { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    let buffer = '';
    async function next() {
      const timer = setTimeout(() => controller.abort(), 3000);
      try {
        while (!buffer.includes('\n\n')) {
          const { value, done } = await reader.read();
          assert.ok(!done, 'the stream stays open');
          buffer += new TextDecoder().decode(value);
        }
        const end = buffer.indexOf('\n\n');
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        return frame;
      } finally { clearTimeout(timer); }
    }
    return { next, close: () => controller.abort() };
  }

  test('a non-party\'s stream carries the same bare revision for a private message as for any message of the room, and her unread does not move', async (t) => {
    const watcher = await stream(alice);
    try {
      assert.match(await watcher.next(), /event: ready/);
      const unreadBefore = (await get(alice, '/api/chat/changes?after=0')).body.unread;
      await send(bob, null, 'ROOM-SECRET-TEXT-1');
      const ordinary = await watcher.next();
      await send(bob, c1.id, 'PRIVATE-STREAM-SECRET');
      const privateFrame = await watcher.next();
      show(t, 'AC-6 stream, room message', 'GET /api/events as alice (organizer, not a party)', ordinary);
      show(t, 'AC-6 stream, private message', 'GET /api/events as alice (organizer, not a party)', privateFrame);
      const shape = (frame) => {
        const [eventLine, dataLine] = frame.split('\n');
        assert.equal(eventLine, 'event: change');
        const data = JSON.parse(dataLine.slice('data: '.length));
        assert.deepEqual(Object.keys(data), ['revisions']);
        assert.deepEqual(Object.keys(data.revisions), ['chat'], 'the room\'s one revision counter and nothing else');
        assert.ok(Number.isInteger(data.revisions.chat));
        return data.revisions.chat;
      };
      await send(bob, null, 'ROOM-SECRET-TEXT-2');
      const ordinaryAgain = await watcher.next();
      const [a, b, c] = [shape(ordinary), shape(privateFrame), shape(ordinaryAgain)];
      assert.equal(b - a, c - b, 'a private message moves the room\'s revision exactly as far as an ordinary one does (a counter of writes, nothing more)');
      assert.ok(!ordinary.includes('SECRET') && !privateFrame.includes('SECRET') && !ordinaryAgain.includes('SECRET'));
      assert.equal((await get(alice, '/api/chat/changes?after=0')).body.unread, unreadBefore + 2, 'only the room\'s two messages are counted for her');
    } finally { watcher.close(); }
  });

  test('opening a conversation is not on the stream at all: only a message is', async () => {
    const watcher = await stream(alice);
    try {
      assert.match(await watcher.next(), /event: ready/);
      assert.equal((await open(bob, ['eve'])).status, 201);
      const racing = Promise.race([watcher.next().then(() => 'frame'), new Promise((resolve) => setTimeout(() => resolve('quiet'), 900))]);
      assert.equal(await racing, 'quiet');
    } finally { watcher.close(); }
  });
});

describe('web_chat_private ON: a person removed from the trip (AC-13)', () => {
  let alice, bob, eve, c2;
  before(async () => {
    await boot(ON);
    [alice, bob, eve] = [await login('alice'), await login('bob'), await login('eve')];
    c2 = (await open(bob, ['eve'])).body;
    await send(bob, c2.id, 'PRIVATE-BEFORE-REMOVAL from bob');
    await send(eve, c2.id, 'PRIVATE-EVES-WORDS');
  });
  after(() => stopTestServer());

  test('she reads nothing of it any more, even with the session she had; he still reads all of it, her words in place', async (t) => {
    const removed = await call('DELETE', '/api/agent/participants/eve', { apiKey: AGENT_KEY });
    assert.equal(removed.status, 200);
    const eves = await get(eve, '/api/chat/messages?limit=50'); // her old token still works for the room: removal does not revoke a session
    assert.equal(eves.status, 200);
    for (const path of ['/api/chat/messages?limit=50', '/api/chat/changes?after=0']) {
      const text = JSON.stringify((await get(eve, path)).body);
      assert.ok(!text.includes('PRIVATE-'), `${path}: nothing private, her own words included`);
    }
    const page = await get(eve, `/api/chat/conversations/${c2.id}/messages`);
    assert.deepEqual({ status: page.status, body: page.body }, { status: 404, body: { error: 'not_found' } });
    assert.deepEqual((await get(eve, '/api/chat/conversations')).body.conversations, []);
    const sent = await send(eve, c2.id, 'PRIVATE-AFTER-REMOVAL');
    assert.equal(sent.status, 404);
    const file = await open(eve, ['bob']);
    assert.equal(file.status, 403, 'and she can open nothing');
    show(t, 'AC-13 removed', `GET /api/chat/conversations/${c2.id}/messages with eve\'s session from before her removal`, page.body);
    const bobs = await get(bob, `/api/chat/conversations/${c2.id}/messages`);
    assert.equal(bobs.status, 200);
    assert.deepEqual(texts(bobs).filter((x) => x.startsWith('PRIVATE-')), ['PRIVATE-BEFORE-REMOVAL from bob', 'PRIVATE-EVES-WORDS']);
    assert.deepEqual(bobs.body.messages.map((m) => m.author), ['bob', 'eve'], 'her messages stay, in place');
    assert.ok(bobs.body.messages.every((m) => m.parties.some((p) => p.username === 'eve')), 'and she is still named among the parties');
    assert.equal((await send(bob, c2.id, 'PRIVATE-STILL-OPEN')).status, 201);
    assert.equal((await open(bob, ['eve'])).status, 400, 'a conversation with somebody who has left is not opened again');
    assert.ok(alice);
  });
});

describe('web_chat_private ON: what an organizer who is not a party is served (AC-17)', () => {
  let alice, bob, eve, c1, c2;
  before(async () => {
    await boot(ON);
    [alice, bob, eve] = [await login('alice'), await login('bob'), await login('eve')];
    c1 = (await open(bob, [], true)).body;
    c2 = (await open(bob, ['eve'])).body;
    await send(bob, c1.id, 'ORGANIZER-MUST-NOT-READ-THIS');
    await send(eve, c2.id, 'NOR-THIS-ONE', { reply_to_seq: (await send(bob, c2.id, 'FIRST-OF-C2')).body.seq });
    const form = new FormData();
    form.append('file', new Blob(['%PDF-1.4 x'], { type: 'application/pdf' }), 'secret-name.pdf');
    const up = await (await api('/api/chat/attachments', { method: 'POST', token: bob, body: form })).json();
    await send(bob, c1.id, 'WITH-FILE', { attachments: [up.id] });
  });
  after(() => stopTestServer());

  test('for each conversation: its parties, its start and its last use, and nothing else', async (t) => {
    const res = await get(alice, '/api/chat/organizer/conversations');
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.body), ['conversations']);
    assert.deepEqual(res.body.conversations.map((c) => c.id).sort(), [c1.id, c2.id].sort());
    for (const c of res.body.conversations) {
      assert.deepEqual(Object.keys(c).sort(), ['id', 'last_used_at', 'parties', 'started_at', 'with_bot']);
      for (const p of c.parties) assert.deepEqual(Object.keys(p).sort(), ['name', 'name_en', 'username']);
      assert.ok(Date.parse(c.started_at) <= Date.parse(c.last_used_at));
    }
    const text = JSON.stringify(res.body);
    for (const forbidden of ['ORGANIZER-MUST', 'NOR-THIS', 'FIRST-OF-C2', 'WITH-FILE', 'secret-name', 'reply_to', '"text"', 'filename', 'attachments', 'count']) assert.ok(!text.includes(forbidden), forbidden);
    const companion = res.body.conversations.find((c) => c.id === c1.id);
    assert.deepEqual({ with_bot: companion.with_bot, parties: companion.parties.map((p) => p.username) }, { with_bot: true, parties: ['bob'] });
    show(t, 'AC-17 organizer, not a party', 'GET /api/chat/organizer/conversations as alice', res.body);
  });

  test('a member who is not an organizer is served nothing (not a list, not a count); the agent key and no session are refused', async (t) => {
    for (const [who, token] of [['eve (a party of one of them)', eve], ['bob', bob]]) {
      const res = await get(token, '/api/chat/organizer/conversations');
      assert.deepEqual({ status: res.status, body: res.body }, { status: 403, body: { error: 'organizer_only' } }, who);
    }
    show(t, 'AC-17 member', 'GET /api/chat/organizer/conversations as eve (member)', (await get(eve, '/api/chat/organizer/conversations')).body);
    assert.equal((await get(undefined, '/api/chat/organizer/conversations')).status, 401);
    show(t, 'AC-17 no session', 'GET /api/chat/organizer/conversations (no token)', (await get(undefined, '/api/chat/organizer/conversations')).body);
    assert.equal((await call('GET', '/api/chat/organizer/conversations', { apiKey: AGENT_KEY })).status, 403);
  });

  test('the existing organizer list does not carry a private message (unanswered questions, previews)', async () => {
    const db = sqlite();
    try {
      // an addressed private question nobody answered, written the way a later slice would
      seedRow(db, { author: 'bob', text: 'PRIVATE-UNANSWERED-QUESTION', conversation: c1.id, audience: 'all', addressed: 1, state: 'unanswered' });
    } finally { db.close(); }
    const res = await get(alice, '/api/chat/organizer');
    assert.equal(res.status, 200);
    assert.ok(!JSON.stringify(res.body).includes('PRIVATE-UNANSWERED-QUESTION'));
  });
});

describe('web_chat_private OFF or unknown (AC-1)', () => {
  for (const [label, features] of [['unset', { web_chat: true }], ['the string "true"', { web_chat: true, web_chat_private: 'true' }], ['false', { web_chat: true, web_chat_private: false }]]) {
    describe(label, () => {
      let alice, bob, eve, conversation, privateSeq, fileId;
      before(async () => {
        await boot(features);
        [alice, bob, eve] = [await login('alice'), await login('bob'), await login('eve')];
        const db = sqlite();
        try {
          conversation = seedConversation(db, ['bob', 'eve']);
          privateSeq = seedRow(db, { author: 'bob', text: 'PRIVATE-WHILE-OFF', conversation });
          seedRow(db, { author: 'bob', text: 'BAD-ROW-WHILE-OFF', conversation: 777 });
          seedRow(db, { author: 'bob', text: 'ROOM-WHILE-OFF', audience: 'all' });
          fileId = 'f'.repeat(32);
          db.prepare("INSERT INTO chat_attachments (id, message_seq, filename, mime, size, created_at, owner) VALUES (?, ?, 'x.pdf', 'application/pdf', 1, 'now', 'bob')").run(fileId, privateSeq);
        } finally { db.close(); }
      });
      after(() => stopTestServer());

      test('every private route answers 404, for a party, a member, an organizer; a send naming a conversation is 404 and stores nothing', async (t) => {
        for (const [who, token] of [['bob (a party)', bob], ['eve', eve], ['alice (organizer)', alice]]) {
          for (const [method, path, body] of [
            ['GET', '/api/chat/conversations'], ['POST', '/api/chat/conversations', { parties: ['eve'] }], ['GET', `/api/chat/conversations/${conversation}/messages`],
            ['GET', '/api/chat/organizer/conversations'],
          ]) {
            const res = await call(method, path, { token, body });
            assert.deepEqual({ status: res.status, body: res.body }, { status: 404, body: { error: 'not_found' } }, `${who} ${method} ${path}`);
          }
          const sent = await send(token, conversation, 'SENT-WHILE-OFF');
          assert.deepEqual({ status: sent.status, body: sent.body }, { status: 404, body: { error: 'not_found' } }, who);
          assert.notEqual(sent.body.error, 'feature_off', 'the browser reads feature_off as the whole chat being gone');
        }
        show(t, 'AC-1 off', `GET /api/chat/conversations as bob (${label})`, (await get(bob, '/api/chat/conversations')).body);
        const db = sqlite();
        try { assert.equal(db.prepare("SELECT count(*) n FROM chat_messages WHERE text = 'SENT-WHILE-OFF'").get().n, 0); } finally { db.close(); }
      });

      test('no chat route serves a private row, to anybody, its author included; the room works as it did', async () => {
        for (const [who, token] of [['bob (author)', bob], ['eve', eve], ['alice (organizer)', alice]]) {
          for (const path of ['/api/chat/messages?limit=50', '/api/chat/changes?after=0']) {
            const page = await get(token, path);
            assert.equal(page.status, 200);
            const text = JSON.stringify(page.body);
            assert.ok(!text.includes('PRIVATE-WHILE-OFF') && !text.includes('BAD-ROW-WHILE-OFF'), `${who} ${path}`);
            assert.ok(texts(page).includes('ROOM-WHILE-OFF'), `${who} ${path}: the room is served`);
            assert.ok(!text.includes('x.pdf') && !text.includes(fileId));
          }
          assert.equal((await api(`/api/chat/attachments/${fileId}`, { token })).status, 404, `${who}: no file of a private message`);
        }
        // counts: only the room's row
        assert.equal((await get(eve, '/api/chat/changes?after=0')).body.unread, 1);
        assert.equal((await send(bob, null, 'PLAIN-ROOM-SEND-WHILE-OFF')).status, 201);
      });
    });
  }
});

describe('the schema step', () => {
  test('a chat database at version 7 gains the conversation tables and a nullable conversation_id as version 8; its rows are the room, old inserts still work', () => {
    const { createSchema, CHAT_MIGRATIONS } = require('../server/trip-chat.js');
    const db = new Database(':memory:');
    try {
      createSchema(db, { migrations: CHAT_MIGRATIONS.filter((m) => m.version <= 7) });
      assert.deepEqual(db.prepare('SELECT version FROM chat_schema_version').all(), [{ version: 7 }]);
      db.prepare("INSERT INTO chat_messages (author_kind, author, text, audience, created_at) VALUES ('member', 'bob', 'from before', 'all', 'now')").run();
      assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'chat_conversations'").get(), undefined);
      createSchema(db);
      assert.deepEqual(db.prepare('SELECT version FROM chat_schema_version').all(), [{ version: 8 }]);
      assert.equal(db.prepare("SELECT conversation_id FROM chat_messages WHERE text = 'from before'").get().conversation_id, null, 'an old row is the room\'s');
      db.prepare("INSERT INTO chat_messages (author_kind, author, text, audience, created_at) VALUES ('member', 'bob', 'old-style insert', 'all', 'now')").run();
      assert.deepEqual(db.prepare('PRAGMA table_info(chat_conversations)').all().map((c) => c.name), ['id', 'party_key', 'with_bot', 'created_by', 'created_at']);
      assert.deepEqual(db.prepare('PRAGMA table_info(chat_conversation_parties)').all().map((c) => c.name), ['conversation_id', 'username']);
      const key = db.prepare('PRAGMA index_list(chat_conversations)').all().filter((i) => i.unique).length;
      assert.ok(key >= 1, 'party_key is unique');
      createSchema(db);
      assert.deepEqual(db.prepare('SELECT version FROM chat_schema_version').all(), [{ version: 8 }], 'running it again changes nothing');
    } finally { db.close(); }
  });
});
