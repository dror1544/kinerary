/**
 * trip-chat-attachments.test.js — the trip site's half of chat attachments (S7) and the phone's location (S11)
 * (docs/specs/sprint-9/x-web-group-chat.md).
 *
 * Criteria pinned here:
 *   AC-25  a member attaches files up to 25 MB; larger is refused with a reason
 *   AC-26  (site half) the relay's media route serves a file only for an addressed, pending, everyone-audience message
 *   AC-27  the relay's ack says which files it read; the member's row then shows them read
 *   AC-27a an attachment is served as long as its message exists; the sweep removes no file a message holds, by any age (D7)
 *   AC-39  (site half) a location rides an addressed message only; coordinates are rounded to 3 decimals; the fix is at most 2 minutes old
 *   AC-40  no member route, history page, change feed or SSE event carries a location (a second member and an organizer)
 *   AC-42  a location is removed 24 hours after it was taken
 * and, from "Security and boundary notes": the audience rule for files, no traversal, the agent key is not a member, MIME is sniffed.
 *
 * Fixtures are generated here, never committed (hard rule 3): a few magic bytes plus padding.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, rmSync, cpSync, readFileSync, writeFileSync, mkdirSync, existsSync, utimesSync, statSync, readdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort } from './helpers/port-guard.js';
import { jpegWith } from './helpers/exif-jpeg.js';

const require = createRequire(import.meta.url);
const photoMetaOf = require('../server/photo-meta.js').readPhotoMeta;
const Database = require('../server/node_modules/better-sqlite3');
const chat = require('../server/trip-chat.js');
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..');
const FIXTURE = JSON.parse(readFileSync(join(HERE, 'fixtures', 'trip.config.json'), 'utf8'));
const AGENT_KEY = 'test-hermes-key';
const EXCHANGE_KEY = 'test-dedicated-exchange-key';
const TRIP_ID = 'trip_chatattach001';
const BASE = '/api/internal/control-plane/chat';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
// Distinct PNGs: the same bytes are one photo in the album (the same image is never saved twice).
const pngN = (n) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 100 + n)]);
const PDF = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(64, 7)]);
const DOCX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(64, 7)]);
const form = (bytes, name, type = 'application/octet-stream', field = 'file') => {
  const f = new FormData();
  f.append(field, new Blob([bytes], { type }), name);
  return f;
};

async function withServer(features, fn, { prepare, env = {} } = {}) {
  const port = await freePort();
  const base = `http://localhost:${port}`;
  const dataDir = mkdtempSync(join(tmpdir(), 'trip-chat-attach-'));
  const tripDir = join(dataDir, 'trip');
  cpSync(join(HERE, 'fixtures'), tripDir, { recursive: true });
  const cfg = JSON.parse(JSON.stringify(FIXTURE));
  if (features !== undefined) cfg.features = features;
  writeFileSync(join(tripDir, 'trip.config.json'), JSON.stringify(cfg, null, 2));
  mkdirSync(join(dataDir, 'site'), { recursive: true });
  if (prepare) prepare(dataDir);
  const manifest = join(dataDir, 'identity.json');
  writeFileSync(manifest, JSON.stringify({ version: 1, tripId: TRIP_ID, owner: { userId: 'user_chatowner001', username: 'alice' } }));
  const proc = spawn('node', [join(REPO, 'server', 'server.js')], {
    cwd: join(REPO, 'server'),
    env: { ...process.env, PORT: String(port), TRIP_DIR: tripDir, DATA_DIR: dataDir,
      SITE_DIR: join(dataDir, 'site'), AVATARS_DIR: join(dataDir, 'avatars'),
      JWT_SECRET: 'test-secret-000', IMMICH_URL: '', IMMICH_API_KEY: '', HERMES_API_KEY: AGENT_KEY, SEED_PASSWORD: '1234',
      CONTROL_PLANE_EXCHANGE_KEY: EXCHANGE_KEY, CONTROL_PLANE_IDENTITY_FILE: manifest, ...env },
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
    const raw = async (headers, path, init = {}) => {
      const res = await fetch(`${base}${path}`, { ...init, headers: { ...headers, ...(typeof init.body === 'string' ? { 'Content-Type': 'application/json' } : {}) } });
      const bytes = Buffer.from(await res.arrayBuffer());
      let body = null;
      try { body = JSON.parse(bytes.toString('utf8')); } catch { /* not JSON */ }
      return { status: res.status, bytes, text: bytes.toString('utf8'), body, headers: res.headers };
    };
    const as = (name) => ({ Authorization: `Bearer ${tokens[name]}` });
    const internal = ({ key = EXCHANGE_KEY, trip = TRIP_ID } = {}) => ({ ...(key ? { 'x-api-key': key } : {}), ...(trip ? { 'x-control-plane-trip-id': trip } : {}) });
    const upload = (name, bytes, fileName, type) => raw(as(name), '/api/chat/attachments', { method: 'POST', body: form(bytes, fileName, type) });
    const say = (name, body) => raw(as(name), '/api/chat/messages', { method: 'POST', body: JSON.stringify(body) });
    const read = async (name, path = '/api/chat/messages') => (await raw(as(name), path)).body;
    const pending = () => raw(internal(), `${BASE}/pending`);
    const media = (id, opts) => raw(internal(opts), `${BASE}/media/${id}`);
    const ack = (seq, extra = {}) => raw(internal({ trip: null }), `${BASE}/ack`, { method: 'POST', body: JSON.stringify({ tripId: TRIP_ID, seq, ...extra }) });
    await fn({ raw, as, internal, upload, say, read, pending, media, ack, db, base, tokens, dataDir, port, log: () => log });
  } finally {
    proc.kill();
    await new Promise((resolve) => { proc.on('exit', resolve); setTimeout(resolve, 2000); });
    rmSync(dataDir, { recursive: true, force: true });
  }
}

const fix = (over = {}) => ({ lat: 48.0794, lng: 7.3581, accuracy_m: 96.4, taken_at: new Date(Date.now() - 20_000).toISOString(), ...over });

describe('web_chat OFF', () => {
  test('the upload and the file route answer 409 for a member, and 401 without a session', async () => {
    await withServer(undefined, async (t) => {
      assert.equal((await t.upload('bob', PNG, 'a.png')).status, 409);
      assert.equal((await t.raw(t.as('bob'), `/api/chat/attachments/${'a'.repeat(32)}`)).status, 409);
      assert.equal((await t.raw({}, '/api/chat/attachments', { method: 'POST', body: form(PNG, 'a.png') })).status, 401);
      const media = await t.media('a'.repeat(32));
      assert.equal(media.status, 409);
    });
  });
});

