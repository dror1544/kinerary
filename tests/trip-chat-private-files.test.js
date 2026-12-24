/**
 * trip-chat-private-files.test.js — files and photos in a private conversation, the site's half
 * (docs/specs/sprint-10/x-web-chat-private-conversations.md, slice S4a; owner's amendment of 2026-12-23 to D-6: "on the chat they stay private
 * but they might be uploaded to the trip album which is available to all the trip members", and, asked whether a private photo goes to the album
 * on its own: "only when the sender chooses to share it").
 *
 *   GET  /api/chat/attachments/:id               a private message's file is read by its parties only (the rule the lists use); anyone else is
 *                                                given the answer for a file that does not exist. (The reading side is also pinned, with the
 *                                                rest of the read rule, in trip-chat-private.test.js.)
 *   POST /api/chat/attachments/:id/share-to-album  the AUTHOR of a private message adds one of its photos to the trip album: no caption, the
 *                                                same one hard-linked file a room photo gets, idempotent; nobody else, nothing but a photo
 *
 * The live request/response pairs are printed as diagnostics (the boundary review reads them).
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTestServer, stopTestServer, api, testDataDir } from './helpers/server.js';
import { freePort } from './helpers/port-guard.js';

const require = createRequire(import.meta.url);
const Database = require('../server/node_modules/better-sqlite3');
const sharp = require('../server/node_modules/sharp');
const EXCHANGE_KEY = 'test-private-files-exchange-key';
const TRIP_ID = 'trip_chatprivfiles1';
const AGENT_KEY = 'test-hermes-key';
const identityDir = mkdtempSync(join(tmpdir(), 'chat-private-files-id-'));
const manifest = join(identityDir, 'identity.json');
writeFileSync(manifest, JSON.stringify({ version: 1, tripId: TRIP_ID, owner: { userId: 'user_chatprivfiles1', username: 'alice' } }));
after(() => rmSync(identityDir, { recursive: true, force: true }));

const ON = { web_chat: true, web_chat_private: true, web_chat_reply: true, chat_photos_to_album: true };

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
  await startTestServer({ PORT: port, PLACE_LOOKUP: 'off', CONTROL_PLANE_EXCHANGE_KEY: EXCHANGE_KEY, CONTROL_PLANE_IDENTITY_FILE: manifest }, { features });
}
const call = async (method, path, { token, body, apiKey } = {}) => {
  const res = await api(path, { method, token, body, apiKey });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const get = (token, path) => call('GET', path, { token });
const open = (token, parties, with_bot) => call('POST', '/api/chat/conversations', { token, body: with_bot === undefined ? { parties } : { parties, with_bot } });
const send = (token, conversation_id, text, extra = {}) => call('POST', '/api/chat/messages', { token, body: { text, ...(conversation_id === null ? {} : { conversation_id }), ...extra } });
const show = (t, label, request, response) => t.diagnostic(`${label}  ||  request: ${request}  ||  response: ${JSON.stringify(response)}`);
const share = (token, id, extra = {}) => call('POST', `/api/chat/attachments/${id}/share-to-album`, { token, ...extra });
let colour = 0;
const jpeg = async () => {
  colour += 1;
  return sharp({ create: { width: 32, height: 32, channels: 3, background: { r: (colour * 37) % 256, g: (colour * 91) % 256, b: (colour * 53) % 256 } } }).jpeg().toBuffer();
};
async function upload(token, bytes, name, type) {
  const form = new FormData();
  form.append('file', new Blob([bytes], { type }), name);
  const res = await api('/api/chat/attachments', { method: 'POST', token, body: form });
  assert.equal(res.status, 201);
  return (await res.json()).id;
}
const photoOf = async (token, text, conversation, extra = {}) => {
  const id = await upload(token, await jpeg(), 'holiday.jpg', 'image/jpeg');
  const sent = await send(token, conversation, text, { addressed: false, attachments: [id], ...extra });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  return { id, seq: sent.body.seq };
};
const albumRows = () => { const db = sqlite(); try { return db.prepare("SELECT id, filename, caption, username, source_ref FROM photos WHERE source = 'chat' ORDER BY rowid").all(); } finally { db.close(); } };
const descriptor = (page, seq, id) => page.body.messages.find((m) => m.seq === seq)?.attachments.find((a) => a.id === id);

describe('S4a: a private file is the parties\' alone, and a photo reaches the album only when its sender shares it', () => {
  let alice, bob, eve, c1, c2, one, two, pdf, roomPhoto;
  before(async () => {
    await boot(ON);
    [alice, bob, eve] = [await login('alice'), await login('bob'), await login('eve')];
    c1 = (await open(bob, [], true)).body; // bob and the companion: eve and alice are not parties
    c2 = (await open(bob, ['eve'])).body;  // bob and eve
    one = await photoOf(bob, 'PRIVATE-WORDS-ONE', c1.id);
    two = await photoOf(bob, 'PRIVATE-WORDS-TWO', c2.id);
    const pdfId = await upload(bob, Buffer.from('%PDF-1.4 private paper'), 'paper.pdf', 'application/pdf');
    pdf = { id: pdfId, seq: (await send(bob, c2.id, 'PRIVATE-PDF', { attachments: [pdfId] })).body.seq };
    roomPhoto = await photoOf(bob, 'ROOM-WORDS', null);
    await new Promise((resolve) => setTimeout(resolve, 300));
  });
  after(() => stopTestServer());

  test('nothing private reached the album by itself; the room photo did, with its words (the control)', () => {
    const rows = albumRows();
    assert.deepEqual(rows.map((r) => [r.source_ref, r.caption]), [[`web:${roomPhoto.id}`, 'ROOM-WORDS']]);
  });

  test('a refused share changes nothing: a non-party member, an organizer who is not a party, no session, the agent key, a file that does not exist: the not-found answer (or the route\'s own guard)', async (t) => {
    const nothing = await share(eve, '0'.repeat(32));
    assert.deepEqual({ status: nothing.status, body: nothing.body }, { status: 404, body: { error: 'not_found' } });
    const asEve = await share(eve, one.id);
    assert.deepEqual({ status: asEve.status, body: asEve.body }, { status: nothing.status, body: nothing.body }, 'a member who is no party: the answer for a file that does not exist');
    const asAlice = await share(alice, one.id);
    assert.deepEqual({ status: asAlice.status, body: asAlice.body }, { status: 404, body: { error: 'not_found' } }, 'an organizer who is not a party reads nothing of it, so shares nothing');
    show(t, 'non-party member shares', `POST /api/chat/attachments/${one.id}/share-to-album as eve (not a party)`, asEve.body);
    show(t, 'non-party organizer shares', `POST /api/chat/attachments/${one.id}/share-to-album as alice (organizer, not a party)`, asAlice.body);
    const anonymous = await share(undefined, one.id);
    assert.equal(anonymous.status, 401);
    show(t, 'no session', `POST /api/chat/attachments/${one.id}/share-to-album with no session`, anonymous.body);
    const agent = await share(undefined, one.id, { apiKey: AGENT_KEY });
    assert.equal(agent.status, 403);
    assert.deepEqual(agent.body, { error: 'agent_not_allowed' });
    show(t, 'the agent key', `POST /api/chat/attachments/${one.id}/share-to-album with the agent key`, agent.body);
    show(t, 'non-party organizer reads the file', `GET /api/chat/attachments/${one.id} as alice (organizer, not a party)`, (await get(alice, `/api/chat/attachments/${one.id}`)).body);
    for (const bad of ['nope', '../../etc/passwd', 'F'.repeat(32)]) assert.equal((await share(bob, bad)).status, 404, bad);
    assert.equal((await call('GET', `/api/chat/attachments/${one.id}/share-to-album`, { token: bob })).status, 404, 'only a POST');
    assert.equal(albumRows().length, 1, 'still the room photo alone');
  });

  test('a party who is not the author is refused in words, and nothing is added: she can read it, so no secret is told', async (t) => {
    const asEve = await share(eve, two.id);
    assert.deepEqual({ status: asEve.status, body: asEve.body }, { status: 403, body: { error: 'not_author' } });
    show(t, 'a party who did not send it', `POST /api/chat/attachments/${two.id}/share-to-album as eve (party, not the author)`, asEve.body);
    assert.equal(albumRows().length, 1);
  });

  test('the file route: the sender and the other party read the photo; a non-party member and an organizer who is not a party get the not-found answer', async (t) => {
    const gone = await get(eve, '/api/chat/attachments/' + '0'.repeat(32));
    for (const [who, token, want] of [['bob', bob, 200], ['eve, the other party of c2', eve, 200]]) {
      const res = await api(`/api/chat/attachments/${two.id}`, { token });
      assert.equal(res.status, want, who);
      assert.equal(res.headers.get('content-type'), 'image/jpeg');
    }
    for (const [who, token] of [['eve, not a party of c1', eve], ['alice, organizer not a party of c1', alice]]) {
      const res = await get(token, `/api/chat/attachments/${one.id}`);
      assert.deepEqual({ status: res.status, body: res.body }, { status: gone.status, body: gone.body }, who);
    }
    show(t, 'file, party', `GET /api/chat/attachments/${one.id} as bob (the sender)`, { status: (await api(`/api/chat/attachments/${one.id}`, { token: bob })).status });
    show(t, 'file, non-party', `GET /api/chat/attachments/${one.id} as eve`, (await get(eve, `/api/chat/attachments/${one.id}`)).body);
  });

  test('only a photo: a PDF in a private message is refused', async () => {
    const res = await share(bob, pdf.id);
    assert.deepEqual({ status: res.status, body: res.body }, { status: 409, body: { error: 'not_a_photo' } });
    assert.equal(albumRows().length, 1);
  });

  test('only a private message\'s photo: a room photo is refused, and the room\'s own path is unchanged (it was added when it was sent)', async (t) => {
    const res = await share(bob, roomPhoto.id);
    assert.deepEqual({ status: res.status, body: res.body }, { status: 409, body: { error: 'not_private' } });
    const row = descriptor(await get(eve, '/api/chat/messages?limit=100'), roomPhoto.seq, roomPhoto.id);
    assert.deepEqual(Object.keys(row).sort(), ['filename', 'id', 'mime', 'read', 'size'], 'a room photo\'s descriptor keeps its shape');
    t.diagnostic(`room photo unchanged  ||  request: GET /api/chat/messages as eve; POST share on a room photo as bob  ||  response: ${JSON.stringify({ share: res.body, descriptor: row })}`);
  });

  test('an unclaimed upload has no message to share it from', async () => {
    const loose = await upload(bob, await jpeg(), 'loose.jpg', 'image/jpeg');
    assert.equal((await share(bob, loose)).status, 404);
    assert.equal(albumRows().length, 1);
  });

  test('the sender shares: the album gets the photo under their name with an EMPTY caption, as the same one file as the chat\'s; the parties\' rows say so; the words stay private; idempotent', async (t) => {
    const cursor = (await get(eve, '/api/chat/changes?after=0')).body.cursor;
    const first = await share(bob, two.id);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.deepEqual(first.body, { id: two.id, in_album: true });
    show(t, 'the sender shares', `POST /api/chat/attachments/${two.id}/share-to-album as bob (the author)`, first.body);
    const rows = albumRows();
    assert.equal(rows.length, 2);
    const added = rows.find((r) => r.source_ref === `web:${two.id}`);
    assert.deepEqual({ username: added.username, caption: added.caption }, { username: 'bob', caption: '' }, 'the words stay private: nothing of PRIVATE-WORDS-TWO is a caption');
    const album = await get(eve, '/api/photos');
    assert.ok(!JSON.stringify(album.body).includes('PRIVATE-WORDS'), 'the album every member reads carries none of the private words');
    const listed = album.body.find((p) => p.id === added.id);
    assert.equal(listed.caption, '');
    assert.equal(listed.username, 'bob');
    show(t, 'in the album', 'GET /api/photos as eve', { id: listed.id, username: listed.username, caption: listed.caption, source: listed.source });
    assert.equal((await api(listed.url, { token: eve })).status, 200, 'any member opens it from the album');
    // one file on disk, two names (the room photo's path, server.js linkOrCopyPhoto)
    const chatFile = join(testDataDir(), 'chat-attachments', two.id);
    const albumFile = join(testDataDir(), 'uploads', added.filename);
    assert.equal(statSync(chatFile).ino, statSync(albumFile).ino, 'a hard link, not a copy');
    // the parties' rows show it, and the change reached an open browser (the change feed)
    for (const [who, token] of [['bob', bob], ['eve', eve]]) {
      assert.equal(descriptor(await get(token, '/api/chat/messages?limit=100'), two.seq, two.id).in_album, true, `${who}: the row says it is in the album`);
    }
    const changed = await get(eve, `/api/chat/changes?after=${cursor}`);
    assert.ok(changed.body.changes.some((m) => m.seq === two.seq), 'the message moved: a browser that was open refetches it');
    assert.equal(descriptor(await get(bob, '/api/chat/messages?limit=100'), one.seq, one.id).in_album, undefined, 'the other photo is not marked');
    // idempotent
    const again = await share(bob, two.id);
    assert.deepEqual({ status: again.status, body: again.body }, { status: 200, body: { id: two.id, in_album: true } });
    assert.equal(albumRows().length, 2, 'once');
  });

  test('sharing widens the album, not the chat: a non-party still cannot read the file or the message', async () => {
    const before = new Date().toISOString();
    const shared = await share(bob, one.id);
    assert.equal(shared.status, 200);
    const gone = await get(eve, '/api/chat/attachments/' + '0'.repeat(32));
    const res = await get(eve, `/api/chat/attachments/${one.id}`);
    assert.deepEqual({ status: res.status, body: res.body }, { status: gone.status, body: gone.body });
    assert.ok(!JSON.stringify((await get(eve, '/api/chat/messages?limit=100')).body).includes(one.id), 'her message list does not have it');
    assert.ok(!JSON.stringify((await get(eve, '/api/photos')).body).includes('PRIVATE-WORDS'));
    const added = albumRows().find((r) => r.source_ref === `web:${one.id}`);
    assert.equal(added.caption, '');
    // Boundary review F1: the album photo carries the time of the SHARE, never the private message's send time (which would date the conversation).
    const db = sqlite();
    try {
      const uploadedAt = db.prepare('SELECT uploaded_at FROM photos WHERE id = ?').get(added.id).uploaded_at;
      const sentAt = db.prepare('SELECT created_at FROM chat_messages WHERE seq = ?').get(one.seq).created_at;
      assert.notEqual(uploadedAt, sentAt, 'not the private message\'s time');
      assert.ok(uploadedAt >= before, `the share's time (${uploadedAt} >= ${before})`);
    } finally { db.close(); }
  });

  test('an unknown state closes: a file whose message does not exist is nobody\'s, an organizer\'s neither (boundary review F3)', async () => {
    const id = 'd'.repeat(32);
    const db = sqlite();
    try {
      db.pragma('foreign_keys = OFF');
      db.prepare("INSERT INTO chat_attachments (id, message_seq, filename, mime, size, created_at, owner) VALUES (?, 999999, 'dangling.jpg', 'image/jpeg', 1, 'now', 'bob')").run(id);
    } finally { db.close(); }
    writeFileSync(join(testDataDir(), 'chat-attachments', id), await jpeg()); // real bytes: the answer must come from the rule, not a missing file
    const gone = await get(alice, '/api/chat/attachments/' + '0'.repeat(32));
    for (const [who, token] of [['alice, organizer', alice], ['bob, its uploader', bob], ['eve', eve]]) {
      const res = await get(token, `/api/chat/attachments/${id}`);
      assert.deepEqual({ status: res.status, body: res.body }, { status: gone.status, body: gone.body }, who);
    }
  });

  test('"unshare" is not offered here: the album\'s own delete removes the album\'s name only; the chat keeps its file, and the mark goes with the album photo', async () => {
    const added = albumRows().find((r) => r.source_ref === `web:${two.id}`);
    assert.equal((await call('DELETE', `/api/photos/${added.id}`, { token: bob })).status, 200);
    assert.equal((await api(`/api/chat/attachments/${two.id}`, { token: eve })).status, 200, 'the chat\'s file stays for its parties');
    assert.equal(descriptor(await get(bob, '/api/chat/messages?limit=100'), two.seq, two.id).in_album, undefined, 'the row no longer says it is in the album');
    assert.equal((await share(bob, two.id)).status, 200, 'and it can be shared again');
  });
});

describe('S4a: a file sent to a conversation with the companion is not an empty turn for it', () => {
  const EX = EXCHANGE_KEY;
  const pending = async () => {
    const origin = new URL((await api('/')).url).origin;
    const res = await fetch(`${origin}/api/internal/control-plane/chat/pending?after=0`, { headers: { 'x-api-key': EX, 'x-control-plane-trip-id': TRIP_ID } });
    return { status: res.status, text: await res.text() };
  };
  test('words with a photo: the words are the turn and no file is served; a photo alone is no turn at all', async (t) => {
    await boot(ON);
    try {
      const bob = await login('bob');
      const c = (await open(bob, [], true)).body;
      const withWords = await send(bob, c.id, 'LOOK-AT-THIS-PRIVATE', { attachments: [await upload(bob, await jpeg(), 'a.jpg', 'image/jpeg')] });
      const alone = await call('POST', '/api/chat/messages', { token: bob, body: { conversation_id: c.id, attachments: [await upload(bob, await jpeg(), 'b.jpg', 'image/jpeg')] } });
      assert.equal(withWords.status, 201);
      assert.equal(alone.status, 201);
      assert.equal(withWords.body.relay_state, 'pending');
      assert.equal(alone.body.relay_state, 'local');
      assert.equal(alone.body.addressed, 0);
      const page = await pending();
      assert.equal(page.status, 200);
      const rows = JSON.parse(page.text).messages;
      assert.deepEqual(rows.map((r) => r.text), ['LOOK-AT-THIS-PRIVATE']);
      assert.ok(!page.text.includes('a.jpg') && !page.text.includes('attachments'), 'no file is told to the relay');
      show(t, 'relay /pending, words with a photo and a photo alone', 'GET /api/internal/control-plane/chat/pending?after=0', { texts: rows.map((r) => r.text) });
      // Boundary review F2: a reply in words to the photo alone is a turn, but the photo-alone row is not quoted into it (it is no turn and no context).
      const reply = await send(bob, c.id, 'PRIVATE-REPLY-TO-PHOTO', { reply_to_seq: alone.body.seq });
      assert.equal(reply.status, 201, JSON.stringify(reply.body));
      const after = JSON.parse((await pending()).text).messages.find((r) => r.text === 'PRIVATE-REPLY-TO-PHOTO');
      assert.ok(after, 'the reply is a turn');
      assert.equal(after.reply_to, undefined, 'no quote of a row the relay is never served');
    } finally { stopTestServer(); }
  });
});

describe('S4a: when the album does not take the photo, the sender is told and nothing is marked', () => {
  let bob, alice, c2;
  before(async () => {
    await boot(ON);
    [alice, bob] = [await login('alice'), await login('bob')];
    c2 = (await open(bob, ['eve'])).body;
  });
  after(() => stopTestServer());

  test('automatic saving off (the organizer\'s setting) refuses with its own word; switched on again, the same share works', async (t) => {
    const mine = await photoOf(bob, 'PRIVATE-AUTOSAVE', c2.id);
    assert.equal((await call('PATCH', '/api/settings', { token: alice, body: { group_photo_autosave: false } })).status, 200);
    const refused = await share(bob, mine.id);
    assert.deepEqual({ status: refused.status, body: refused.body }, { status: 409, body: { error: 'not_added_to_album' } });
    show(t, 'the album will not take it', `POST /api/chat/attachments/${mine.id}/share-to-album as bob with automatic photo saving off`, refused.body);
    assert.equal(albumRows().length, 0);
    assert.equal(descriptor(await get(bob, '/api/chat/messages?limit=100'), mine.seq, mine.id).in_album, undefined, 'not marked');
    assert.equal((await call('PATCH', '/api/settings', { token: alice, body: { group_photo_autosave: true } })).status, 200);
    assert.equal((await share(bob, mine.id)).status, 200);
    assert.equal(albumRows().length, 1);
  });

  test('the same image is already in the album (uploaded there directly): refused, not marked, nothing twice', async () => {
    const bytes = await jpeg();
    const form = new FormData();
    form.append('photo', new Blob([bytes], { type: 'image/jpeg' }), 'same.jpg');
    const direct = await api('/api/photos/upload', { method: 'POST', token: bob, body: form });
    assert.equal(direct.status, 200);
    const id = await upload(bob, bytes, 'same.jpg', 'image/jpeg');
    const sent = await send(bob, c2.id, 'PRIVATE-SAME-BYTES', { attachments: [id] });
    const refused = await share(bob, id);
    assert.deepEqual({ status: refused.status, body: refused.body }, { status: 409, body: { error: 'not_added_to_album' } });
    assert.equal(descriptor(await get(bob, '/api/chat/messages?limit=100'), sent.body.seq, id).in_album, undefined);
  });
});

describe('S4a: the switch and the people', () => {
  test('web_chat_private off: the share is the same 404 as every private route, for the author too; nothing is added', async (t) => {
    await boot({ web_chat: true, chat_photos_to_album: true });
    try {
      const bob = await login('bob');
      const id = 'a'.repeat(32);
      const db = sqlite();
      try {
        const key = JSON.stringify(['bob', 'eve']);
        const conversation = Number(db.prepare('INSERT INTO chat_conversations (party_key, with_bot, created_by, created_at) VALUES (?, 0, ?, ?)').run(key, 'bob', new Date().toISOString()).lastInsertRowid);
        for (const username of ['bob', 'eve']) db.prepare('INSERT INTO chat_conversation_parties (conversation_id, username) VALUES (?, ?)').run(conversation, username);
        const seq = Number(db.prepare("INSERT INTO chat_messages (author_kind, author, text, addressed, audience, relay_state, created_at, conversation_id) VALUES ('member', 'bob', 'PRIVATE', 0, 'organizers', 'local', ?, ?)").run(new Date().toISOString(), conversation).lastInsertRowid);
        db.prepare("INSERT INTO chat_attachments (id, message_seq, filename, mime, size, created_at, owner) VALUES (?, ?, 'x.jpg', 'image/jpeg', 1, 'now', 'bob')").run(id, seq);
      } finally { db.close(); }
      const res = await share(bob, id);
      assert.deepEqual({ status: res.status, body: res.body }, { status: 404, body: { error: 'not_found' } });
      assert.equal((await api(`/api/chat/attachments/${id}`, { token: bob })).status, 404);
      show(t, 'switch off, share', `POST /api/chat/attachments/${id}/share-to-album as bob (the author) with web_chat_private off`, res.body);
      show(t, 'switch off, file', `GET /api/chat/attachments/${id} as bob (the author) with web_chat_private off`, { status: 404 });
      assert.equal(albumRows().length, 0);
    } finally { stopTestServer(); }
  });

  test('a sender removed from the trip, with the session they had, shares nothing', async () => {
    await boot(ON);
    try {
      const [bob, eve] = [await login('bob'), await login('eve')];
      const c = (await open(bob, ['eve'])).body;
      const mine = await photoOf(bob, 'PRIVATE-BEFORE-REMOVAL', c.id);
      assert.equal((await call('DELETE', '/api/agent/participants/bob', { apiKey: AGENT_KEY })).status, 200);
      const res = await share(bob, mine.id);
      assert.deepEqual({ status: res.status, body: res.body }, { status: 404, body: { error: 'not_found' } });
      assert.equal(albumRows().length, 0);
      assert.equal((await api(`/api/chat/attachments/${mine.id}`, { token: eve })).status, 200, 'the other party still reads it');
    } finally { stopTestServer(); }
  });
});
