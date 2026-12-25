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
 * S4b (the companion and a private conversation's files, below): `/pending` describes a private turn's files, `/media` serves them, `/ack` names the ones
 * taken in - for the ADDRESSED, still-pending row of a conversation WITH the companion alone, while the switch is on and its author is on the trip.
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

describe('S4b: a file in a conversation WITH the companion reaches the companion the way a room file does, for that turn alone', () => {
  const relay = async (method, path, { body, headers } = {}) => {
    const origin = new URL((await api('/')).url).origin;
    const res = await fetch(`${origin}/api/internal/control-plane/chat${path}`, {
      method, headers: { 'x-api-key': EXCHANGE_KEY, 'x-control-plane-trip-id': TRIP_ID, 'Content-Type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify({ tripId: TRIP_ID, ...body }) }),
    });
    const bytes = Buffer.from(await res.arrayBuffer());
    let json = null; try { json = JSON.parse(bytes.toString('utf8')); } catch { /* binary */ }
    return { status: res.status, type: res.headers.get('content-type'), bytes, body: json, text: bytes.toString('utf8') };
  };
  const pending = async () => { const r = await relay('GET', '/pending?after=0'); return { ...r, messages: r.body?.messages ?? [] }; };
  const media = (id, headers) => relay('GET', `/media/${id}`, { headers });
  const rowsOf = (sql, ...args) => { const db = sqlite(); try { return db.prepare(sql).all(...args); } finally { db.close(); } };

  let alice, bob, eve, solo, withEve, noBot, roomPhoto;
  before(async () => {
    await boot(ON);
    [alice, bob, eve] = [await login('alice'), await login('bob'), await login('eve')];
    solo = (await open(bob, [], true)).body;           // bob and the companion
    withEve = (await open(bob, ['eve'], true)).body;   // bob, eve and the companion
    noBot = (await open(bob, ['eve'])).body;           // bob and eve
  });
  after(() => stopTestServer());

  test('words with a photo: the row is served with the file as a descriptor, and the bytes come from /media for this pending turn; the row is a turn', async (t) => {
    const photo = await upload(bob, await jpeg(), 'lunch.jpg', 'image/jpeg');
    const sent = await send(bob, solo.id, 'PRIVATE-LOOK-AT-THIS', { attachments: [photo] });
    assert.deepEqual([sent.status, sent.body.addressed, sent.body.relay_state], [201, 1, 'pending']);
    const page = await pending();
    const row = page.messages.find((m) => m.seq === sent.body.seq);
    assert.equal(row.conversation_id, solo.id);
    assert.equal(row.sender, 'bob');
    assert.ok(!('author' in row) && !('location' in row), 'still a private row: no author, no location');
    assert.deepEqual(row.attachments, [{ id: photo, filename: 'lunch.jpg', mime: 'image/jpeg', size: row.attachments[0].size }]);
    const got = await media(photo);
    assert.equal(got.status, 200);
    assert.equal(got.type, 'image/jpeg');
    assert.ok(got.bytes.length > 100 && got.bytes[0] === 0xff && got.bytes[1] === 0xd8, 'a JPEG');
    show(t, 'S4b relay /pending then /media, a private turn with a photo', 'GET .../chat/pending?after=0, GET .../chat/media/<id> (exchange key)', { row: { ...row, created_at: 'x' }, media: { status: got.status, type: got.type, bytes: got.bytes.length } });
  });

  test('a private photo goes to the relay without its position, whatever its owner\'s setting; a room photo is unchanged (boundary review of S4b, F4)', async () => {
    // A JPEG with an Exif segment naming coordinates, made here (never committed, hard rule 3), as trip-chat-attachments.test.js makes it.
    const exif = Buffer.concat([Buffer.from('Exif\0\0MM\0*\0\0\0\x08', 'latin1'), Buffer.from('GPSLatitude 48.0794 GPSLongitude 7.3581', 'latin1')]);
    const seg = (marker, body) => Buffer.concat([Buffer.from([0xff, marker]), Buffer.from([(body.length + 2) >> 8, (body.length + 2) & 0xff]), body]);
    const gps = () => Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0')), seg(0xe1, exif), seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])), Buffer.alloc(32, 9), Buffer.from([0xff, 0xd9])]);
    const priv = await upload(bob, gps(), 'where.jpg', 'image/jpeg');
    assert.equal((await send(bob, solo.id, 'PRIVATE-WHERE', { attachments: [priv] })).status, 201);
    const got = await media(priv);
    assert.ok(got.status === 200 || got.status === 404, `served or withheld, never with the position (${got.status})`);
    assert.ok(!got.bytes.includes('GPSLatitude'), 'no position in what the relay gets');
    const room = await upload(bob, gps(), 'room-where.jpg', 'image/jpeg');
    assert.equal((await send(bob, null, 'ROOM-WHERE', { attachments: [room], addressed: true })).status, 201);
    const roomGot = await media(room);
    assert.equal(roomGot.status, 200);
    assert.ok(roomGot.bytes.includes('GPSLatitude'), 'the room path is unchanged: it follows the owner\'s setting (D7, kept as uploaded)');
  });

  test('a photo alone in a companion-only conversation is a turn, as a photo alone is in the room: pending, addressed, served with no words, the file fetchable', async () => {
    const photo = await upload(bob, await jpeg(), 'alone.jpg', 'image/jpeg');
    const alone = await call('POST', '/api/chat/messages', { token: bob, body: { conversation_id: solo.id, attachments: [photo] } });
    assert.deepEqual([alone.status, alone.body.addressed, alone.body.relay_state, alone.body.text], [201, 1, 'pending', '']);
    const row = (await pending()).messages.find((m) => m.seq === alone.body.seq);
    assert.equal(row.text, '');
    assert.equal(row.attachments[0].id, photo);
    assert.equal((await media(photo)).status, 200);
    // the room's own photo alone, the control: addressed and pending, as it always was
    const roomAlone = await call('POST', '/api/chat/messages', { token: bob, body: { attachments: [await upload(bob, await jpeg(), 'room.jpg', 'image/jpeg')] } });
    assert.deepEqual([roomAlone.body.addressed, roomAlone.body.relay_state], [1, 'pending']);
  });

  test('a photo alone with "Ask the companion" off in a conversation with people: no turn, no context, not served, and its file is not fetchable (the room does not fetch it either)', async () => {
    const photo = await upload(bob, await jpeg(), 'quiet.jpg', 'image/jpeg');
    const sent = await call('POST', '/api/chat/messages', { token: bob, body: { conversation_id: withEve.id, addressed: false, attachments: [photo] } });
    assert.deepEqual([sent.status, sent.body.addressed, sent.body.relay_state], [201, 0, 'local']);
    assert.ok(!(await pending()).messages.some((m) => m.seq === sent.body.seq));
    assert.equal((await media(photo)).status, 404);
    // words with a photo, Ask off: the words are context; the photo is not described and not fetchable
    const photo2 = await upload(bob, await jpeg(), 'quiet2.jpg', 'image/jpeg');
    const words = await send(bob, withEve.id, 'PRIVATE-OVERHEARD-WORDS', { addressed: false, attachments: [photo2] });
    const served = (await pending()).messages.find((m) => m.seq === words.body.seq);
    assert.equal(served.text, 'PRIVATE-OVERHEARD-WORDS');
    assert.ok(!('attachments' in served));
    assert.equal((await media(photo2)).status, 404);
  });

  test('a conversation WITHOUT the companion: its files are never described or fetched by the relay, whatever state a bad writer left the row in', async () => {
    const pdf = await upload(bob, Buffer.from('%PDF-1.4 for eve only'), 'eve.pdf', 'application/pdf');
    const sent = await send(bob, noBot.id, 'PRIVATE-FOR-EVE', { attachments: [pdf], addressed: true });
    assert.deepEqual([sent.body.addressed, sent.body.relay_state], [0, 'local']);
    assert.equal((await media(pdf)).status, 404);
    rowsOf('SELECT 1'); // sanity: the read helper works
    const db = sqlite();
    try { db.prepare("UPDATE chat_messages SET addressed = 1, relay_state = 'pending', audience = 'all' WHERE seq = ?").run(sent.body.seq); } finally { db.close(); }
    const page = await pending();
    assert.ok(!page.text.includes('eve.pdf') && !page.text.includes('PRIVATE-FOR-EVE'));
    assert.equal((await media(pdf)).status, 404, 'forced to addressed + pending + audience all: still a conversation with no companion');
  });

  test('after the turn is delivered, the file is not fetched again, and a restart that re-reads the row is not told the file', async () => {
    const photo = await upload(bob, await jpeg(), 'once.jpg', 'image/jpeg');
    const sent = await send(bob, solo.id, 'PRIVATE-ONCE', { attachments: [photo] });
    assert.equal((await media(photo)).status, 200);
    assert.equal((await relay('POST', '/ack', { body: { seq: sent.body.seq, read_attachments: [photo] } })).status, 200);
    assert.equal((await media(photo)).status, 404, 'the relay has no reason to ask again');
    const again = (await pending()).messages.find((m) => m.seq === sent.body.seq);
    assert.equal(again.relay_state, 'delivered');
    assert.ok(!('attachments' in again), 'a delivered row is served with no file');
  });

  test('the ack names the files the companion took in: the parties\' row says read, for a file of THIS row only', async () => {
    const a = await upload(bob, await jpeg(), 'a.jpg', 'image/jpeg');
    const b = await upload(bob, await jpeg(), 'b.jpg', 'image/jpeg');
    const first = await send(bob, solo.id, 'PRIVATE-READ-A', { attachments: [a] });
    const second = await send(bob, solo.id, 'PRIVATE-READ-B', { attachments: [b] });
    assert.equal((await relay('POST', '/ack', { body: { seq: first.body.seq, read_attachments: [a, b] } })).status, 200);
    const mine = await get(bob, '/api/chat/messages?limit=100');
    assert.equal(descriptor(mine, first.body.seq, a).read, true);
    assert.equal(descriptor(mine, second.body.seq, b).read, false, 'a file of another row is not marked by this row\'s ack');
    assert.equal(descriptor(await get(eve, '/api/chat/messages?limit=100'), first.body.seq, a), undefined, 'eve is no party and sees no row');
  });

  test('who may fetch: the exchange key and this trip only; a member session (a party too), the agent key and no key are refused; a non-party member reads nothing', async (t) => {
    const photo = await upload(bob, await jpeg(), 'guarded.jpg', 'image/jpeg');
    await send(bob, solo.id, 'PRIVATE-GUARDED', { attachments: [photo] });
    const origin = new URL((await api('/')).url).origin;
    const raw = (headers) => fetch(`${origin}/api/internal/control-plane/chat/media/${photo}`, { headers });
    assert.equal((await raw({ authorization: `Bearer ${bob}` })).status, 401, 'a party\'s session is not the exchange key');
    assert.equal((await raw({ 'x-api-key': AGENT_KEY, 'x-control-plane-trip-id': TRIP_ID })).status, 401, 'the agent key is not the exchange key');
    assert.equal((await raw({})).status, 401);
    assert.notEqual((await raw({ 'x-api-key': EXCHANGE_KEY, 'x-control-plane-trip-id': 'trip_someone_else' })).status, 200, 'another trip\'s id');
    const asEve = await api(`/api/chat/attachments/${photo}`, { token: eve });
    const asAlice = await api(`/api/chat/attachments/${photo}`, { token: alice });
    assert.deepEqual([asEve.status, asAlice.status], [404, 404]);
    show(t, 'S4b media guard', `GET /api/internal/control-plane/chat/media/${photo} with a party's session, the agent key, no key, another trip; GET /api/chat/attachments/<id> as eve and alice`, { party_session: 401, agent_key: 401, no_key: 401, non_party_member: 404, non_party_organizer: 404 });
  });

  test('a turn the relay may not touch has no file for it: an author who left the trip, an expired row, a malformed id', async () => {
    const left = await upload(eve, await jpeg(), 'left.jpg', 'image/jpeg');
    const eves = (await open(eve, [], true)).body;
    const leftRow = await send(eve, eves.id, 'PRIVATE-EVE-LEFT', { attachments: [left] });
    assert.equal((await media(left)).status, 200);
    const old = await upload(bob, await jpeg(), 'old.jpg', 'image/jpeg');
    const oldRow = await send(bob, solo.id, 'PRIVATE-OLD-FILE', { attachments: [old] });
    const db = sqlite();
    try {
      db.prepare("UPDATE chat_messages SET created_at = ? WHERE seq = ?").run(new Date(Date.now() - 11 * 60_000).toISOString(), oldRow.body.seq);
      db.prepare("UPDATE users SET removed_at = ? WHERE username = 'eve'").run(new Date().toISOString());
    } finally { db.close(); }
    assert.equal((await media(left)).status, 404, 'the author left the trip');
    assert.equal((await media(old)).status, 404, 'ten minutes old: expired, never delivered');
    for (const bad of ['nope', '../../etc/passwd', 'F'.repeat(32)]) assert.equal((await media(bad)).status, 404, bad);
    const db2 = sqlite();
    try { db2.prepare("UPDATE users SET removed_at = NULL WHERE username = 'eve'").run(); } finally { db2.close(); }
    assert.ok(leftRow);
  });

  test('a reply in words to a photo alone is a turn; the photo-alone row is not quoted into it (S4a review F2 still holds)', async () => {
    const photo = await upload(bob, await jpeg(), 'quote.jpg', 'image/jpeg');
    const alone = await call('POST', '/api/chat/messages', { token: bob, body: { conversation_id: solo.id, attachments: [photo] } });
    const reply = await send(bob, solo.id, 'PRIVATE-REPLY-TO-PHOTO', { reply_to_seq: alone.body.seq });
    assert.equal(reply.status, 201, JSON.stringify(reply.body));
    const served = (await pending()).messages.find((m) => m.text === 'PRIVATE-REPLY-TO-PHOTO');
    assert.ok(served, 'the reply is a turn');
    assert.equal(served.reply_to, undefined, 'a row with no words is not a quote');
  });

  test('a ROOM file is unchanged: described on /pending, fetchable while pending, and a private row\'s file is not reachable by a room row\'s id or the other way round', async () => {
    roomPhoto = await upload(bob, await jpeg(), 'room.jpg', 'image/jpeg');
    const roomRow = await send(bob, null, 'ROOM-WORDS-S4B', { attachments: [roomPhoto] });
    const priv = await upload(bob, await jpeg(), 'priv.jpg', 'image/jpeg');
    await send(bob, solo.id, 'PRIVATE-WORDS-S4B', { attachments: [priv] });
    const page = await pending();
    const room = page.messages.find((m) => m.seq === roomRow.body.seq);
    assert.equal(room.attachments[0].id, roomPhoto);
    assert.ok('author' in room && !('conversation_id' in room));
    assert.equal((await media(roomPhoto)).status, 200);
    // the room's row never names the private file, and the private row never names the room's
    assert.ok(!JSON.stringify(room).includes(priv));
    assert.ok(!JSON.stringify(page.messages.find((m) => m.text === 'PRIVATE-WORDS-S4B')).includes(roomPhoto));
  });
});

describe('S4b: the switch off - nothing private is served or fetched', () => {
  test('web_chat_private off: a pending private turn with a file is not on /pending, its file is 404 on /media, and the ack does not touch it', async (t) => {
    await boot({ web_chat: true, chat_photos_to_album: true });
    try {
      const id = 'c'.repeat(32);
      const db = sqlite();
      let seq;
      try {
        const conversation = Number(db.prepare("INSERT INTO chat_conversations (party_key, with_bot, created_by, created_at) VALUES ('[\"bob\"]+bot', 1, 'bob', ?)").run(new Date().toISOString()).lastInsertRowid);
        db.prepare('INSERT INTO chat_conversation_parties (conversation_id, username) VALUES (?, ?)').run(conversation, 'bob');
        seq = Number(db.prepare("INSERT INTO chat_messages (author_kind, author, text, addressed, audience, relay_state, created_at, conversation_id) VALUES ('member', 'bob', 'PRIVATE-WHILE-OFF', 1, 'organizers', 'pending', ?, ?)").run(new Date().toISOString(), conversation).lastInsertRowid);
        db.prepare("INSERT INTO chat_attachments (id, message_seq, filename, mime, size, created_at, owner) VALUES (?, ?, 'x.jpg', 'image/jpeg', 1, 'now', 'bob')").run(id, seq);
      } finally { db.close(); }
      writeFileSync(join(testDataDir(), 'chat-attachments', id), await jpeg());
      const origin = new URL((await api('/')).url).origin;
      const headers = { 'x-api-key': EXCHANGE_KEY, 'x-control-plane-trip-id': TRIP_ID, 'Content-Type': 'application/json' };
      const page = await (await fetch(`${origin}/api/internal/control-plane/chat/pending?after=0`, { headers })).text();
      assert.ok(!page.includes('PRIVATE-WHILE-OFF') && !page.includes(id));
      const media = await fetch(`${origin}/api/internal/control-plane/chat/media/${id}`, { headers });
      assert.equal(media.status, 404);
      const ack = await fetch(`${origin}/api/internal/control-plane/chat/ack`, { method: 'POST', headers, body: JSON.stringify({ tripId: TRIP_ID, seq, read_attachments: [id] }) });
      assert.equal(ack.status, 404);
      const check = sqlite();
      try { assert.equal(check.prepare('SELECT read_at FROM chat_attachments WHERE id = ?').get(id).read_at, null); } finally { check.close(); }
      show(t, 'S4b switch off', 'GET .../chat/pending, GET .../chat/media/<id>, POST .../chat/ack (exchange key) with web_chat_private off', { pending_names_the_row: false, media: media.status, ack: ack.status });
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

  // Owner, 2026-12-25: a sender's deliberate share goes through even when the organizer turned automatic saving off. That setting is about
  // photos reaching the album on their own; a share is the sender's own act. A room photo sent while it is off still does not reach the album.
  test('automatic saving off (the organizer\'s setting): a room photo stays out, the sender\'s deliberate share still goes in', async (t) => {
    assert.equal((await call('PATCH', '/api/settings', { token: alice, body: { group_photo_autosave: false } })).status, 200);
    try {
      await photoOf(bob, 'ROOM-WHILE-AUTOSAVE-OFF', null);
      assert.equal(albumRows().length, 0, 'automatic saving off: the room photo did not go to the album');
      const mine = await photoOf(bob, 'PRIVATE-AUTOSAVE', c2.id);
      const shared = await share(bob, mine.id);
      assert.deepEqual({ status: shared.status, body: shared.body }, { status: 200, body: { id: mine.id, in_album: true } });
      show(t, 'the share is the sender\'s choice', `POST /api/chat/attachments/${mine.id}/share-to-album as bob with automatic photo saving off`, shared.body);
      assert.equal(albumRows().length, 1);
      assert.equal(descriptor(await get(bob, '/api/chat/messages?limit=100'), mine.seq, mine.id).in_album, true, 'marked');
    } finally {
      assert.equal((await call('PATCH', '/api/settings', { token: alice, body: { group_photo_autosave: true } })).status, 200);
    }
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