describe('S7 attachments', () => {
  let stop; let t;
  before(async () => {
    await new Promise((resolve, reject) => {
      withServer({ web_chat: true }, async (ctx) => { t = ctx; resolve(); await new Promise((r) => { stop = r; }); }).catch(reject);
    });
  });
  after(() => stop());

  test('the schema is at version 4 and a database made at version 2 gains the owner column and the locations table', () => {
    const db = new Database(':memory:');
    try {
      chat.createSchema(db, { migrations: chat.CHAT_MIGRATIONS.filter((m) => m.version <= 2) });
      assert.deepEqual(db.prepare('SELECT version FROM chat_schema_version').all(), [{ version: 2 }]);
      assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name = 'chat_locations'").get().n, 0);
      db.prepare("INSERT INTO chat_attachments (id, message_seq, filename, mime, size, created_at) VALUES ('old', NULL, 'x', 'image/png', 1, 'now')").run();
      chat.createSchema(db);
      assert.deepEqual(db.prepare('SELECT version FROM chat_schema_version').all(), [{ version: 4 }]);
      assert.ok(db.prepare('PRAGMA table_info(chat_attachments)').all().some((c) => c.name === 'owner'));
      assert.ok(db.prepare('PRAGMA table_info(chat_locations)').all().map((c) => c.name).includes('taken_at'));
      assert.equal(db.prepare("SELECT id FROM chat_attachments").get().id, 'old', 'a row from before survives');
    } finally { db.close(); }
  });

  test('AC-25: a member uploads a file; the type comes from its bytes, not its name or its declared type; the name is made safe', async () => {
    const res = await t.upload('eve', PNG, '../../etc/pa\u202esswd.txt', 'text/html');
    assert.equal(res.status, 201);
    assert.match(res.body.id, /^[0-9a-f]{32}$/);
    assert.equal(res.body.mime, 'image/png');
    assert.equal(res.body.size, PNG.length);
    assert.match(res.body.filename, /^[^/\\<>\u202e\u0000]+\.png$/, `name: ${res.body.filename}`);
    assert.ok(!res.body.filename.includes('..'));
    const hebrew = await t.upload('eve', PDF, 'חשבונית.pdf', 'application/pdf');
    assert.equal(hebrew.body.filename, 'חשבונית.pdf');
    assert.equal((await t.upload('eve', DOCX, 'plan.docx')).body.mime, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    assert.equal((await t.upload('eve', Buffer.from('a,b\n1,2\n'), 'x.csv')).body.mime, 'text/plain');
  });

  test('a long name that would be cut through an emoji does not crash the site: it is cut by code point, and the file is served by both routes', async () => {
    const name = `${'a'.repeat(115)}😀😀.png`;
    const up = await t.upload('eve', PNG, name);
    assert.equal(up.status, 201);
    assert.ok(!/[\ud800-\udfff]/.test(up.body.filename.replace(/[\ud800-\udbff][\udc00-\udfff]/g, '')), 'no lone surrogate is stored');
    assert.ok(up.body.filename.endsWith('.png') && Array.from(up.body.filename).length <= 120);
    assert.equal((await t.say('eve', { text: 'emoji name', attachments: [up.body.id] })).status, 201);
    assert.equal((await t.raw(t.as('bob'), `/api/chat/attachments/${up.body.id}`)).status, 200);
    assert.equal((await t.media(up.body.id)).status, 200);
    assert.equal((await t.raw(t.as('bob'), '/api/chat/messages')).status, 200, 'the site still answers');
  });

  test('a file of a type nobody should serve is refused: HTML, SVG, an executable, a bare zip, text under a picture name', async () => {
    for (const [bytes, name] of [
      [Buffer.from('<html><script>alert(1)</script></html>'), 'x.html'],
      [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>'), 'x.svg'],
      [Buffer.from('<html></html>'), 'x.png'],
      [Buffer.from([0x4d, 0x5a, 0x90, 0, 3, 0, 0, 0]), 'x.exe'],
      [Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(8)]), 'x.zip'],
      [Buffer.from('#!/bin/sh\necho hi\n'), 'x.sh'],
    ]) {
      const res = await t.upload('alice', bytes, name, 'image/png');
      assert.equal(res.status, 415, name);
      assert.deepEqual(res.body, { error: 'unsupported_file_type' });
    }
    assert.equal((await t.upload('alice', Buffer.alloc(0), 'empty.png')).status, 400);
    assert.equal((await t.raw(t.as('alice'), '/api/chat/attachments', { method: 'POST', body: JSON.stringify({ file: 'x' }) })).status, 400, 'not multipart');
  });

  test('AC-25: 25 MB is accepted and one byte more is refused with a reason', async () => {
    const exactly = Buffer.concat([PNG, Buffer.alloc(25 * 1024 * 1024 - PNG.length)]);
    assert.equal(exactly.length, 25 * 1024 * 1024);
    const ok = await t.upload('eve', exactly, 'big.png');
    assert.equal(ok.status, 201, ok.text.slice(0, 200));
    const over = await t.upload('eve', Buffer.concat([exactly, Buffer.from([0])]), 'bigger.png');
    assert.equal(over.status, 413);
    assert.deepEqual(over.body, { error: 'file_too_large', max_bytes: 25 * 1024 * 1024 });
  });

  test('the agent key is refused on the upload and the file route; no cookie-less access', async () => {
    const agent = { 'x-api-key': AGENT_KEY };
    assert.equal((await t.raw(agent, '/api/chat/attachments', { method: 'POST', body: form(PNG, 'a.png') })).status, 403);
    const { id } = (await t.upload('bob', PNG, 'a.png')).body;
    assert.equal((await t.raw(agent, `/api/chat/attachments/${id}`)).status, 403);
    assert.equal((await t.raw({}, `/api/chat/attachments/${id}`)).status, 401);
  });

  test('a message claims only the uploader\'s own, unclaimed, existing files; the message may be files alone (AC-25)', async () => {
    const mine = (await t.upload('bob', PNG, 'mine.png')).body;
    const theirs = (await t.upload('eve', PNG, 'theirs.png')).body;
    for (const attachments of [[theirs.id], ['f'.repeat(32)], ['../../x'], [mine.id, mine.id], 'nope', new Array(11).fill(mine.id)]) {
      const res = await t.say('bob', { text: 'hi', attachments });
      assert.equal(res.status, 400, JSON.stringify(attachments).slice(0, 60));
    }
    assert.equal((await t.say('bob', { text: '   ' })).status, 400, 'no text and no files is still empty');
    const sent = await t.say('bob', { text: '', attachments: [mine.id], client_nonce: 'files-only-1' });
    assert.equal(sent.status, 201);
    assert.deepEqual(sent.body.attachments, [{ id: mine.id, filename: 'mine.png', mime: 'image/png', size: PNG.length, read: false }]);
    assert.equal(sent.body.text, '');
    // A file already in a message cannot be claimed again; the same nonce is a replay and answers with the stored row.
    assert.equal((await t.say('bob', { text: 'again', attachments: [mine.id] })).status, 400);
    const again = await t.say('bob', { text: '', attachments: [mine.id], client_nonce: 'files-only-1' });
    assert.equal(again.status, 200);
    assert.equal(again.body.seq, sent.body.seq);
    // A refused claim stores no message (one transaction).
    const db = t.db();
    try { assert.equal(db.prepare("SELECT count(*) n FROM chat_messages WHERE text = 'hi' OR text = 'again'").get().n, 0); } finally { db.close(); }
    // The file is on the message everyone reads; the history and the change feed carry the same descriptors.
    const history = await t.read('eve');
    assert.deepEqual(history.messages.find((m) => m.seq === sent.body.seq).attachments, sent.body.attachments);
    const changes = await t.read('eve', '/api/chat/changes?after=0');
    assert.deepEqual(changes.changes.find((m) => m.seq === sent.body.seq).attachments, sent.body.attachments);
  });

  test('a file is claimed only within the claim window of its upload: 23 hours on it can still be claimed (a phone that came back later), 25 hours on it cannot', async () => {
    assert.equal(chat.ATTACHMENT_CLAIM_WINDOW_MS, 24 * 60 * 60_000);
    assert.equal(chat.ATTACHMENT_ORPHAN_AGE_MS, 25 * 60 * 60_000);
    assert.ok(chat.ATTACHMENT_ORPHAN_AGE_MS > chat.ATTACHMENT_CLAIM_WINDOW_MS, 'an upload that can still be claimed is never swept');
    const back = (id, hours) => {
      const db = t.db();
      try { db.prepare('UPDATE chat_attachments SET created_at = ? WHERE id = ?').run(new Date(Date.now() - hours * 3_600_000).toISOString(), id); } finally { db.close(); }
    };
    const recent = (await t.upload('bob', PNG, 'recent.png')).body;
    back(recent.id, 23);
    const claimed = await t.say('bob', { text: 'back from a locked phone', attachments: [recent.id], client_nonce: 'late-23h' });
    assert.equal(claimed.status, 201, JSON.stringify(claimed.body));
    assert.equal(claimed.body.attachments.length, 1);
    const old = (await t.upload('bob', PNG, 'old.png')).body;
    back(old.id, 25);
    assert.equal((await t.say('bob', { text: 'late', attachments: [old.id] })).status, 400);
    // A retry of the claimed message is answered with the stored row, even though its file is now far older than the window.
    back(recent.id, 40);
    const replay = await t.say('bob', { text: 'back from a locked phone', attachments: [recent.id], client_nonce: 'late-23h' });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.seq, claimed.body.seq);
  });

  test('the sweep keeps an unclaimed upload that is 2 hours old (it can still be claimed) and removes one that is 26 hours old', () => {
    const dir = mkdtempSync(join(tmpdir(), 'chat-sweep-day-'));
    const db = new Database(':memory:');
    try {
      chat.createSchema(db);
      const hoursAgo = (h) => new Date(Date.now() - h * 3_600_000).toISOString();
      const put = (id, createdAt) => {
        writeFileSync(join(dir, id), 'x');
        db.prepare('INSERT INTO chat_attachments (id, message_seq, filename, mime, size, created_at, owner) VALUES (?, NULL, ?, ?, 1, ?, ?)').run(id, 'f.png', 'image/png', createdAt, 'bob');
      };
      put('a'.repeat(32), hoursAgo(2));
      put('b'.repeat(32), hoursAgo(24.5)); // past the claim window, inside the orphan age: not claimable, not yet swept
      put('c'.repeat(32), hoursAgo(26));
      // a stray file with no row: kept at 2 hours, removed at 26
      writeFileSync(join(dir, 'd'.repeat(32)), 'stray'); writeFileSync(join(dir, 'e'.repeat(32)), 'stray');
      utimesSync(join(dir, 'd'.repeat(32)), new Date(Date.now() - 2 * 3_600_000), new Date(Date.now() - 2 * 3_600_000));
      utimesSync(join(dir, 'e'.repeat(32)), new Date(Date.now() - 26 * 3_600_000), new Date(Date.now() - 26 * 3_600_000));
      chat.sweepChat(db, dir, Date.now());
      assert.ok(existsSync(join(dir, 'a'.repeat(32))), '2 hours old stays');
      assert.equal(db.prepare('SELECT count(*) n FROM chat_attachments WHERE id = ?').get('a'.repeat(32)).n, 1);
      assert.ok(existsSync(join(dir, 'b'.repeat(32))), '24.5 hours old stays until 25');
      assert.ok(!existsSync(join(dir, 'c'.repeat(32))), '26 hours old goes');
      assert.equal(db.prepare('SELECT count(*) n FROM chat_attachments WHERE id = ?').get('c'.repeat(32)).n, 0);
      assert.ok(existsSync(join(dir, 'd'.repeat(32))), 'a stray file of 2 hours stays');
      assert.ok(!existsSync(join(dir, 'e'.repeat(32))), 'a stray file of 26 hours goes');
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  test('an unclaimed upload is its uploader\'s alone however old it is: not an organizer, not another member, not the agent key; the claim window changes none of that', async () => {
    const { id } = (await t.upload('bob', PNG, 'waiting.png')).body;
    const db = t.db();
    try { db.prepare('UPDATE chat_attachments SET created_at = ? WHERE id = ?').run(new Date(Date.now() - 20 * 3_600_000).toISOString(), id); } finally { db.close(); }
    assert.equal((await t.raw(t.as('bob'), `/api/chat/attachments/${id}`)).status, 200);
    assert.equal((await t.raw(t.as('eve'), `/api/chat/attachments/${id}`)).status, 404);
    assert.equal((await t.raw(t.as('alice'), `/api/chat/attachments/${id}`)).status, 404);
    assert.equal((await t.raw({ 'x-api-key': AGENT_KEY }, `/api/chat/attachments/${id}`)).status, 403);
    assert.equal((await t.raw({}, `/api/chat/attachments/${id}`)).status, 401);
    assert.equal((await t.media(id)).status, 404, 'the relay never reads an unclaimed upload');
  });

  test('DELETE /attachments/:id lets the uploader go of an unclaimed upload and nothing else: not another member, not an organizer, not the agent, not a file a message holds', async () => {
    const dir = join(t.dataDir, 'chat-attachments');
    const mine = (await t.upload('bob', PNG, 'mine.png')).body;
    const del = (name, id) => t.raw(typeof name === 'string' ? t.as(name) : name, `/api/chat/attachments/${id}`, { method: 'DELETE' });
    assert.equal((await del('eve', mine.id)).status, 404, 'another member');
    assert.equal((await del('alice', mine.id)).status, 404, 'an organizer');
    assert.equal((await del({ 'x-api-key': AGENT_KEY }, mine.id)).status, 403, 'the agent key');
    assert.equal((await del({}, mine.id)).status, 401, 'no credentials');
    assert.ok(existsSync(join(dir, mine.id)), 'none of those removed it');
    assert.equal((await del('bob', 'not-an-id')).status, 404);
    assert.equal((await del('bob', 'f'.repeat(32))).status, 404, 'a missing id');
    const gone = await del('bob', mine.id);
    assert.equal(gone.status, 204);
    assert.ok(!existsSync(join(dir, mine.id)), 'the file is removed');
    assert.equal((await t.raw(t.as('bob'), `/api/chat/attachments/${mine.id}`)).status, 404);
    assert.equal((await del('bob', mine.id)).status, 404, 'a second time');
    // A file a message holds is not the uploader's to remove.
    const held = (await t.upload('bob', PNG, 'held.png')).body;
    assert.equal((await t.say('bob', { text: 'held', attachments: [held.id] })).status, 201);
    assert.equal((await del('bob', held.id)).status, 404);
    assert.equal((await t.raw(t.as('eve'), `/api/chat/attachments/${held.id}`)).status, 200);
  });

  test('a member holds at most UPLOAD_UNCLAIMED_MAX unclaimed uploads for as long as the sweep has not taken them (a day: past the claim window too), and one let go frees its place', async () => {
    assert.equal(chat.UPLOAD_UNCLAIMED_MAX, 20);
    await withServer({ web_chat: true }, async (u) => {
      // 19 unclaimed rows of eve's, 24.5 hours old: not claimable any more, still on the disk until 25 hours.
      const db = u.db();
      try {
        const insert = db.prepare('INSERT INTO chat_attachments (id, message_seq, filename, mime, size, created_at, owner) VALUES (?, NULL, ?, ?, 1, ?, ?)');
        for (let i = 0; i < 19; i += 1) insert.run(String(i % 10).repeat(31) + String.fromCharCode(97 + Math.floor(i / 10)), 'f.png', 'image/png', new Date(Date.now() - 24.5 * 3_600_000).toISOString(), 'eve');
      } finally { db.close(); }
      const twentieth = await u.upload('eve', pngN(1), 'twentieth.png', 'image/png');
      assert.equal(twentieth.status, 201, JSON.stringify(twentieth.body));
      const over = await u.upload('eve', pngN(2), 'over.png', 'image/png');
      assert.equal(over.status, 429, 'the 21st unswept upload of one member');
      assert.equal(over.body.error, 'too_many_unsent_files');
      assert.ok(Number(over.headers.get('retry-after')) >= 1);
      assert.equal((await u.upload('bob', pngN(3), 'bob.png', 'image/png')).status, 201, 'another member is not held up');
      // Letting one go frees its place.
      assert.equal((await u.raw(u.as('eve'), `/api/chat/attachments/${twentieth.body.id}`, { method: 'DELETE' })).status, 204);
      assert.equal((await u.upload('eve', pngN(4), 'again.png', 'image/png')).status, 201);
      // Past the orphan age, but not yet swept: the files are still on the disk, so they still count (the bound on disk stays 20).
      const later = u.db();
      try { later.prepare("UPDATE chat_attachments SET created_at = ? WHERE owner = 'eve'").run(new Date(Date.now() - 26 * 3_600_000).toISOString()); } finally { later.close(); }
      const stillHeld = await u.upload('eve', pngN(5), 'fresh.png', 'image/png');
      assert.equal(stillHeld.status, 429, 'expired but unswept rows still count');
      assert.equal(stillHeld.body.error, 'too_many_unsent_files');
      const dir = join(u.dataDir, 'chat-attachments');
      const held = u.db();
      try { assert.equal(held.prepare("SELECT count(*) n FROM chat_attachments WHERE owner = 'eve' AND message_seq IS NULL").get().n, 20, 'the rows (and their files) are still there until the sweep'); } finally { held.close(); }
      // Once the sweep has taken them they no longer count.
      const sweep = u.db();
      try { chat.sweepChat(sweep, dir); } finally { sweep.close(); }
      assert.equal((await u.upload('eve', pngN(6), 'after-sweep.png', 'image/png')).status, 201);
    });
  });

  test('member GET: another member reads a file of a message they can see; the headers keep it from running', async () => {
    const png = (await t.upload('bob', PNG, 'photo.png')).body;
    const pdf = (await t.upload('bob', PDF, 'ticket.pdf')).body;
    await t.say('bob', { text: 'files', attachments: [png.id, pdf.id] });
    const image = await t.raw(t.as('eve'), `/api/chat/attachments/${png.id}`);
    assert.equal(image.status, 200);
    assert.deepEqual(image.bytes, PNG);
    assert.equal(image.headers.get('content-type'), 'image/png');
    assert.match(image.headers.get('content-disposition'), /^inline;/);
    assert.equal(image.headers.get('x-content-type-options'), 'nosniff');
    assert.match(image.headers.get('content-security-policy'), /sandbox/);
    assert.equal(image.headers.get('cache-control'), 'no-store');
    const doc = await t.raw(t.as('eve'), `/api/chat/attachments/${pdf.id}`);
    assert.equal(doc.headers.get('content-type'), 'application/pdf');
    assert.match(doc.headers.get('content-disposition'), /^attachment; filename="ticket\.pdf"/);
  });

  test('an upload no message holds yet is its uploader\'s alone (an organizer cannot read it either)', async () => {
    const { id } = (await t.upload('bob', PNG, 'unsent.png')).body;
    assert.equal((await t.raw(t.as('bob'), `/api/chat/attachments/${id}`)).status, 200);
    assert.equal((await t.raw(t.as('eve'), `/api/chat/attachments/${id}`)).status, 404);
    assert.equal((await t.raw(t.as('alice'), `/api/chat/attachments/${id}`)).status, 404);
  });

  test('the audience rule: a file of an organizers-only or unknown-audience message is an organizer\'s alone; the answer for a member is the same 404 as for a missing id', async () => {
    const { id } = (await t.upload('eve', PNG, 'private.png')).body;
    const { id: unknownId } = (await t.upload('eve', PNG, 'weird.png')).body;
    const db = t.db();
    try {
      for (const [fileId, audience] of [[id, 'organizers'], [unknownId, 'staff-only-maybe']]) {
        const seq = Number(db.prepare("INSERT INTO chat_messages (author_kind, author, text, addressed, audience, relay_state, created_at) VALUES ('member', 'eve', 'x', 0, ?, 'local', ?)")
          .run(audience, new Date().toISOString()).lastInsertRowid);
        db.prepare('UPDATE chat_attachments SET message_seq = ? WHERE id = ?').run(seq, fileId);
      }
    } finally { db.close(); }
    const missing = await t.raw(t.as('bob'), `/api/chat/attachments/${'e'.repeat(32)}`);
    for (const fileId of [id, unknownId]) {
      const hidden = await t.raw(t.as('bob'), `/api/chat/attachments/${fileId}`);
      assert.equal(hidden.status, 404);
      assert.equal(hidden.text, missing.text);
      assert.equal((await t.raw(t.as('alice'), `/api/chat/attachments/${fileId}`)).status, 200, 'an organizer reads it');
    }
  });

  test('no path traversal: an id that is not 32 lowercase hex characters is a 404, however it is spelled', async () => {
    for (const bad of ['..%2f..%2f..%2fetc%2fpasswd', '%2e%2e%2f%2e%2e%2ftrip.db', '..', 'A'.repeat(32), `${'a'.repeat(31)}%00`, `${'a'.repeat(32)}.png`, 'a'.repeat(33), `..%5c..%5ctrip.db`]) {
      const res = await t.raw(t.as('bob'), `/api/chat/attachments/${bad}`);
      assert.ok([404, 400].includes(res.status), `${bad} -> ${res.status}`);
      assert.ok(!/root:|SQLite/.test(res.text));
    }
  });

  test('AC-26/AC-27: pending lists the files; the media route serves an addressed pending row\'s file only, to the exchange key and this trip only', async () => {
    const f = (await t.upload('bob', PNG, 'evidence.png')).body;
    const sent = (await t.say('bob', { text: 'look', attachments: [f.id] })).body;
    const row = (await t.pending()).body.messages.find((m) => m.seq === sent.seq);
    assert.deepEqual(row.attachments, [{ id: f.id, filename: 'evidence.png', mime: 'image/png', size: PNG.length }]);
    const got = await t.media(f.id);
    assert.equal(got.status, 200);
    assert.deepEqual(got.bytes, PNG);
    assert.equal(got.headers.get('content-type'), 'image/png');
    // Refusals carry no body: no key, a wrong key, the agent key, a member's session, no trip id, another trip's id.
    for (const opts of [{ key: null }, { key: 'nope' }, { key: AGENT_KEY }, { trip: null }, { trip: 'trip_someoneelse01' }]) {
      const res = await t.media(f.id, opts);
      assert.ok([401, 403].includes(res.status), JSON.stringify(opts));
      assert.equal(res.text, '', JSON.stringify(opts));
    }
    assert.equal((await t.raw(t.as('bob'), `${BASE}/media/${f.id}`)).status, 401, 'a member session is not the exchange key');
    assert.equal((await t.media('../../x')).status, 404);
    assert.equal((await t.media('b'.repeat(32))).status, 404);
  });

  test('AC-26: a file of a family-only message, of an organizers-only row, of an unclaimed upload and of a delivered row is not served to the relay', async () => {
    const quiet = (await t.upload('bob', PNG, 'quiet.png')).body;
    await t.say('bob', { text: 'for the family', addressed: false, attachments: [quiet.id] });
    assert.equal((await t.media(quiet.id)).status, 404, 'overheard row');
    const loose = (await t.upload('bob', PNG, 'loose.png')).body;
    assert.equal((await t.media(loose.id)).status, 404, 'unclaimed');
    const hidden = (await t.upload('bob', PNG, 'hidden.png')).body;
    const db = t.db();
    try {
      const seq = Number(db.prepare("INSERT INTO chat_messages (author_kind, author, text, addressed, audience, relay_state, created_at) VALUES ('member', 'bob', 'x', 1, 'organizers', 'pending', ?)").run(new Date().toISOString()).lastInsertRowid);
      db.prepare('UPDATE chat_attachments SET message_seq = ? WHERE id = ?').run(seq, hidden.id);
    } finally { db.close(); }
    assert.equal((await t.media(hidden.id)).status, 404, 'organizers-only row');
    const sent = await (async () => { const f = (await t.upload('bob', PNG, 'done.png')).body; return { f, row: (await t.say('bob', { text: 'q', attachments: [f.id] })).body }; })();
    assert.equal((await t.ack(sent.row.seq)).status, 200);
    assert.equal((await t.media(sent.f.id)).status, 404, 'after delivery the relay has no reason to ask again');
  });

  test('AC-27: the ack names the files the relay read; only those show as read, and the row moves its change_seq', async () => {
    const a = (await t.upload('bob', PNG, 'a.png')).body;
    const b = (await t.upload('bob', PDF, 'b.pdf')).body;
    const other = (await t.upload('eve', PNG, 'other.png')).body;
    const otherRow = (await t.say('eve', { text: 'someone else', attachments: [other.id] })).body;
    const sent = (await t.say('bob', { text: 'two files', attachments: [a.id, b.id] })).body;
    const before = (await t.read('eve')).messages.find((m) => m.seq === sent.seq);
    assert.deepEqual(before.attachments.map((x) => x.read), [false, false]);
    assert.equal((await t.ack(sent.seq, { read_attachments: 'nope' })).status, 400);
    assert.equal((await t.ack(sent.seq, { read_attachments: ['../x'] })).status, 400);
    // a file of another message cannot be marked through this one
    assert.equal((await t.ack(sent.seq, { read_attachments: [a.id, other.id] })).status, 200);
    const after = (await t.read('eve')).messages.find((m) => m.seq === sent.seq);
    assert.deepEqual(after.attachments.map((x) => [x.filename, x.read]), [['a.png', true], ['b.pdf', false]]);
    assert.ok(after.change_seq > before.change_seq, 'open browsers refetch the row');
    const otherAfter = (await t.read('eve')).messages.find((m) => m.seq === otherRow.seq);
    assert.equal(otherAfter.attachments[0].read, false);
    // An ack with no list reads nothing (and an older relay sends none).
    const c = (await t.upload('bob', PNG, 'c.png')).body;
    const plain = (await t.say('bob', { text: 'one more', attachments: [c.id] })).body;
    assert.equal((await t.ack(plain.seq)).status, 200);
    assert.equal((await t.read('bob')).messages.find((m) => m.seq === plain.seq).attachments[0].read, false);
  });

  test('AC-27a: no job removes a file by age: the sweep takes only an upload no message claimed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'chat-sweep-'));
    const db = new Database(':memory:');
    try {
      chat.createSchema(db);
      const long = Date.now() + 400 * 24 * 60 * 60_000; // more than a year on
      const longAgo = new Date(Date.now() - 400 * 24 * 60 * 60_000).toISOString();
      const seq = Number(db.prepare("INSERT INTO chat_messages (author_kind, author, text, audience, created_at) VALUES ('member', 'bob', '', 'all', ?)").run(longAgo).lastInsertRowid);
      const put = (id, claimed, createdAt) => {
        writeFileSync(join(dir, id), 'x');
        db.prepare('INSERT INTO chat_attachments (id, message_seq, filename, mime, size, created_at, owner) VALUES (?, ?, ?, ?, 1, ?, ?)').run(id, claimed ? seq : null, 'f.png', 'image/png', createdAt, 'bob');
      };
      put('1'.repeat(32), true, longAgo);
      put('2'.repeat(32), false, longAgo);
      put('3'.repeat(32), false, new Date().toISOString());
      writeFileSync(join(dir, '4'.repeat(32)), 'stray'); // a file no row names
      utimesSync(join(dir, '4'.repeat(32)), new Date(long - 800 * 24 * 60 * 60_000), new Date(long - 800 * 24 * 60 * 60_000));
      chat.sweepChat(db, dir, Date.now());
      chat.sweepChat(db, dir, long); // and again, a year later
      assert.ok(existsSync(join(dir, '1'.repeat(32))), 'a claimed file stays');
      assert.equal(db.prepare("SELECT count(*) n FROM chat_attachments WHERE id = ?").get('1'.repeat(32)).n, 1);
      assert.ok(!existsSync(join(dir, '2'.repeat(32))), 'an old unclaimed upload goes');
      assert.equal(db.prepare("SELECT count(*) n FROM chat_attachments WHERE message_seq IS NULL AND created_at < ?").get(new Date(Date.now() - 3_600_000).toISOString()).n, 0);
      assert.ok(!existsSync(join(dir, '4'.repeat(32))), 'a stray file goes');
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  test('AC-27a: after the sweep has run (restart) a claimed file with an old row is still served', async () => {
    const { id } = (await t.upload('alice', PNG, 'keep.png')).body;
    assert.equal((await t.say('alice', { text: 'keep it', attachments: [id] })).status, 201);
    const db = t.db();
    try { db.prepare('UPDATE chat_attachments SET created_at = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', id); } finally { db.close(); }
    chat.sweepChat(t.db(), join(t.dataDir, 'chat-attachments'));
    assert.equal((await t.raw(t.as('eve'), `/api/chat/attachments/${id}`)).status, 200);
  });
});

describe('S11 the phone\'s location', () => {
  let stop; let t;
  before(async () => {
    await new Promise((resolve, reject) => {
      withServer({ web_chat: true }, async (ctx) => { t = ctx; resolve(); await new Promise((r) => { stop = r; }); }).catch(reject);
    });
  });
  after(() => stop());

  const coordinates = (text) => /48\.07|7\.35|48\.079|7\.358|"lat"|"lng"|accuracy_m|location/.test(text);

  test('AC-39: an addressed message stores the location rounded to 3 decimals; the answer to the sender carries none', async () => {
    const res = await t.say('bob', { text: 'a pharmacy near me?', location: fix(), client_nonce: 'loc-1' });
    assert.equal(res.status, 201);
    assert.ok(!coordinates(JSON.stringify(res.body)), JSON.stringify(res.body));
    const db = t.db();
    try {
      const stored = db.prepare('SELECT lat, lng, accuracy_m, taken_at FROM chat_locations WHERE message_seq = ?').get(res.body.seq);
      assert.equal(stored.lat, 48.079); assert.equal(stored.lng, 7.358); assert.equal(stored.accuracy_m, 96);
      assert.match(stored.taken_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.000Z$/);
    } finally { db.close(); }
  });

  test('AC-39: a family-only message with a location is refused; so are a stale fix, a future one and anything out of range or malformed', async () => {
    const before = (await t.say('bob', { text: 'probe' })).body.seq;
    for (const [addressed, location] of [
      [false, fix()],
      [true, fix({ taken_at: new Date(Date.now() - 5 * 60_000).toISOString() })],
      [true, fix({ taken_at: new Date(Date.now() + 5 * 60_000).toISOString() })],
      [true, fix({ lat: 91 })], [true, fix({ lng: -181 })], [true, fix({ lat: 'x' })], [true, fix({ accuracy_m: -1 })], [true, fix({ accuracy_m: null })],
      [true, fix({ taken_at: 'yesterday-ish' })], [true, { ...fix(), extra: 1 }], [true, [1, 2]], [true, 'here'], [true, null],
    ]) {
      const res = await t.say('bob', { text: 'where', addressed, location });
      assert.equal(res.status, 400, JSON.stringify({ addressed, location }));
      assert.deepEqual(res.body, { error: 'invalid_location' });
    }
    const db = t.db();
    try {
      assert.equal(db.prepare("SELECT count(*) n FROM chat_messages WHERE text = 'where'").get().n, 0);
      assert.ok(before > 0);
    } finally { db.close(); }
  });

  test('AC-40: no member route, history page, change feed or SSE event carries a location (a second member and an organizer)', async () => {
    const stream = await fetch(`${t.base}/api/events`, { headers: t.as('alice') });
    assert.equal(stream.status, 200);
    const reader = stream.body.getReader();
    let streamed = '';
    const pump = (async () => { for (;;) { const { done, value } = await reader.read().catch(() => ({ done: true })); if (done) return; streamed += new TextDecoder().decode(value); } })();
    await sleep(300);
    const sent = await t.say('bob', { text: 'LOCATION-PROBE hello', location: fix({ lat: 48.12345, lng: 7.65432 }), client_nonce: 'loc-ac40' });
    assert.equal(sent.status, 201);
    const replay = await t.say('bob', { text: 'LOCATION-PROBE hello', location: fix({ lat: 48.12345, lng: 7.65432 }), client_nonce: 'loc-ac40' });
    assert.equal(replay.status, 200);
    await sleep(700);
    reader.cancel().catch(() => {});
    await pump;
    assert.match(streamed, /event: change/);
    assert.ok(!/(?<![:\d])(?:48\.1|7\.65)|lat|lng|accuracy/.test(streamed), `SSE: ${streamed}`);
    for (const who of ['bob', 'eve', 'alice']) {
      for (const path of ['/api/chat/messages', '/api/chat/messages?limit=1', '/api/chat/changes?after=0', '/api/chat/changes?after=0&x=1']) {
        const res = await t.raw(t.as(who), path);
        assert.equal(res.status, 200);
        assert.ok(res.text.includes('LOCATION-PROBE'), `${who} ${path} sees the message`);
        assert.ok(!/(?<![:\d])(?:48\.1|7\.65)|"lat"|"lng"|accuracy_m|"location"/.test(res.text), `${who} ${path}: ${res.text.slice(0, 300)}`);
      }
    }
    assert.ok(!/(?<![:\d])(?:48\.1|7\.65)|"lat"|"lng"|accuracy_m|"location"/.test(JSON.stringify(replay.body)));
  });

  test('AC-41 (site half): pending carries the location for the sender\'s own addressed pending row, and for no other row', async () => {
    const withFix = (await t.say('eve', { text: 'closest pharmacy?', location: fix({ lat: 48.5004, lng: 7.5006, accuracy_m: 30 }) })).body;
    const without = (await t.say('eve', { text: 'no fix on this one' })).body;
    const quiet = (await t.say('eve', { text: 'family only', addressed: false })).body;
    const rows = (await t.pending()).body.messages;
    const by = (seq) => rows.find((r) => r.seq === seq);
    assert.deepEqual(by(withFix.seq).location, { lat: 48.5, lng: 7.501, accuracy_m: 30, taken_at: by(withFix.seq).location.taken_at });
    assert.equal(by(without.seq).location, undefined);
    assert.equal(by(quiet.seq).location, undefined);
    // After the ack the row is no longer pending: a relay that re-reads from 0 after a restart is not given the location again.
    await t.ack(withFix.seq);
    assert.equal((await t.pending()).body.messages.find((r) => r.seq === withFix.seq).location, undefined);
  });

  test('AC-42: a location is removed 24 hours after it was taken, whatever the sender\'s clock said; pending stops serving it first', async () => {
    const sent = (await t.say('bob', { text: 'old news?', location: fix() })).body;
    const db = t.db();
    try {
      const rowOf = () => db.prepare('SELECT * FROM chat_locations WHERE message_seq = ?').get(sent.seq);
      assert.ok(rowOf());
      db.prepare('UPDATE chat_locations SET taken_at = ? WHERE message_seq = ?').run(new Date(Date.now() - 25 * 3_600_000).toISOString(), sent.seq);
      assert.equal((await t.pending()).body.messages.find((r) => r.seq === sent.seq)?.location, undefined, 'pending already refuses it');
      assert.equal(rowOf(), undefined, 'and the poll swept it');
      // a fix the sender dated within the day, received more than a day ago
      const again = (await t.say('bob', { text: 'again', location: fix() })).body;
      db.prepare('UPDATE chat_locations SET received_at = ? WHERE message_seq = ?').run(new Date(Date.now() - 25 * 3_600_000).toISOString(), again.seq);
      assert.equal(chat.sweepLocations(db), 1);
      assert.equal(db.prepare('SELECT count(*) n FROM chat_locations WHERE message_seq = ?').get(again.seq).n, 0);
      // the message itself is untouched
      assert.equal(db.prepare('SELECT text FROM chat_messages WHERE seq = ?').get(again.seq).text, 'again');
    } finally { db.close(); }
  });

  test('a member query never selects the locations: the table is separate and no member route joins it', () => {
    const source = readFileSync(join(REPO, 'server', 'trip-chat.js'), 'utf8');
    const memberSection = source.slice(source.indexOf('const router = express.Router();'), source.indexOf('function registerInternalRoutes'));
    assert.ok(!/chat_locations/.test(memberSection.replace(/INSERT INTO chat_locations[^`]*`/, '')), 'only the insert on POST /messages names the table');
    const db = new Database(':memory:');
    try {
      chat.createSchema(db);
      assert.ok(!db.prepare('PRAGMA table_info(chat_messages)').all().some((c) => /^(lat|lng|location|accuracy)/i.test(c.name)));
    } finally { db.close(); }
  });
});

describe('S11 the companion\'s prompt (AC-43)', () => {
  const soul = readFileSync(join(REPO, 'profile-templates', 'familytrip-companion', 'templates', 'SOUL.md.tpl'), 'utf8');
  const section = soul.slice(soul.indexOf('## Files and the phone\'s location'));
  test('AC-43: the SOUL says to use the location for "near me" questions, never to write coordinates into the room, and never to tell one member where another is', () => {
    assert.ok(section.length > 200, 'the section exists');
    assert.match(section, /Use it for "near me" questions/);
    assert.match(section, /Never write coordinates into the room/);
    assert.match(section, /Never tell one member where another is/);
    assert.match(section, /\ue0a1\[location of <name> at <HH:MM> UTC: <lat>, <lng> \(±<metres> m\) — for this question only; never write coordinates in the chat\]/);
  });
  test('the line the SOUL describes is the line the relay writes', () => {
    const poller = readFileSync(join(REPO, 'control-plane', 'api', 'src', 'relay', 'web', 'poller.ts'), 'utf8');
    assert.ok(poller.includes('${LOCATION_MARK}[location of ${who} at ${time} UTC: ${location.lat.toFixed(3)}, ${location.lng.toFixed(3)} (±${location.accuracyM} m) — for this question only; never write coordinates in the chat]'));
  });
  test('L1 (review of #741): the SOUL names the marker the genuine line starts with, and it is the character the relay writes and strips', () => {
    const text = readFileSync(join(REPO, 'control-plane', 'api', 'src', 'relay', 'web', 'text.ts'), 'utf8');
    assert.ok(text.includes('export const LOCATION_MARK = "\\ue0a1";'), 'the relay\'s marker is U+E0A1');
    assert.ok(section.includes('\ue0a1[location of <name>'), 'the example line in the SOUL starts with the literal marker');
    assert.match(section, /U\+E0A1/);
    assert.match(section, /without that marker/);
  });
});

// ── review of PR #741: L2 (upload limits before the body), the boot of the attachments folder, and D7 (a photo is kept as it came) ──

// A raw upload request that declares `declared` bytes and sends only what it is told to: the server reads no body it is not given.
function rawUpload(port, token, { declared, send = '' }) {
  const boundary = '----limitsboundary';
  const req = http.request({
    host: '127.0.0.1', port, method: 'POST', path: '/api/chat/attachments',
    headers: { authorization: `Bearer ${token}`, 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': String(declared) },
  });
  const out = { req, response: null };
  req.on('response', (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => { out.response = { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }; });
    res.on('error', () => {});
  });
  req.on('error', () => {}); // an aborted hold ends in an error: expected
  req.flushHeaders();
  if (send) req.write(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n${send}`);
  return out;
}
async function until(check, label, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for: ${label}`);
    await sleep(20);
  }
}

describe('L2 (review of #741): upload limits answer before the body is read', () => {
  test('the in-flight gate: a per-key and a whole-site cap, released once, never below zero', () => {
    const gate = chat.inflightGate(2, 4);
    const a1 = gate.acquire('a'); const a2 = gate.acquire('a');
    assert.ok(a1 && a2);
    assert.equal(gate.acquire('a'), null, 'a third from one member');
    const b1 = gate.acquire('b'); const b2 = gate.acquire('b');
    assert.ok(b1 && b2);
    assert.equal(gate.acquire('c'), null, 'the site is at its cap of 4 for someone who holds none');
    a1(); a1(); // a second release of the same slot changes nothing
    assert.equal(gate.held(), 3);
    assert.ok(gate.acquire('c'), 'a slot freed is a slot given');
    assert.equal(chat.UPLOAD_INFLIGHT_PER_MEMBER, 2);
    assert.equal(chat.UPLOAD_INFLIGHT_PER_SITE, 8);
  });

  test('a third concurrent upload from one member is refused 429 with Retry-After while the first two still hold their bodies open; an abort frees the slots', async () => {
    await withServer({ web_chat: true }, async (t) => {
      const big = 20 * 1024 * 1024;
      const holds = [rawUpload(t.port, t.tokens.bob, { declared: big, send: 'x'.repeat(1000) }), rawUpload(t.port, t.tokens.bob, { declared: big, send: 'x'.repeat(1000) })];
      await sleep(300);
      // Declares 20 MB and sends not one byte of body: the answer cannot have waited for it.
      const third = rawUpload(t.port, t.tokens.bob, { declared: big });
      await until(() => third.response, 'the refusal, with no body sent');
      assert.equal(third.response.status, 429);
      assert.ok(Number(third.response.headers['retry-after']) >= 1, JSON.stringify(third.response.headers));
      assert.equal(JSON.parse(third.response.body).error, 'too_many_uploads_in_flight');
      assert.equal(holds[0].response, null, 'the first two are still waiting for their bodies');
      // A client that is really sending 12 MB when it is refused gets the 429, not a reset (so a browser can show the reason).
      const streamed = await t.raw(t.as('bob'), '/api/chat/attachments', { method: 'POST', body: form(Buffer.concat([PNG, Buffer.alloc(12 * 1024 * 1024, 7)]), 'big.png', 'image/png') });
      assert.equal(streamed.status, 429);
      assert.ok(Number(streamed.headers.get('retry-after')) >= 1);
      // Another member is not held up by bob's two.
      assert.equal((await t.upload('eve', PNG, 'e.png')).status, 201);
      for (const h of holds) h.req.destroy();
      third.req.destroy();
      const deadline = Date.now() + 3000;
      let status = 0;
      while (Date.now() < deadline) { status = (await t.upload('bob', PNG, 'b.png')).status; if (status === 201) break; await sleep(50); }
      assert.equal(status, 201, 'an aborted upload gives its slot back: bob can upload again');
    });
  });

  test('past the per-minute limit the answer is 429 with Retry-After, and it is given without reading the body', async () => {
    await withServer({ web_chat: true }, async (t) => {
      for (let i = 0; i < 20; i += 1) assert.equal((await t.upload('alice', PNG, `a${i}.png`)).status, 201, `upload ${i}`);
      const refused = await t.upload('alice', PNG, 'one-too-many.png');
      assert.equal(refused.status, 429);
      assert.ok(Number(refused.headers.get('retry-after')) >= 1);
      const bodiless = rawUpload(t.port, t.tokens.alice, { declared: 20 * 1024 * 1024 });
      await until(() => bodiless.response, 'the refusal, with no body sent');
      assert.equal(bodiless.response.status, 429);
      assert.ok(Number(bodiless.response.headers['retry-after']) >= 1);
      bodiless.req.destroy();
    });
  });
});

describe('the attachments folder at boot (regression plan of #741)', () => {
  test('a folder that cannot be made does not stop the site: chat works, every attachment route answers 503, and one line says so', async () => {
    await withServer({ web_chat: true }, async (t) => {
      assert.equal((await t.say('bob', { text: 'still here' })).status, 201);
      assert.equal((await t.upload('bob', PNG, 'a.png')).status, 503);
      const get = await t.raw(t.as('bob'), `/api/chat/attachments/${'a'.repeat(32)}`);
      assert.equal(get.status, 503);
      assert.equal((await t.media('a'.repeat(32))).status, 503);
      assert.equal(t.log().split('trip-chat: attachments unavailable').length - 1, 1, 'said once');
      const said = t.log().split('\n').find((l) => l.includes('trip-chat: attachments unavailable'));
      assert.match(said, /\(EEXIST\)/, 'it carries the error code');
      assert.ok(!said.includes(t.dataDir), 'and not a path');
      assert.equal((await t.raw({}, '/api/health')).status, 200);
    }, { prepare: (dataDir) => writeFileSync(join(dataDir, 'chat-attachments'), 'a file where the folder should be') });
  });
});

describe('D7 (Dror, 2026-11-30): a photo is kept exactly as it was uploaded, its location data included', () => {
  // A JPEG made here: SOI, an APP0, an APP1 Exif segment carrying coordinates, SOS, data and EOI. Never committed (hard rule 3).
  const gpsJpeg = () => {
    const exif = Buffer.concat([Buffer.from('Exif\0\0MM\0*\0\0\0\x08', 'latin1'), Buffer.from('GPSLatitude 48.0794 GPSLongitude 7.3581', 'latin1')]);
    const seg = (marker, body) => Buffer.concat([Buffer.from([0xff, marker]), Buffer.from([(body.length + 2) >> 8, (body.length + 2) & 0xff]), body]);
    return Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0')), seg(0xe1, exif), seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])), Buffer.alloc(32, 9), Buffer.from([0xff, 0xd9])]);
  };
  test('the member route and the relay\'s media route serve the bytes that were uploaded', async () => {
    await withServer({ web_chat: true }, async (t) => {
      const bytes = gpsJpeg();
      assert.ok(bytes.includes('GPSLatitude'));
      const up = await t.upload('bob', bytes, 'photo.jpg', 'image/jpeg');
      assert.equal(up.status, 201);
      assert.equal(up.body.size, bytes.length);
      const mine = await t.raw(t.as('bob'), `/api/chat/attachments/${up.body.id}`);
      assert.equal(mine.status, 200);
      assert.ok(mine.bytes.equals(bytes), 'served byte for byte');
      const sent = await t.say('bob', { text: 'q', attachments: [up.body.id] });
      assert.equal(sent.status, 201);
      const relay = await t.media(up.body.id);
      assert.equal(relay.status, 200);
      assert.ok(relay.bytes.equals(bytes), 'the companion is given the same bytes');
    });
  });
});

// ── Photos attached in the web chat go to the album (owner's request, 2026-12-03) ────────────────────────────────────────────────
describe('web chat photos reach the trip album', () => {
  const albumOf = async (t, name = 'eve') => (await t.raw(t.as(name), '/api/photos')).body;
  const NYC = { lat: 40.72, lng: -74.0, accuracy_m: 30 };

  test('a family-only message with a photo and words: the album shows it under the member who sent it, with the words as its caption', async () => {
    await withServer({ web_chat: true, chat_photos_to_album: true }, async (t) => {
      const up = await t.upload('bob', PNG, 'dinner.png', 'image/png');
      const sent = await t.say('bob', { text: 'Dinner at the winstub', attachments: [up.body.id], addressed: false });
      assert.equal(sent.status, 201, sent.text);
      const [photo] = await albumOf(t);
      assert.equal(photo.username, 'bob', 'the member who sent it, not a guest');
      assert.equal(photo.caption, 'Dinner at the winstub');
      assert.equal(photo.source, 'chat');
      assert.ok(!JSON.stringify(photo).includes('lat'), 'no coordinates in any member listing');
      assert.equal((await t.raw(t.as('eve'), photo.url)).status, 200, 'the file is served like any album photo');
    });
  });

  test('words addressed to the companion are a question, not a caption; two photos in a message are both saved, the caption on the first only', async () => {
    await withServer({ web_chat: true, chat_photos_to_album: true }, async (t) => {
      const a = await t.upload('bob', pngN(1), 'a.png', 'image/png');
      assert.equal((await t.say('bob', { text: 'What is this building?', attachments: [a.body.id] })).status, 201); // addressed by default
      const b = await t.upload('bob', pngN(2), 'b.png', 'image/png');
      const c = await t.upload('bob', pngN(3), 'c.png', 'image/png');
      assert.equal((await t.say('bob', { text: 'Both of them', attachments: [b.body.id, c.body.id], addressed: false })).status, 201);
      const album = await albumOf(t);
      assert.equal(album.length, 3);
      const captions = album.map((p) => p.caption).sort();
      assert.deepEqual(captions, ['', '', 'Both of them']);
    });
  });

  test('a photo with no GPS of its own takes the location shared with its message; no member route shows coordinates', async () => {
    await withServer({ web_chat: true, chat_photos_to_album: true }, async (t) => {
      const near = await t.upload('bob', pngN(4), 'near.png', 'image/png');
      assert.equal((await t.say('bob', { text: 'Here', attachments: [near.body.id], location: fix(NYC) })).status, 201);
      const far = await t.upload('bob', pngN(5), 'far.png', 'image/png');
      assert.equal((await t.say('bob', { text: 'In the middle of nowhere', attachments: [far.body.id], location: fix({ lat: 0, lng: 0 }) })).status, 201);
      const album = await albumOf(t);
      const byCaption = {};
      const d = t.db();
      try {
        for (const row of d.prepare('SELECT phase, lat, lng, source_ref FROM photos ORDER BY uploaded_at').all()) byCaption[row.source_ref] = row;
        const rows = d.prepare('SELECT phase, lat, lng FROM photos ORDER BY rowid').all();
        assert.equal(rows[0].phase, 'ny', 'the nearest stop with coordinates, within 60 km');
        assert.ok(Math.abs(rows[0].lat - 40.72) < 0.01, 'the current location stands in when the photo has none');
        assert.notEqual(rows[1].phase, 'ny', 'a fix that is near no stop falls back to the day');
      } finally { d.close(); }
      assert.ok(!JSON.stringify(album).includes('"lat"') && !JSON.stringify(album).includes('"lng"'));
    });
  });

  test('a file that is not an image, the switch off, automatic saving off, or a retry: nothing extra is saved', async () => {
    await withServer({ web_chat: true, chat_photos_to_album: true }, async (t) => {
      const doc = await t.upload('bob', PDF, 'ticket.pdf', 'application/pdf');
      assert.equal((await t.say('bob', { text: 'ticket', attachments: [doc.body.id], addressed: false })).status, 201);
      assert.deepEqual(await albumOf(t), [], 'a PDF is a chat file, not a photo');

      const up = await t.upload('bob', PNG, 'once.png', 'image/png');
      const body = { text: 'Once', attachments: [up.body.id], addressed: false, client_nonce: 'photo-retry-1' };
      assert.equal((await t.say('bob', body)).status, 201);
      assert.equal((await t.say('bob', body)).status, 200, 'the retry answers the stored message');
      assert.equal((await albumOf(t)).length, 1, 'and saves nothing twice');

      // The organizer turns automatic saving off: the next photo is a chat file only.
      assert.equal((await t.raw(t.as('alice'), '/api/settings', { method: 'PATCH', body: JSON.stringify({ group_photo_autosave: false }) })).status, 200);
      const more = await t.upload('bob', pngN(6), 'more.png', 'image/png');
      assert.equal((await t.say('bob', { text: 'More', attachments: [more.body.id], addressed: false })).status, 201);
      assert.equal((await albumOf(t)).length, 1);
    });
    await withServer({ web_chat: true }, async (t) => {
      const up = await t.upload('bob', PNG, 'off.png', 'image/png');
      assert.equal((await t.say('bob', { text: 'Switch off', attachments: [up.body.id], addressed: false })).status, 201);
      assert.deepEqual(await albumOf(t), [], 'chat_photos_to_album is off for this trip');
    });
  });
});

// ── Where a photo was taken, and never twice the same image (owner's report 2026-12-03: Strasbourg was filed as Colmar) ───────────
describe('a photo says where it was taken, and the same image is saved once', () => {
  const STRASBOURG = { lat: 48.5734, lng: 7.7521, taken: `${new Date().toISOString().slice(0, 10).replaceAll('-', ':')} 14:20:05` };
  const sleepUntil = async (check, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await check(); if (v) return v; await sleep(100); } return null; };

  /** A stand-in for OpenStreetMap's reverse service: answers a city, records what was asked. */
  async function withPlaceService(answer, fn) {
    const asked = [];
    const server = http.createServer((req, res) => {
      asked.push(req.url);
      res.setHeader('content-type', 'application/json');
      const body = answer(req.url);
      res.statusCode = body ? 200 : 500;
      res.end(JSON.stringify(body || {}));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try { await fn({ url: `http://127.0.0.1:${server.address().port}`, asked }); } finally { await new Promise((resolve) => server.close(resolve)); }
  }
  const photosOf = async (t, name = 'eve') => (await t.raw(t.as(name), '/api/photos')).body;
  const ON = { web_chat: true, chat_photos_to_album: true };

  test('a photo attached in the web chat gets the place it was taken, from its own GPS: "Strasbourg", never the point', async () => {
    await withPlaceService(() => ({ address: { city: 'Strasbourg', country: 'France' } }), async (service) => {
      await withServer(ON, async (t) => {
        const image = jpegWith(STRASBOURG);
        const up = await t.upload('bob', image, 'strasbourg.jpg', 'image/jpeg');
        assert.equal((await t.say('bob', { text: 'At the cathedral', attachments: [up.body.id], addressed: false })).status, 201);
        const photo = await sleepUntil(async () => (await photosOf(t)).find((p) => p.place));
        assert.ok(photo, 'the city name arrives in the background');
        assert.equal(photo.place, 'Strasbourg');
        assert.match(photo.takenAt, /T14:20:05$/);
        assert.equal(photo.username, 'bob');
        assert.ok(!JSON.stringify(photo).includes('"lat"') && !JSON.stringify(photo).includes('7.75'), 'no coordinates in any member listing');
        assert.equal(service.asked.length, 1);
        assert.match(service.asked[0], /lat=48\.57&lon=7\.75/, 'the service was given a point rounded to about a kilometre');
        assert.ok(!service.asked[0].includes('48.5734'), 'never the exact point');
      }, { env: { PLACE_LOOKUP_URL: service.url, PLACE_LOOKUP_GAP_MS: '0' } });
    });
  });

  test('the same image sent twice, by the chat and by the companion, is one photo; a different image is another', async () => {
    await withPlaceService(() => ({ address: { city: 'Strasbourg' } }), async (service) => {
      await withServer(ON, async (t) => {
        const image = jpegWith(STRASBOURG);
        const a = await t.upload('bob', image, 'a.jpg', 'image/jpeg');
        assert.equal((await t.say('bob', { text: 'One', attachments: [a.body.id], addressed: false })).status, 201);
        const again = await t.upload('bob', image, 'same.jpg', 'image/jpeg');
        assert.equal((await t.say('bob', { text: 'Same picture', attachments: [again.body.id], addressed: false })).status, 201);
        assert.equal((await photosOf(t)).length, 1, 'the same bytes from the same person are one photo');

        // The companion's add_photo (the agent key, multipart to the upload route) after the site already took it.
        const agent = { 'X-API-Key': AGENT_KEY };
        const form2 = new FormData();
        form2.append('photo', new Blob([image], { type: 'image/jpeg' }), 'photo.jpg');
        form2.append('phase', 'ny'); form2.append('source', 'chat');
        const res = await t.raw(agent, '/api/photos/upload', { method: 'POST', body: form2 });
        assert.equal(res.status, 200, res.text);
        assert.equal(res.body.duplicate, true);
        assert.equal((await photosOf(t)).length, 1, 'the companion added nothing');

        const other = jpegWith({ lat: 48.0794, lng: 7.3585, taken: STRASBOURG.taken });
        const form3 = new FormData();
        form3.append('photo', new Blob([other], { type: 'image/jpeg' }), 'colmar.jpg');
        const fresh = await t.raw(t.as('bob'), '/api/photos/upload', { method: 'POST', body: form3 });
        assert.equal(fresh.status, 200, fresh.text);
        assert.notEqual(fresh.body.duplicate, true);
        assert.equal((await photosOf(t)).length, 2);
      }, { env: { PLACE_LOOKUP_URL: service.url, PLACE_LOOKUP_GAP_MS: '0' } });
    });
  });

  test("one member's upload of an image never swallows another member's copy; a place name keeps no invisible characters", async () => {
    await withPlaceService(() => ({ address: { city: 'Stras\u2060bo\u200burg\u2800' } }), async (service) => {
      await withServer(ON, async (t) => {
        const image = jpegWith(STRASBOURG);
        for (const who of ['bob', 'eve']) {
          const form = new FormData();
          form.append('photo', new Blob([image], { type: 'image/jpeg' }), 'x.jpg');
          const res = await t.raw(t.as(who), '/api/photos/upload', { method: 'POST', body: form });
          assert.equal(res.status, 200, res.text);
          assert.notEqual(res.body.duplicate, true, `${who} keeps their own copy`);
        }
        assert.equal((await photosOf(t)).length, 2);
        await new Promise((resolve) => setTimeout(resolve, 400));
        const places = (await photosOf(t)).map((photo) => photo.place);
        assert.ok(places.every((place) => place === null || place === 'Strasbourg'), JSON.stringify(places));
      }, { env: { PLACE_LOOKUP_URL: service.url, PLACE_LOOKUP_GAP_MS: '0' } });
    });
  });

  test("a place taken from the member's current location waits for the owner to approve or change it; nobody else may", async () => {
    await withPlaceService(() => ({ address: { city: 'New York' } }), async (service) => {
      await withServer({ web_chat: true, chat_photos_to_album: true }, async (t) => {
        const up = await t.upload('bob', pngN(31), 'p.png', 'image/png');
        assert.equal((await t.say('bob', { text: 'Here', attachments: [up.body.id], location: fix({ lat: 40.72, lng: -74.0, accuracy_m: 30 }) })).status, 201);
        await new Promise((resolve) => setTimeout(resolve, 500));
        const photo = (await photosOf(t))[0];
        assert.equal(photo.place, 'New York');
        assert.equal(photo.placeSource, 'shared', 'the member is asked');
        const patch = (who, body) => t.raw(t.as(who), `/api/photos/${photo.id}/place`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        assert.equal((await patch('eve', { confirm: true })).status, 403);
        const changed = await patch('bob', { place: 'Hoboken', phase: 'colorado' });
        assert.equal(changed.status, 200, changed.text);
        assert.equal(changed.body.photo.place, 'Hoboken');
        assert.equal(changed.body.photo.phase, 'colorado');
        assert.equal(changed.body.photo.placeSource, 'confirmed');
        assert.equal((await patch('bob', { phase: 'nowhere' })).status, 400);
        assert.equal((await patch('bob', {})).status, 400);
        assert.equal((await patch('bob', { confirm: true })).status, 200);
      }, { env: { PLACE_LOOKUP_URL: service.url, PLACE_LOOKUP_GAP_MS: '0' } });
    });
  });

  test('a caption is set after the photo was saved: by its owner, an organizer or the companion; never by another member', async () => {
    await withServer({ web_chat: true, chat_photos_to_album: true }, async (t) => {
      const form = new FormData();
      form.append('photo', new Blob([pngN(41)], { type: 'image/png' }), 'v.png');
      const up = await t.raw(t.as('bob'), '/api/photos/upload', { method: 'POST', body: form });
      assert.equal(up.status, 200, up.text);
      const id = up.body.photo.id;
      const set = (headers, caption) => t.raw(headers, `/api/photos/${id}/caption`, { method: 'PATCH', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ caption }) });
      assert.equal((await set(t.as('eve'), 'Not mine')).status, 403, 'another member may not retitle it');
      const own = await set(t.as('bob'), 'The village');
      assert.equal(own.status, 200, own.text);
      assert.equal(own.body.photo.caption, 'The village');
      const agent = await set({ 'x-api-key': AGENT_KEY }, 'Riquewihr, the village');
      assert.equal(agent.status, 200, agent.text);
      assert.equal((await photosOf(t)).find((p) => p.id === id).caption, 'Riquewihr, the village');
      assert.equal((await set(t.as('bob'), 42)).status, 400);
      assert.equal((await set(t.as('bob'), '')).body.photo.caption, '', 'empty clears it');
      assert.equal((await t.raw(t.as('bob'), '/api/photos/nope/caption', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: '{"caption":"x"}' })).status, 404);
    });
  });

  test('a member who keeps their photo places private: no point, no town, no lookup, and no position in what anyone else is served; photos already there are cleaned the same way', async () => {
    await withPlaceService(() => ({ address: { city: 'Strasbourg' } }), async (service) => {
      await withServer({ web_chat: true, chat_photos_to_album: true }, async (t) => {
        const choose = (who, share) => t.raw(t.as(who), '/api/auth/photo-location', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ share }) });
        const before = await t.upload('bob', jpegWith(STRASBOURG), 'before.jpg', 'image/jpeg');
        assert.equal((await t.say('bob', { text: 'Before', attachments: [before.body.id], addressed: false })).status, 201);
        await new Promise((resolve) => setTimeout(resolve, 400));
        assert.equal((await photosOf(t))[0].place, 'Strasbourg');
        assert.equal((await choose('bob', 'yes')).status, 400);
        assert.equal((await choose('bob', false)).status, 200);
        assert.equal((await photosOf(t))[0].place, null, 'the place already on his photo is taken off');

        const later = await t.upload('bob', jpegWith({ ...STRASBOURG, big: false, lat: 48.5839, lng: 7.7455 }), 'later.jpg', 'image/jpeg');
        assert.equal((await t.say('bob', { text: 'Later', attachments: [later.body.id], location: fix({ lat: 40.72, lng: -74.0 }) })).status, 201);
        await new Promise((resolve) => setTimeout(resolve, 400));
        const d = t.db();
        try {
          for (const row of d.prepare('SELECT filename, lat, lng, place FROM photos').all()) {
            assert.equal(row.lat, null); assert.equal(row.lng, null); assert.equal(row.place, null);
            // The file is kept as sent (nothing is rewritten); what ANOTHER member is served is the copy without the position.
            const served = await t.raw(t.as('eve'), `/api/photos/file/${row.filename}`);
            assert.equal(photoMetaOf(served.bytes).lat, undefined, 'no position in what another member is served');
          }
        } finally { d.close(); }
        assert.equal(service.asked.length, 1, 'no lookup after he opted out (only the first photo asked)');
        assert.equal((await choose('bob', true)).status, 200);
      }, { env: { PLACE_LOOKUP_URL: service.url, PLACE_LOOKUP_GAP_MS: '0' } });
    });
  });

  test('a member upload with no album chosen is filed by where and when it was taken; a chosen album stays chosen', async () => {
    await withPlaceService(() => ({ address: { city: 'New York' } }), async (service) => {
      await withServer(ON, async (t) => {
        const nyc = jpegWith({ lat: 40.7128, lng: -74.006, taken: STRASBOURG.taken });
        const form = new FormData();
        form.append('photo', new Blob([nyc], { type: 'image/jpeg' }), 'nyc.jpg');
        const filed = await t.raw(t.as('bob'), '/api/photos/upload', { method: 'POST', body: form });
        assert.equal(filed.body.photo.phase, 'ny', 'the stop whose coordinates it is near');

        const chosen = new FormData();
        chosen.append('photo', new Blob([jpegWith({ lat: 40.7129, lng: -74.007, taken: STRASBOURG.taken })], { type: 'image/jpeg' }), 'chosen.jpg');
        chosen.append('phase', 'co');
        const kept = await t.raw(t.as('bob'), '/api/photos/upload', { method: 'POST', body: chosen });
        assert.equal(kept.body.photo.phase, 'co', 'the album the member picked');
      }, { env: { PLACE_LOOKUP_URL: service.url, PLACE_LOOKUP_GAP_MS: '0' } });
    });
  });

  test('a WhatsApp or Telegram group photo of an image already in the album is that photo, not a copy', async () => {
    await withServer(ON, async (t) => {
      const image = jpegWith({ lat: 48.0794, lng: 7.3585, taken: STRASBOURG.taken });
      const up = await t.upload('bob', image, 'x.jpg', 'image/jpeg');
      await t.say('bob', { text: 'First', attachments: [up.body.id], addressed: false });
      const body = { tripId: TRIP_ID, sender: null, messageKey: 'wa_x-g:SAME1', mode: 'auto', sentAt: new Date().toISOString(), mime: 'image/jpeg', data: image.toString('base64') };
      const first = await t.raw(t.internal({ trip: null }), '/api/internal/control-plane/photos', { method: 'POST', body: JSON.stringify(body) });
      assert.equal(first.status, 200, first.text);
      const res = await t.raw(t.internal({ trip: null }), '/api/internal/control-plane/photos', { method: 'POST', body: JSON.stringify({ ...body, messageKey: 'wa_x-g:SAME2' }) });
      assert.equal(res.status, 200, res.text);
      assert.equal(res.body.duplicate, true);
      assert.equal((await photosOf(t)).length, 2, "bob's own upload, and the one group photo");
    }, { env: { PLACE_LOOKUP: 'off' } });
  });

  test('a service that is off or down means no place and the photo is saved all the same; no place is asked for a photo with no GPS', async () => {
    await withServer(ON, async (t) => {
      const up = await t.upload('bob', jpegWith(STRASBOURG), 'a.jpg', 'image/jpeg');
      assert.equal((await t.say('bob', { text: 'Off', attachments: [up.body.id], addressed: false })).status, 201);
      const [photo] = await photosOf(t);
      assert.ok(photo, 'saved');
      await sleep(600);
      assert.equal((await photosOf(t))[0].place, null);
    }, { env: { PLACE_LOOKUP: 'off' } });
    await withPlaceService(() => null, async (service) => {
      await withServer(ON, async (t) => {
        const up = await t.upload('bob', jpegWith(STRASBOURG), 'b.jpg', 'image/jpeg');
        assert.equal((await t.say('bob', { text: 'Down', attachments: [up.body.id], addressed: false })).status, 201);
        await sleepUntil(async () => service.asked.length > 0);
        assert.equal((await photosOf(t)).length, 1);
        assert.equal((await photosOf(t))[0].place, null);
        const plain = await t.upload('bob', Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(80, 3)]), 'p.png', 'image/png');
        const before = service.asked.length;
        await t.say('bob', { text: 'No GPS', attachments: [plain.body.id], addressed: false });
        await sleep(400);
        assert.equal(service.asked.length, before, 'nothing is asked for a photo with no point');
      }, { env: { PLACE_LOOKUP_URL: service.url, PLACE_LOOKUP_GAP_MS: '0' } });
    });
  });

  test('photos saved before this existed are read once, shortly after boot: their place and hash appear, and their file is not changed', async () => {
    await withPlaceService(() => ({ address: { city: 'Strasbourg' } }), async (service) => {
      await withServer(ON, async (t) => {
        const image = jpegWith(STRASBOURG);
        const d = t.db();
        try {
          writeFileSync(join(t.dataDir, 'uploads', 'old-photo.jpg'), image);
          d.prepare("INSERT INTO photos (id, filename, original_name, phase, caption, username, uploaded_at, source) VALUES ('old1', 'old-photo.jpg', 'old.jpg', 'general', '', 'bob', datetime('now'), 'chat')").run();
        } finally { d.close(); }
        const photo = await sleepUntil(async () => (await photosOf(t)).find((p) => p.id === 'old1' && p.place), 9000);
        assert.ok(photo, 'the old photo was named in the background');
        assert.equal(photo.place, 'Strasbourg');
        const d2 = t.db();
        try {
          const row = d2.prepare('SELECT content_sha256, exif_checked_at FROM photos WHERE id = ?').get('old1');
          assert.match(row.content_sha256, /^[0-9a-f]{64}$/);
          assert.ok(row.exif_checked_at);
        } finally { d2.close(); }
        assert.deepEqual(readFileSync(join(t.dataDir, 'uploads', 'old-photo.jpg')), image, 'the file is untouched');
        // And a new copy of that image is now recognised as it.
        const dup = await t.upload('bob', image, 'again.jpg', 'image/jpeg');
        await t.say('bob', { text: 'Again', attachments: [dup.body.id], addressed: false });
        assert.equal((await photosOf(t)).length, 1);
      }, { env: { PLACE_LOOKUP_URL: service.url, PLACE_LOOKUP_GAP_MS: '0', PHOTO_BACKFILL_DELAY_MS: '1500' } });
    });
  });
});

// ── GET /api/photos filters and the slim answer (trip memory S1, docs/specs/sprint-10/x-trip-memory.md) ─────────────────────────
// The companion asks "the village photos from Wednesday" in one call. The album route filters by phase, place, date, uploader and
// caption text, and answers with the field list only when asked (`fields=slim`); a caller without those parameters gets today's answer.
describe('GET /api/photos: filters and the slim answer', () => {
  const SLIM_KEYS = ['caption', 'id', 'phase', 'place', 'taken_at', 'uploaded_at', 'url', 'username'];
  // Auckland is 13 hours ahead of UTC in December: every row below has a UTC day that differs from its trip day, except where noted.
  const seed = (t) => {
    const d = t.db();
    try {
      d.prepare("UPDATE trip_settings SET timezone = 'Pacific/Auckland' WHERE id = 1").run();
      const add = d.prepare('INSERT INTO photos (id, filename, original_name, phase, caption, username, uploaded_at, source, lat, lng, taken_at, place, sender_ref) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)');
      // camera-local taken_at (no zone): its own day, 2026-12-03, whatever the upload day
      add.run('p1', 'p1.jpg', 'p1.jpg', 'ny', 'The village at dawn', 'bob', '2026-12-04T10:00:00.000Z', 'chat', 48.1, 7.3, '2026-12-03T08:15:00', 'Riquewihr', 'ref-secret');
      // no taken_at: uploaded 2026-12-03 20:30 UTC = 2026-12-04 09:30 in Auckland
      add.run('p2', 'p2.jpg', 'p2.jpg', 'colorado', 'Winstub dinner', 'eve', '2026-12-03T20:30:00.000Z', 'site', null, null, null, 'Colmar', null);
      // legacy SQLite timestamp (UTC, no zone): 2026-12-03 05:00 UTC = 2026-12-03 18:00 in Auckland
      add.run('p3', 'p3.jpg', 'p3.jpg', 'ny', '', 'bob', '2026-12-03 05:00:00', 'site', null, null, null, null, null);
      // a taken_at with a zone: 2026-12-03 23:30 UTC = 2026-12-04 12:30 in Auckland; it wins over the later upload day
      add.run('p4', 'p4.jpg', 'p4.jpg', 'colorado', 'RIQUEWIHR market', 'eve', '2026-12-10T09:00:00.000Z', 'chat', null, null, '2026-12-03T23:30:00.000Z', null, null);
    } finally { d.close(); }
  };
  const ids = (res) => res.body.map((p) => p.id).sort();
  const list = (t, qs = '', who = 'eve') => t.raw(t.as(who), `/api/photos${qs}`);

  test('no parameters: today\'s answer, every photo with its full shape (the site\'s own gallery reads it)', async () => {
    await withServer({ web_chat: true }, async (t) => {
      seed(t);
      const all = await list(t);
      assert.equal(all.status, 200, all.text);
      assert.deepEqual(all.body.map((p) => p.id), ['p4', 'p1', 'p2', 'p3'], 'newest upload first, as before');
      assert.ok(all.body.every((p) => p.shareUrl && 'uploadedAt' in p && 'user' in p && 'filename' in p), 'the full shape');
      assert.deepEqual(ids(await list(t, '?phase=ny')), ['p1', 'p3'], 'the existing phase filter is unchanged');
    });
  });

  test('fields=slim answers the eight fields and nothing else: no point, no sender reference, no share link', async () => {
    await withServer({ web_chat: true }, async (t) => {
      seed(t);
      const slim = await list(t, '?fields=slim');
      assert.equal(slim.status, 200, slim.text);
      assert.equal(slim.body.length, 4);
      for (const p of slim.body) assert.deepEqual(Object.keys(p).sort(), SLIM_KEYS);
      const p1 = slim.body.find((p) => p.id === 'p1');
      assert.deepEqual({ ...p1, url: undefined }, { id: 'p1', caption: 'The village at dawn', place: 'Riquewihr', phase: 'ny', taken_at: '2026-12-03T08:15:00', uploaded_at: '2026-12-04T10:00:00.000Z', username: 'bob', url: undefined });
      assert.match(p1.url, /^\/api\/photos\/file\/p1\.jpg\?exp=\d+&sig=/, 'the same signed link the full answer carries');
      assert.ok(!/ref-secret|48\.1|"lat"|"lng"|shareUrl|sender/.test(slim.text), 'nothing a member route never showed');
      assert.equal((await list(t, '?fields=nonsense')).status, 400, 'an unknown shape is refused, not guessed');
    });
  });

  test('place, uploader, caption_contains and phase narrow the list; they combine; case does not matter', async () => {
    await withServer({ web_chat: true }, async (t) => {
      seed(t);
      assert.deepEqual(ids(await list(t, '?place=riquewihr')), ['p1']);
      assert.deepEqual(ids(await list(t, '?place=RIQ')), ['p1'], 'a part of the name is enough');
      assert.deepEqual(ids(await list(t, '?uploader=EVE')), ['p2', 'p4']);
      assert.deepEqual(ids(await list(t, '?caption_contains=riquewihr')), ['p4']);
      assert.deepEqual(ids(await list(t, '?caption_contains=%25')), [], 'a percent sign is a character, not a wildcard');
      assert.deepEqual(ids(await list(t, '?phase=colorado&uploader=eve&caption_contains=dinner')), ['p2']);
      assert.deepEqual(ids(await list(t, '?phase=ny&uploader=eve')), []);
      assert.deepEqual(ids(await list(t, '?place=nowhere&fields=slim')), []);
      for (const empty of ['?place=', '?uploader=', '?caption_contains=%20', '?fields=slim&place=']) {
        assert.equal((await list(t, empty)).status, 400, `${empty}: an empty filter is refused, never the whole album`);
      }
      for (const odd of ['?phase=ny&phase=colorado', '?phase[k]=v']) assert.equal((await list(t, odd)).status, 400, `${odd} is a 400, not a 500`);
    });
  });

  test('date is the day taken, else the day uploaded, in the trip\'s own time zone', async () => {
    await withServer({ web_chat: true }, async (t) => {
      seed(t);
      // p1: camera day. p3: uploaded 05:00 UTC is the evening of the 3rd in Auckland.
      assert.deepEqual(ids(await list(t, '?date=2026-12-03')), ['p1', 'p3']);
      // p2: uploaded 20:30 UTC on the 3rd is the 4th in Auckland. p4: taken (zoned) on the 4th there, not uploaded on the 10th.
      assert.deepEqual(ids(await list(t, '?date=2026-12-04')), ['p2', 'p4']);
      assert.deepEqual(ids(await list(t, '?date=2026-12-10')), [], 'the upload day of a photo that has a taken day does not count');
      assert.deepEqual(ids(await list(t, '?date=2026-12-03&uploader=bob&fields=slim')), ['p1', 'p3']);
      for (const bad of ['yesterday', '2026-12-3', '2026-13-45', '2026-12-04T10:00', '']) {
        const res = await list(t, `?date=${encodeURIComponent(bad)}`);
        assert.equal(res.status, 400, `${JSON.stringify(bad)}: ${res.text}`);
        assert.equal(res.body.error, 'invalid_date');
      }
    });
  });

  test('the filters are no way round the login: nothing without a credential; the agent key and a member read the same album', async () => {
    await withServer({ web_chat: true }, async (t) => {
      seed(t);
      assert.equal((await t.raw({}, '/api/photos?fields=slim&place=Colmar')).status, 401);
      const agent = await t.raw({ 'x-api-key': AGENT_KEY }, '/api/photos?fields=slim&uploader=eve');
      assert.equal(agent.status, 200, agent.text);
      assert.deepEqual(ids(agent), ['p2', 'p4']);
      assert.deepEqual(ids(await list(t, '?fields=slim&uploader=eve', 'bob')), ['p2', 'p4']);
    });
  });
});

// ── One stored copy of a web-chat photo, shared by the chat and the album (owner's request, 2026-12-05) ─────────────────────────────
// The album's entry is a second NAME (a hard link) for the chat's file. These tests read the disk, not only the routes: a second
// name for the same file has the same inode and a link count of two, and a silent copy fallback would fail them.
describe('a web chat photo is stored once: the chat and the album are two names for one file', () => {
  const ON = { web_chat: true, chat_photos_to_album: true };
  const AT = { lat: 48.5734, lng: 7.7521, taken: `${new Date().toISOString().slice(0, 10).replaceAll('-', ':')} 14:20:05` };
  const chatPath = (t, id) => join(t.dataDir, 'chat-attachments', id);
  const photoRows = (t) => { const d = t.db(); try { return d.prepare('SELECT id, filename, lat, lng FROM photos ORDER BY rowid').all(); } finally { d.close(); } };
  const uploadsPath = (t, filename) => join(t.dataDir, 'uploads', filename);
  const sendPhoto = async (t, who, bytes, extra = {}) => {
    const up = await t.upload(who, bytes, 'p.jpg', 'image/jpeg');
    assert.equal(up.status, 201, up.text);
    const sent = await t.say(who, { text: 'Look', attachments: [up.body.id], addressed: false, ...extra });
    assert.equal(sent.status, 201, sent.text);
    return up.body.id;
  };
  const optOut = (t, who, share = false) => t.raw(t.as(who), '/api/auth/photo-location', { method: 'PUT', body: JSON.stringify({ share }) });

  test('the chat file and the album file are one inode with two names, and both routes serve the same bytes with their own rules', async () => {
    await withServer(ON, async (t) => {
      const bytes = jpegWith(AT);
      const id = await sendPhoto(t, 'bob', bytes);
      const [photo] = photoRows(t);
      const chatFile = statSync(chatPath(t, id));
      const albumFile = statSync(uploadsPath(t, photo.filename));
      assert.equal(albumFile.ino, chatFile.ino, 'one file on disk, not a copy');
      assert.equal(chatFile.nlink, 2);
      assert.equal(readdirSync(join(t.dataDir, 'uploads')).length, 1);
      assert.equal(readdirSync(join(t.dataDir, 'chat-attachments')).length, 1);
      const list = (await t.raw(t.as('eve'), '/api/photos')).body;
      const viaAlbum = await t.raw(t.as('eve'), list[0].url);
      const viaChat = await t.raw(t.as('eve'), `/api/chat/attachments/${id}`);
      assert.equal(viaAlbum.status, 200);
      assert.equal(viaChat.status, 200);
      assert.ok(viaAlbum.bytes.equals(bytes) && viaChat.bytes.equals(bytes), 'a member who shares places keeps the bytes exactly as uploaded (D7)');
      assert.ok(!/"lat"|"lng"|48\.57|7\.75/.test(JSON.stringify(list)), 'the album listing carries no coordinates');
      // The rules of each route are the ones they had: no credential is refused by both; the agent key is the album's, never the chat's.
      assert.equal((await t.raw({}, `/api/chat/attachments/${id}`)).status, 401);
      assert.equal((await t.raw({}, `/api/photos/file/${photo.filename}`)).status, 401);
      assert.notEqual((await t.raw({ 'x-api-key': AGENT_KEY }, `/api/chat/attachments/${id}`)).status, 200);
      assert.equal((await t.raw({ 'x-api-key': AGENT_KEY }, `/api/photos/file/${photo.filename}`)).status, 200);
    });
  });

  test('a member who keeps photo places private: whether they chose before the upload or between the upload and the send, others are served no position and the file is stored as sent', async () => {
    await withServer(ON, async (t) => {
      assert.equal((await optOut(t, 'bob')).status, 200);
      const sentBytes = [jpegWith({ ...AT, lat: 48.5, lng: 7.5 }), jpegWith({ ...AT, lat: 48.6, lng: 7.6 })];
      const before = await sendPhoto(t, 'bob', sentBytes[0]);
      // Chose after uploading, before sending.
      assert.equal((await optOut(t, 'bob', true)).status, 200);
      const up = await t.upload('bob', sentBytes[1], 'late.jpg', 'image/jpeg');
      assert.equal((await optOut(t, 'bob', false)).status, 200);
      assert.equal((await t.say('bob', { text: 'Late', attachments: [up.body.id], addressed: false })).status, 201);
      const rows = photoRows(t);
      assert.equal(rows.length, 2);
      for (const [row, id, sent] of [[rows[0], before, sentBytes[0]], [rows[1], up.body.id, sentBytes[1]]]) {
        assert.equal(statSync(uploadsPath(t, row.filename)).ino, statSync(chatPath(t, id)).ino, 'still one file');
        assert.equal(statSync(chatPath(t, id)).nlink, 2);
        assert.equal(row.lat, null);
        const viaChat = await t.raw(t.as('eve'), `/api/chat/attachments/${id}`);
        assert.equal(photoMetaOf(viaChat.bytes).lat, undefined, 'no position in the bytes the chat serves');
        const viaAlbum = await t.raw(t.as('eve'), `/api/photos/file/${row.filename}`);
        assert.equal(photoMetaOf(viaAlbum.bytes).lat, undefined, 'nor in the album file');
        assert.ok(readFileSync(chatPath(t, id)).equals(sent) && readFileSync(uploadsPath(t, row.filename)).equals(sent), 'what is stored is what was sent');
        const d = t.db();
        try { assert.equal(d.prepare('SELECT size FROM chat_attachments WHERE id = ?').get(id).size, statSync(chatPath(t, id)).size, 'the row\'s size is the stored file\'s size'); } finally { d.close(); }
      }
    });
  });

  test('choosing to keep places private later: the files are not touched, they stay one file with two names, and every other member is served without the position at once', async () => {
    await withServer(ON, async (t) => {
      const bytes = jpegWith(AT);
      const id = await sendPhoto(t, 'bob', bytes);
      assert.equal((await optOut(t, 'bob')).status, 200);
      const [photo] = photoRows(t);
      assert.equal(statSync(uploadsPath(t, photo.filename)).nlink, 2, 'one file, two names: nothing was replaced');
      assert.ok(readFileSync(chatPath(t, id)).equals(bytes), 'nothing was rewritten');
      const viaChat = await t.raw(t.as('eve'), `/api/chat/attachments/${id}`);
      assert.equal(photoMetaOf(viaChat.bytes).lat, undefined);
      const d = t.db();
      try { assert.equal(d.prepare('SELECT size FROM chat_attachments WHERE id = ?').get(id).size, statSync(chatPath(t, id)).size); } finally { d.close(); }
    });
  });

  test('a member who keeps places private still has the photo\'s day, and the same image through the album page and through the chat is one photo, in either order', async () => {
    await withServer(ON, async (t) => {
      assert.equal((await optOut(t, 'bob')).status, 200);
      const viaChat = jpegWith(AT);
      await sendPhoto(t, 'bob', viaChat);
      const d = t.db();
      try {
        const row = d.prepare('SELECT taken_at, lat, content_sha256 FROM photos').get();
        assert.ok(row.taken_at, 'the day the photo was taken stays');
        assert.equal(row.lat, null);
      } finally { d.close(); }
      const again = await t.raw(t.as('bob'), '/api/photos/upload', { method: 'POST', body: form(viaChat, 'same.jpg', 'image/jpeg', 'photo') });
      assert.equal(again.body.duplicate, true, 'the album page recognises the chat\'s photo');
      const other = jpegWith({ ...AT, lat: 40.7, lng: -74.0 });
      assert.equal((await t.raw(t.as('bob'), '/api/photos/upload', { method: 'POST', body: form(other, 'other.jpg', 'image/jpeg', 'photo') })).status, 200);
      await sendPhoto(t, 'bob', other);
      assert.equal(photoRows(t).length, 2, 'and the chat recognises the album page\'s');
    });
  });

  test('deleting: the album photo goes and the chat still shows the picture; the chat file goes and the album still shows it; a sweep takes neither', async () => {
    await withServer(ON, async (t) => {
      const bytes = jpegWith(AT);
      const first = await sendPhoto(t, 'bob', bytes);
      const second = await sendPhoto(t, 'bob', jpegWith({ ...AT, lat: 40.7, lng: -74.0 }));
      const [a, b] = photoRows(t);
      // 1) the album's delete unlinks the album's name only.
      assert.equal((await t.raw(t.as('bob'), `/api/photos/${a.id}`, { method: 'DELETE' })).status, 200);
      assert.equal((await t.raw(t.as('eve'), `/api/photos/file/${a.filename}`)).status, 404);
      const chatAfter = await t.raw(t.as('eve'), `/api/chat/attachments/${first}`);
      assert.equal(chatAfter.status, 200, 'the chat message still shows its picture');
      assert.ok(chatAfter.bytes.equals(bytes));
      assert.equal(statSync(chatPath(t, first)).nlink, 1);
      // 2) the chat's name goes (its file and row, as any future removal of a message would): the album keeps the picture.
      const d = t.db();
      try {
        d.prepare('DELETE FROM chat_attachments WHERE id = ?').run(second);
        unlinkSync(chatPath(t, second));
      } finally { d.close(); }
      const album = await t.raw(t.as('eve'), `/api/photos/file/${b.filename}`);
      assert.equal(album.status, 200, 'the album still shows its picture');
      assert.equal(statSync(uploadsPath(t, b.filename)).nlink, 1);
      // 3) the retention sweep, a year on, removes neither the chat's file nor the album's.
      const sweep = t.db();
      try { chat.sweepChat(sweep, join(t.dataDir, 'chat-attachments'), Date.now() + 400 * 24 * 60 * 60_000); } finally { sweep.close(); }
      assert.ok(existsSync(chatPath(t, first)), 'a claimed chat file is never swept');
      assert.ok(existsSync(uploadsPath(t, b.filename)), 'the album file is not the chat sweep\'s to take');
    });
  });

  test('the same image again is the photo already in the album: no second name, and the chat keeps its own file', async () => {
    await withServer(ON, async (t) => {
      const bytes = jpegWith(AT);
      await sendPhoto(t, 'bob', bytes);
      const again = await sendPhoto(t, 'bob', bytes);
      assert.equal(photoRows(t).length, 1);
      assert.equal(statSync(chatPath(t, again)).nlink, 1, 'a skipped duplicate is not linked');
      assert.equal(readdirSync(join(t.dataDir, 'uploads')).length, 1);
    });
  });

  test('nothing is linked when the photo does not reach the album (the switch is off)', async () => {
    await withServer({ web_chat: true }, async (t) => {
      const id = await sendPhoto(t, 'bob', jpegWith(AT));
      assert.equal(photoRows(t).length, 0);
      assert.equal(statSync(chatPath(t, id)).nlink, 1);
      assert.deepEqual(readdirSync(join(t.dataDir, 'uploads')), []);
    });
  });
});
