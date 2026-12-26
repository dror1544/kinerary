/**
 * photo-location-serving.test.js: a member who keeps photo places private never has exact coordinates reach another person, and nobody's
 * reach an outsider unless they share places (owner's decisions 2026-12-03/04/05/06). The REAL trip server over HTTP, real images in every format the site accepts,
 * and every road that carries a stored photo's bytes to somebody: the chat's file route, the album's file route (signed link and
 * signed-in), the public share page's picture, the relay's media route, the Immich push and the photo-library claim.
 *
 * What is asserted is the BYTES served: each fixture carries the point in the places its format hides one, with sentinel text beside it,
 * and "no position" means none of those survive and an independent reader (sharp's metadata()) still decodes the picture, upright.
 * The unit tests of the stripper itself, format by format, are in photo-strip.test.js.
 *
 * Decisions pinned here (tests/photo-strip.test.js pins the gate's table):
 *   - the signed-in owner is served the original; anybody else, and a signed link with no identity, gets the stripped copy when the
 *     owner keeps places private; a member who shares places is served as stored to every member (participants may see each other);
 *   - the public share page's picture follows the same setting (2026-12-06): stripped for a private member or an unknown owner, as
 *     stored for a member who shares places;
 *   - nothing on disk is rewritten: one inode, two names, the row's size is the file's size, the hash is the file's hash.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, cpSync, readFileSync, writeFileSync, mkdirSync, statSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort } from './helpers/port-guard.js';
import { jpegWithGps, pngWithGps, webpWithGps, gifWithGps, heicWithGps, carriesPosition } from './helpers/image-fixtures.js';

const require = createRequire(import.meta.url);
const sharp = createRequire(new URL('../server/x.js', import.meta.url))('sharp');
const Database = require('../server/node_modules/better-sqlite3');
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..');
const FIXTURE = JSON.parse(readFileSync(join(HERE, 'fixtures', 'trip.config.json'), 'utf8'));
const AGENT_KEY = 'test-hermes-key';
const EXCHANGE_KEY = 'test-dedicated-exchange-key';
const TRIP_ID = 'trip_locserving01';
const BASE = '/api/internal/control-plane';
const ON = { web_chat: true, chat_photos_to_album: true };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

// A point per call, so no two photos are the same image (the same image is one photo in the album).
let seq = 0;
const point = () => { seq += 1; return { lat: 48 + seq / 1000, lng: 7 + seq / 1000 }; };
const FORMATS = {
  jpeg: { make: (p, orientation) => jpegWithGps({ ...p, orientation }), type: 'image/jpeg', name: 'p.jpg', upright: true },
  png: { make: (p, orientation) => pngWithGps({ ...p, orientation }), type: 'image/png', name: 'p.png', upright: true },
  webp: { make: (p, orientation) => webpWithGps({ ...p, orientation }), type: 'image/webp', name: 'p.webp', upright: true },
  gif: { make: (p) => gifWithGps(p), type: 'image/gif', name: 'p.gif', upright: false },
  heic: { make: (p) => heicWithGps(p).bytes, type: 'image/heic', name: 'p.heic', upright: false },
};

async function withServer(features, fn, { env = {} } = {}) {
  const port = await freePort();
  const base = `http://localhost:${port}`;
  const dataDir = mkdtempSync(join(tmpdir(), 'photo-loc-serving-'));
  const tripDir = join(dataDir, 'trip');
  cpSync(join(HERE, 'fixtures'), tripDir, { recursive: true });
  const cfg = JSON.parse(JSON.stringify(FIXTURE));
  cfg.features = features;
  writeFileSync(join(tripDir, 'trip.config.json'), JSON.stringify(cfg, null, 2));
  mkdirSync(join(dataDir, 'site'), { recursive: true });
  const manifest = join(dataDir, 'identity.json');
  writeFileSync(manifest, JSON.stringify({ version: 1, tripId: TRIP_ID, owner: { userId: 'user_locserving01', username: 'alice' } }));
  const proc = spawn('node', [join(REPO, 'server', 'server.js')], {
    cwd: join(REPO, 'server'),
    env: { ...process.env, PORT: String(port), TRIP_DIR: tripDir, DATA_DIR: dataDir, SITE_DIR: join(dataDir, 'site'), AVATARS_DIR: join(dataDir, 'avatars'),
      JWT_SECRET: 'test-secret-000', IMMICH_URL: '', IMMICH_API_KEY: '', HERMES_API_KEY: AGENT_KEY, SEED_PASSWORD: '1234', PLACE_LOOKUP: 'off',
      CONTROL_PLANE_EXCHANGE_KEY: EXCHANGE_KEY, CONTROL_PLANE_IDENTITY_FILE: manifest, ...env },
  });
  let log = '';
  proc.stderr.on('data', (c) => { log += c; });
  proc.stdout.on('data', (c) => { log += c; });
  const db = () => { const d = new Database(join(dataDir, 'trip.db')); d.pragma('busy_timeout = 3000'); return d; };
  try {
    await new Promise((resolve, reject) => {
      const timer = setInterval(() => { if (log.includes('Trip server running on')) { clearInterval(timer); resolve(); } }, 20);
      proc.on('exit', (code) => { clearInterval(timer); reject(new Error(`server exited ${code}: ${log}`)); });
      setTimeout(() => { clearInterval(timer); reject(new Error(`boot timeout: ${log}`)); }, 15_000);
    });
    const tokenFor = async (username) => {
      for (let i = 0; i < 30; i += 1) {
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
    const agent = { 'x-api-key': AGENT_KEY };
    const form = (bytes, name, type, field) => { const f = new FormData(); f.append(field, new Blob([bytes], { type }), name); return f; };
    const upload = (who, bytes, name, type) => raw(as(who), '/api/chat/attachments', { method: 'POST', body: form(bytes, name, type, 'file') });
    const say = (who, body) => raw(as(who), '/api/chat/messages', { method: 'POST', body: JSON.stringify({ addressed: false, text: 'Look', ...body }) });
    const choose = (who, share) => raw(as(who), '/api/auth/photo-location', { method: 'PUT', body: JSON.stringify({ share }) });
    const photos = async () => (await raw(as('eve'), '/api/photos')).body;
    const internal = (extra = {}) => ({ 'x-api-key': EXCHANGE_KEY, 'x-control-plane-trip-id': TRIP_ID, ...extra });
    /** Sends one picture as `who` and returns every handle on it. */
    const sendPhoto = async (who, bytes, fmt = FORMATS.jpeg, extra = {}) => {
      const up = await upload(who, bytes, fmt.name, fmt.type);
      assert.equal(up.status, 201, up.text);
      const sent = await say(who, { attachments: [up.body.id], ...extra });
      assert.equal(sent.status, 201, sent.text);
      const row = (await photos()).find((p) => p.username === who && !seenIds.has(p.id));
      if (row) seenIds.add(row.id);
      return { id: up.body.id, album: row || null, bytes };
    };
    const seenIds = new Set();
    /** What each road serves for one photo, to one viewer. `viewer`: a member name, 'agent', or null for no credential. */
    const chatFile = (p, viewer) => raw(viewer === 'agent' ? agent : viewer ? as(viewer) : {}, `/api/chat/attachments/${p.id}`);
    const albumFile = (p, viewer, { signed = false } = {}) => {
      if (!signed) return raw(viewer === 'agent' ? agent : viewer ? as(viewer) : {}, `/api/photos/file/${p.album.filename}`);
      return raw({}, p.album.url);
    };
    const publicImage = async (p) => {
      const page = await raw({}, p.album.shareUrl);
      assert.equal(page.status, 200, page.text);
      const og = /og:image" content="([^"]+)"/.exec(page.text)[1].replaceAll('&amp;', '&');
      const image = await raw({}, og.replace(/^https?:\/\/[^/]+/, ''));
      return { page, og, image };
    };
    await fn({ raw, as, agent, upload, say, choose, photos, internal, sendPhoto, chatFile, albumFile, publicImage, db, base, dataDir, tokens, log: () => log, port });
  } finally {
    proc.kill();
    await new Promise((resolve) => { proc.on('exit', resolve); setTimeout(resolve, 2000); });
    rmSync(dataDir, { recursive: true, force: true });
  }
}

const noPosition = (res, why) => {
  assert.equal(res.status, 200, `${why}: ${res.text.slice(0, 120)}`);
  assert.equal(carriesPosition(res.bytes, undefined), false, `${why}: sentinel text left in the bytes served`);
  assert.equal(res.headers.get('content-length'), String(res.bytes.length), `${why}: Content-Length is the length of what was sent`);
};
const isOriginal = (res, bytes, why) => { assert.equal(res.status, 200, why); assert.ok(res.bytes.equals(bytes), `${why}: the stored file, byte for byte`); };
const decodesUpright = async (res, fmt) => { if (fmt.name.endsWith('.heic')) return; assert.equal((await sharp(res.bytes).metadata()).width, 12, 'it decodes: the same picture'); };

describe('a member who keeps places private: no road gives another person the position, in any format', () => {
  for (const [name, fmt] of Object.entries(FORMATS)) {
    test(`${name}: chat file, album file (signed link and signed in), the agent key, the public share picture; the owner keeps the original`, async () => {
      await withServer(ON, async (t) => {
        assert.equal((await t.choose('bob', false)).status, 200);
        const p = point();
        const bytes = await fmt.make(p, fmt.upright ? 6 : undefined);
        const sent = await t.sendPhoto('bob', bytes, fmt);
        assert.ok(sent.album, 'the photo reached the album');
        assert.ok(carriesPosition(bytes, p), 'the fixture does carry a position');

        for (const viewer of ['eve', 'alice', 'agent']) {
          const chatRes = viewer === 'agent' ? null : await t.chatFile(sent, viewer);
          if (chatRes) noPosition(chatRes, `chat route, ${viewer}`);
          noPosition(await t.albumFile(sent, viewer), `album route signed in as ${viewer}`);
        }
        noPosition(await t.albumFile(sent, null, { signed: true }), 'album route by signed link (nobody identified)');
        noPosition((await t.publicImage(sent)).image, 'public share picture');
        const upright = await t.chatFile(sent, 'eve');
        await decodesUpright(upright, fmt);
        if (fmt.upright) assert.equal((await sharp(upright.bytes).metadata()).orientation, 6, 'the picture still stands upright (orientation kept)');

        // The owner: the original, from the routes that know who is asking.
        isOriginal(await t.chatFile(sent, 'bob'), bytes, 'owner, chat route');
        isOriginal(await t.albumFile(sent, 'bob'), bytes, 'owner, album route signed in');
        // ...and a signed link carries no identity, so even the owner's own link is the stripped copy.
        noPosition(await t.albumFile(sent, null, { signed: true }), 'owner by signed link');
      });
    });
  }

  test('a request with no credential gets nothing from the chat or the album file routes, and a forged share signature gets a 404', async () => {
    await withServer(ON, async (t) => {
      assert.equal((await t.choose('bob', false)).status, 200);
      const sent = await t.sendPhoto('bob', await FORMATS.jpeg.make(point()));
      assert.equal((await t.chatFile(sent, null)).status, 401);
      assert.equal((await t.albumFile(sent, null)).status, 401);
      const forged = sent.album.shareUrl.replace(/s=(.)/, (m, d) => `s=${d === 'a' ? 'b' : 'a'}`);
      assert.equal((await t.raw({}, forged)).status, 404);
      assert.equal((await t.raw({}, forged.replace('?', '/image?'))).status, 404);
      assert.equal((await t.raw({}, sent.album.shareUrl.split('?')[0].replace(/\/?$/, '/image'))).status, 404, 'no signature, no picture');
    });
  });
});

describe('a member who shares places: other members and the public share page get the photo as stored', () => {
  for (const [name, fmt] of Object.entries(FORMATS)) {
    test(`${name}: members get the original on both routes (decision 2026-12-04), so does the public share picture (2026-12-06), and the page links no file route`, async () => {
      await withServer(ON, async (t) => {
        const p = point();
        const bytes = await fmt.make(p, fmt.upright ? 3 : undefined);
        const sent = await t.sendPhoto('eve', bytes, fmt);
        assert.ok(sent.album);
        isOriginal(await t.chatFile(sent, 'bob'), bytes, 'another member, chat route');
        isOriginal(await t.albumFile(sent, 'bob'), bytes, 'another member, album route');
        isOriginal(await t.albumFile(sent, 'agent'), bytes, 'the companion (agent key)');
        isOriginal(await t.albumFile(sent, null, { signed: true }), bytes, 'a member\'s signed link');
        const { page, og, image } = await t.publicImage(sent);
        isOriginal(image, bytes, 'public share picture');
        assert.match(og, /\/photo\/[^/]+\/image\?s=[0-9a-f]+$/);
        assert.doesNotMatch(page.text, /\/api\/photos\/file\//, 'the share page never carries the album\'s member-grade file link');
        assert.equal(image.headers.get('cache-control'), 'public, max-age=300');
      });
    });
  }
});

describe('the roads that never touch an album row still strip', () => {
  test('the same image sent twice, an oversize photo, and an album photo that was deleted', async () => {
    await withServer(ON, async (t) => {
      assert.equal((await t.choose('bob', false)).status, 200);
      const bytes = await FORMATS.jpeg.make(point());
      const first = await t.sendPhoto('bob', bytes);
      const again = await t.sendPhoto('bob', bytes); // the dedup `continue`: no album name for the second file
      assert.equal(readdirSync(join(t.dataDir, 'uploads')).length, 1);
      noPosition(await t.chatFile(again, 'eve'), 'the second send of the same image');

      const big = Buffer.concat([await FORMATS.jpeg.make(point()), Buffer.alloc(21 * 1024 * 1024, 1)]); // over the album's 20 MB, under the chat's 25 MB
      const huge = await t.sendPhoto('bob', big);
      assert.equal(huge.album, null, 'too large for the album');
      const served = await t.chatFile(huge, 'eve');
      noPosition(served, 'an oversize photo');
      assert.ok(served.bytes.length < 100_000, 'the position and everything behind the picture are gone');

      assert.equal((await t.raw(t.as('bob'), `/api/photos/${first.album.id}`, { method: 'DELETE' })).status, 200);
      noPosition(await t.chatFile(first, 'eve'), 'the album photo deleted');
    });
  });

  test('automatic saving off, and the album switch off: only the chat holds the file', async () => {
    await withServer(ON, async (t) => {
      assert.equal((await t.raw(t.as('alice'), '/api/settings', { method: 'PATCH', body: JSON.stringify({ group_photo_autosave: false }) })).status, 200);
      assert.equal((await t.choose('bob', false)).status, 200);
      const sent = await t.sendPhoto('bob', await FORMATS.png.make(point()), FORMATS.png);
      assert.equal(sent.album, null);
      noPosition(await t.chatFile(sent, 'eve'), 'autosave off');
    });
    await withServer({ web_chat: true }, async (t) => {
      assert.equal((await t.choose('bob', false)).status, 200);
      const sent = await t.sendPhoto('bob', await FORMATS.webp.make(point()), FORMATS.webp);
      noPosition(await t.chatFile(sent, 'eve'), 'chat_photos_to_album off');
    });
  });

  test('a choice made AFTER the photo was sent reaches it at once, and back again; the files on disk are never touched', async () => {
    await withServer(ON, async (t) => {
      const p = point();
      const bytes = await FORMATS.jpeg.make(p);
      const sent = await t.sendPhoto('bob', bytes);
      isOriginal(await t.chatFile(sent, 'eve'), bytes, 'before the choice: he shares');
      const chatPath = join(t.dataDir, 'chat-attachments', sent.id);
      const albumPath = join(t.dataDir, 'uploads', sent.album.filename);
      const before = { chat: statSync(chatPath), album: statSync(albumPath), content: readFileSync(chatPath) };

      assert.equal((await t.choose('bob', false)).status, 200);
      noPosition(await t.chatFile(sent, 'eve'), 'after he opts out: chat');
      noPosition(await t.albumFile(sent, 'eve'), 'after he opts out: album');
      noPosition((await t.publicImage(sent)).image, 'after he opts out: public');

      // Nothing was rewritten: one inode with two names, the same bytes, the row agrees with the file it describes, and so does the hash.
      const after = { chat: statSync(chatPath), album: statSync(albumPath) };
      assert.equal(after.chat.ino, before.chat.ino); assert.equal(after.album.ino, before.chat.ino);
      assert.equal(after.chat.nlink, 2);
      assert.ok(readFileSync(chatPath).equals(bytes) && readFileSync(albumPath).equals(bytes), 'the stored file is exactly what he sent');
      const d = t.db();
      try {
        assert.equal(d.prepare('SELECT size FROM chat_attachments WHERE id = ?').get(sent.id).size, statSync(chatPath).size, 'the row\'s size is the file\'s size');
        assert.equal(d.prepare('SELECT content_sha256 AS h FROM photos WHERE id = ?').get(sent.album.id).h, sha(readFileSync(albumPath)), 'the hash is the file\'s hash');
        const row = d.prepare('SELECT lat, lng, place FROM photos WHERE id = ?').get(sent.album.id);
        assert.deepEqual(row, { lat: null, lng: null, place: null }, 'the row keeps no point or town');
      } finally { d.close(); }

      assert.equal((await t.choose('bob', true)).status, 200);
      isOriginal(await t.chatFile(sent, 'eve'), bytes, 'he shares again: the photo is as he sent it (the consequence of deciding by the current choice)');
    });
  });

  test('a private member\'s second upload through the album page: stored as sent, served without the position, one photo for the same bytes', async () => {
    await withServer(ON, async (t) => {
      assert.equal((await t.choose('bob', false)).status, 200);
      const bytes = await FORMATS.jpeg.make(point());
      const form = new FormData(); form.append('photo', new Blob([bytes], { type: 'image/jpeg' }), 'x.jpg');
      const up = await t.raw(t.as('bob'), '/api/photos/upload', { method: 'POST', body: form });
      assert.equal(up.status, 200, up.text);
      const list = await t.photos();
      assert.equal(list.length, 1);
      const stored = readFileSync(join(t.dataDir, 'uploads', list[0].filename));
      assert.ok(stored.equals(bytes), 'the file is exactly what was uploaded');
      noPosition(await t.albumFile({ album: list[0] }, 'eve'), 'album upload, another member');
      noPosition((await t.publicImage({ album: list[0] })).image, 'album upload, public');
    });
  });
});

describe('a volume that cannot hard-link (the copy fallback)', () => {
  test('two separate files, both exactly what was sent; every row agrees with its file; every other member is still served no position, before and after a later opt-out', async () => {
    await withServer(ON, async (t) => {
      const bytes = await FORMATS.jpeg.make(point(), 6);
      const sent = await t.sendPhoto('bob', bytes); // bob still shares
      const chatPath = join(t.dataDir, 'chat-attachments', sent.id);
      const albumPath = join(t.dataDir, 'uploads', sent.album.filename);
      assert.notEqual(statSync(chatPath).ino, statSync(albumPath).ino, 'the preload made the link fail: two files');
      assert.equal(statSync(chatPath).nlink, 1);
      assert.ok(t.log().includes('chat_photo.link_failed: EXDEV'), 'and the log says so');
      assert.ok(readFileSync(chatPath).equals(bytes) && readFileSync(albumPath).equals(bytes));
      isOriginal(await t.chatFile(sent, 'eve'), bytes, 'he shares');

      assert.equal((await t.choose('bob', false)).status, 200);
      noPosition(await t.chatFile(sent, 'eve'), 'after the opt-out, chat copy');
      noPosition(await t.albumFile(sent, 'eve'), 'after the opt-out, album copy');
      assert.ok(readFileSync(chatPath).equals(bytes) && readFileSync(albumPath).equals(bytes), 'neither copy was touched');
      const d = t.db();
      try {
        assert.equal(d.prepare('SELECT size FROM chat_attachments WHERE id = ?').get(sent.id).size, statSync(chatPath).size, 'the chat row size is the chat file size (it used to take the album file size)');
        assert.equal(d.prepare('SELECT content_sha256 AS h FROM photos WHERE id = ?').get(sent.album.id).h, sha(readFileSync(albumPath)));
      } finally { d.close(); }

      // Opted out before sending: the same, and each copy is the bytes sent.
      const second = await FORMATS.png.make(point());
      const again = await t.sendPhoto('bob', second, FORMATS.png);
      assert.ok(readFileSync(join(t.dataDir, 'chat-attachments', again.id)).equals(second));
      assert.ok(readFileSync(join(t.dataDir, 'uploads', again.album.filename)).equals(second));
      noPosition(await t.chatFile(again, 'eve'), 'opted out before sending, chat copy');
      noPosition(await t.albumFile(again, 'eve'), 'opted out before sending, album copy');
    }, { env: { NODE_OPTIONS: `--require=${join(HERE, 'helpers', 'no-hard-links.cjs')}` } });
  });
});

describe('what cannot be cleaned is not served', () => {
  test('a picture whose structure cannot be read is a 404 for another person from a private member, and still the original for its owner and for a sharer\'s viewers, the public included', async () => {
    await withServer(ON, async (t) => {
      const junk = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(120, 9)]);
      assert.equal((await t.choose('bob', false)).status, 200);
      const mine = await t.sendPhoto('bob', junk, FORMATS.png);
      assert.equal((await t.chatFile(mine, 'eve')).status, 404);
      assert.equal((await t.albumFile(mine, 'eve')).status, 404);
      assert.equal((await t.publicImage(mine)).image.status, 404);
      isOriginal(await t.chatFile(mine, 'bob'), junk, 'the owner still sees what they sent');
      const theirs = await t.sendPhoto('eve', Buffer.concat([junk, Buffer.from([1])]), FORMATS.png);
      isOriginal(await t.chatFile(theirs, 'bob'), Buffer.concat([junk, Buffer.from([1])]), 'a sharer\'s file is served to members as stored, readable or not');
      isOriginal((await t.publicImage(theirs)).image, Buffer.concat([junk, Buffer.from([1])]), 'and to the public share page, the same setting (2026-12-06)');
    });
  });

  test('an album file no row names is nobody\'s to share: another member gets the stripped copy, never the original', async () => {
    await withServer(ON, async (t) => {
      const p = point();
      const bytes = await FORMATS.jpeg.make(p);
      writeFileSync(join(t.dataDir, 'uploads', 'orphan.jpg'), bytes);
      noPosition(await t.raw(t.as('eve'), '/api/photos/file/orphan.jpg'), 'a file with no row');
      writeFileSync(join(t.dataDir, 'uploads', 'orphan.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
      // A leftover that is not a picture by its own bytes has no position to guard: it is sent as it always was (an active type as a download).
      const svg = await t.raw(t.as('eve'), '/api/photos/file/orphan.svg');
      assert.equal(svg.status, 200);
      assert.equal(svg.headers.get('content-type'), 'application/octet-stream');
      assert.equal(svg.headers.get('x-content-type-options'), 'nosniff');
    });
  });
});

describe('whose choice applies when somebody else saved the photo', () => {
  const agentUpload = (t, bytes, fields = {}) => {
    const f = new FormData(); f.append('photo', new Blob([bytes], { type: 'image/jpeg' }), 'a.jpg');
    for (const [k, v] of Object.entries(fields)) f.append(k, v);
    return t.raw(t.agent, '/api/photos/upload', { method: 'POST', body: f });
  };
  const standIn = () => {
    const bodies = [];
    const server = http.createServer((req, res) => {
      const chunks = []; req.on('data', (c) => chunks.push(c));
      req.on('end', () => { res.setHeader('content-type', 'application/json'); if (req.method === 'POST' && req.url === '/api/assets') { bodies.push(Buffer.concat(chunks)); return res.end(JSON.stringify({ id: `a${bodies.length}` })); } return res.end(req.method === 'GET' ? '[]' : '{}'); });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, bodies, url: `http://127.0.0.1:${server.address().port}` })));
  };

  test('the companion saves a private member\'s photo with the album switch OFF (the row is the agent\'s): other members, signed links and Immich still get no position', async () => {
    const immich = await standIn();
    try {
      await withServer({ web_chat: true }, async (t) => {
        assert.equal((await t.choose('bob', false)).status, 200);
        const bytes = await FORMATS.jpeg.make(point(), 6);
        const up = await agentUpload(t, bytes, { uploaded_for: 'bob' });
        assert.equal(up.status, 200, up.text);
        const row = (await t.photos())[0];
        assert.equal(row.username, 'hermes', 'with the switch off the row is the agent\'s');
        const p = { album: row };
        noPosition(await t.albumFile(p, 'eve'), 'another member');
        noPosition(await t.albumFile(p, null, { signed: true }), 'a signed link');
        noPosition(await t.albumFile(p, 'agent'), 'the agent key (it is not the person the photo is for)');
        noPosition((await t.publicImage(p)).image, 'the public picture');
        isOriginal(await t.albumFile(p, 'bob'), bytes, 'bob, signed in, is the person the photo is for: the original');
        await sleep(1200);
        assert.equal(immich.bodies.length, 1);
        assert.equal(carriesPosition(immich.bodies[0], undefined), false, 'the Immich push');
        const d = t.db();
        try { assert.equal(d.prepare('SELECT privacy_owner AS o FROM photos').get().o, 'bob'); } finally { d.close(); }
      }, { env: { IMMICH_URL: immich.url, IMMICH_API_KEY: 'stand-in' } });
    } finally { immich.server.close(); }
  });

  test('a photo the agent key saves for nobody in particular has no member who chose to share: others and the public get it without the position, the agent key keeps what it saved', async () => {
    await withServer(ON, async (t) => {
      const bytes = await FORMATS.png.make(point());
      const f = new FormData(); f.append('photo', new Blob([bytes], { type: 'image/png' }), 'a.png');
      assert.equal((await t.raw(t.agent, '/api/photos/upload', { method: 'POST', body: f })).status, 200);
      const p = { album: (await t.photos())[0] };
      assert.equal(p.album.username, 'hermes');
      noPosition(await t.albumFile(p, 'eve'), 'another member');
      noPosition((await t.publicImage(p)).image, 'public');
      isOriginal(await t.albumFile(p, 'agent'), bytes, 'the agent key, its own photo');
    });
  });

  test('an unlinked WhatsApp sender\'s photo: stripped for members while it is the guest\'s; assigned to a member who keeps places private, the row loses its point and town at once and the file is served without the position', async () => {
    await withServer(ON, async (t) => {
      assert.equal((await t.choose('bob', false)).status, 200);
      const REF = `wa_${'b'.repeat(32)}`;
      const bytes = await FORMATS.jpeg.make(point());
      const sent = await t.raw({ 'x-api-key': EXCHANGE_KEY }, `${BASE}/photos`, { method: 'POST', body: JSON.stringify({ tripId: TRIP_ID, sender: null, senderRef: REF, senderName: 'Dana L', senderPhone: '972501234567', messageKey: 'wa:guest1', mode: 'auto', sentAt: new Date().toISOString(), mime: 'image/jpeg', data: bytes.toString('base64') }) });
      assert.equal(sent.status, 200, sent.text);
      const p = { album: (await t.photos())[0] };
      assert.equal(p.album.username, '_guest');
      noPosition(await t.albumFile(p, 'eve'), 'the guest\'s photo, another member');
      let d = t.db();
      try { assert.ok(Number.isFinite(d.prepare('SELECT lat FROM photos').get().lat), 'a guest\'s photo still has its point for filing'); } finally { d.close(); }
      d = t.db();
      try { d.prepare("UPDATE photos SET place = 'Strasbourg', place_source = 'photo'").run(); } finally { d.close(); }
      const assigned = await t.raw(t.as('alice'), `/api/photo-senders/${REF}/assign`, { method: 'POST', body: JSON.stringify({ username: 'bob' }) });
      assert.equal(assigned.status, 200, assigned.text);
      d = t.db();
      try { assert.deepEqual(d.prepare('SELECT username, lat, lng, place FROM photos').get(), { username: 'bob', lat: null, lng: null, place: null }); } finally { d.close(); }
      noPosition(await t.albumFile(p, 'eve'), 'assigned to bob (private)');
      isOriginal(await t.albumFile(p, 'bob'), bytes, 'bob sees what he sent');
    });
  });
});

describe('the public share picture judges the same owner as every other route (boundary review of #836)', () => {
  test('a row whose privacy owner keeps places private is stripped for the public, whoever the row\'s username is', async () => {
    await withServer(ON, async (t) => {
      assert.equal((await t.choose('bob', false)).status, 200);
      const bytes = await FORMATS.jpeg.make(point());
      const sent = await t.sendPhoto('eve', bytes, FORMATS.jpeg);
      const d = t.db();
      try { d.prepare('UPDATE photos SET privacy_owner = ? WHERE id = ?').run('bob', sent.album.id); } finally { d.close(); }
      noPosition((await t.publicImage(sent)).image, 'public, privacy owner bob (private), username eve (sharer)');
      noPosition(await t.albumFile(sent, 'alice'), 'album route agrees');
    });
  });

  test('an active-content leftover (svg) is never sent to the public, even from a member who shares places', async () => {
    await withServer(ON, async (t) => {
      const sent = await t.sendPhoto('eve', await FORMATS.jpeg.make(point()), FORMATS.jpeg);
      writeFileSync(join(t.dataDir, 'uploads', 'legacy-eve.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
      const d = t.db();
      try { d.prepare('UPDATE photos SET filename = ? WHERE id = ?').run('legacy-eve.svg', sent.album.id); } finally { d.close(); }
      assert.equal((await t.publicImage(sent)).image.status, 404);
    });
  });

  // Review 2026-12-06, F1: the public gets a stored file only when its name is a picture type the site accepts; a deny-list of
  // active types missed .xht, .shtml and .svgz (renderable types, sandboxed). Legacy rows only: no write path makes these names.
  test('only a picture type is ever sent to the public: legacy names (.xht .shtml .svgz .html .svg .xml .php, none) are a 404, a sharing member\'s own route is unchanged, and every accepted picture type is still served', async () => {
    await withServer(ON, async (t) => {
      const bytes = await FORMATS.jpeg.make(point());
      const sent = await t.sendPhoto('eve', bytes, FORMATS.jpeg);
      const d = t.db();
      const setName = (name) => { d.prepare('UPDATE photos SET filename = ? WHERE id = ?').run(name, sent.album.id); };
      try {
        for (const name of ['legacy-eve.xht', 'legacy-eve.shtml', 'legacy-eve.svgz', 'legacy-eve.html', 'legacy-eve.svg', 'legacy-eve.xml', 'legacy-eve.php', 'legacy-eve', 'legacy-eve.SVGZ']) {
          writeFileSync(join(t.dataDir, 'uploads', name), '<html><body><script>1</script></body></html>');
          setName(name);
          assert.equal((await t.publicImage(sent)).image.status, 404, `public, ${name}`);
        }
        // A member (the album route) is served as before: nothing about this rule is for them.
        writeFileSync(join(t.dataDir, 'uploads', 'legacy-eve.xht'), '<html/>');
        setName('legacy-eve.xht');
        assert.equal((await t.raw(t.as('bob'), '/api/photos/file/legacy-eve.xht')).status, 200, 'another member, album route, unchanged');
        // Every picture type the site accepts is still sent to the public.
        for (const ext of ['.jpg', '.jpeg', '.JPG', '.png', '.gif', '.webp', '.heic', '.heif', '.avif']) {
          writeFileSync(join(t.dataDir, 'uploads', `legacy-eve${ext}`), bytes);
          setName(`legacy-eve${ext}`);
          assert.equal((await t.publicImage(sent)).image.status, 200, `public, ${ext}`);
        }
      } finally { d.close(); }
    });
  });
});

describe('a later choice reaches the photos the companion saved FOR a member (the row is the agent\'s)', () => {
  test('the album switch is off, bob shares, the town is filed; bob turns places off: the row, the listing and the place filter show nothing; turning them on again restores nothing', async () => {
    const service = http.createServer((_req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ address: { town: 'Sntltown' } })); });
    await new Promise((resolve) => service.listen(0, '127.0.0.1', resolve));
    try {
      await withServer({ web_chat: true }, async (t) => {
        const bytes = await FORMATS.jpeg.make(point());
        const f = new FormData(); f.append('photo', new Blob([bytes], { type: 'image/jpeg' }), 'a.jpg'); f.append('uploaded_for', 'bob');
        assert.equal((await t.raw(t.agent, '/api/photos/upload', { method: 'POST', body: f })).status, 200);
        const d0 = t.db();
        try { assert.equal(d0.prepare('SELECT username, privacy_owner FROM photos').get().privacy_owner, 'bob'); } finally { d0.close(); }
        for (let i = 0; i < 40; i += 1) { const d = t.db(); try { if (d.prepare('SELECT place FROM photos').get().place) break; } finally { d.close(); } await sleep(100); }
        assert.equal((await t.photos())[0].place, 'Sntltown', 'while he shares, the photo is named by its town');
        assert.equal((await t.raw(t.as('eve'), '/api/photos?place=Sntl')).body.length, 1);

        assert.equal((await t.choose('bob', false)).status, 200);
        const d = t.db();
        try { assert.deepEqual(d.prepare('SELECT username, lat, lng, place, place_source FROM photos').get(), { username: 'hermes', lat: null, lng: null, place: null, place_source: null }); } finally { d.close(); }
        assert.equal((await t.photos())[0].place, null);
        assert.equal((await t.raw(t.as('eve'), '/api/photos?place=Sntl')).body.length, 0, 'the place filter finds nothing');
        assert.equal((await t.raw(t.as('eve'), '/api/photos?fields=slim')).body[0].place, null);

        assert.equal((await t.choose('bob', true)).status, 200);
        assert.equal((await t.photos())[0].place, null, 'turning places back on brings nothing back');
      }, { env: { PLACE_LOOKUP: 'on', PLACE_LOOKUP_URL: `http://127.0.0.1:${service.address().port}`, PLACE_LOOKUP_GAP_MS: '0' } });
    } finally { service.close(); }
  });
});

describe('the relay\'s media route', () => {
  test('a private member\'s picture reaches the companion without its position; a sharer\'s as stored', async () => {
    await withServer(ON, async (t) => {
      assert.equal((await t.choose('bob', false)).status, 200);
      const mine = await FORMATS.jpeg.make(point(), 6);
      const a = await t.sendPhoto('bob', mine, FORMATS.jpeg, { addressed: true });
      const m = await t.raw(t.internal(), `${BASE}/chat/media/${a.id}`);
      noPosition(m, 'relay media, a private member');
      assert.equal((await sharp(m.bytes).metadata()).orientation, 6);
      const theirs = await FORMATS.png.make(point());
      const b = await t.sendPhoto('eve', theirs, FORMATS.png, { addressed: true });
      isOriginal(await t.raw(t.internal(), `${BASE}/chat/media/${b.id}`), theirs, 'relay media, a sharer');
    });
  });
});

describe('the Immich push and the photo library', () => {
  const standIn = () => {
    const bodies = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        if (req.method === 'POST' && req.url === '/api/assets') { bodies.push({ body: Buffer.concat(chunks), length: Number(req.headers['content-length']) }); return res.end(JSON.stringify({ id: `asset-${bodies.length}` })); }
        if (req.method === 'GET') return res.end('[]');
        if (req.method === 'POST' && req.url === '/api/albums') return res.end(JSON.stringify({ id: 'album-1' }));
        return res.end('{}');
      });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, bodies, url: `http://127.0.0.1:${server.address().port}` })));
  };

  test('every road into Immich: the album upload, the chat photo and the legacy upload send a private member\'s photo without the position and a sharer\'s as stored', async () => {
    const immich = await standIn();
    try {
      await withServer(ON, async (t) => {
        assert.equal((await t.choose('bob', false)).status, 200);
        const privatePng = await FORMATS.png.make(point());
        const form = new FormData(); form.append('photo', new Blob([privatePng], { type: 'image/png' }), 'a.png');
        assert.equal((await t.raw(t.as('bob'), '/api/photos/upload', { method: 'POST', body: form })).status, 200);
        await t.sendPhoto('bob', await FORMATS.webp.make(point()), FORMATS.webp);
        const legacy = new FormData(); legacy.append('files', new Blob([await FORMATS.gif.make(point())], { type: 'image/gif' }), 'b.gif');
        assert.equal((await t.raw(t.as('bob'), '/api/upload', { method: 'POST', body: legacy })).status, 200);
        await sleep(1200);
        assert.equal(immich.bodies.length, 3);
        for (const { body, length } of immich.bodies) {
          assert.equal(carriesPosition(body, undefined), false, 'a private member\'s photo reached Immich with its position');
          assert.ok(Number.isNaN(length) || length === body.length, 'the declared length is the length of the body it sent');
          assert.ok(body.toString('latin1').trimEnd().endsWith('--'), 'the multipart body is whole');
        }

        const sharersJpeg = await FORMATS.jpeg.make(point());
        await t.sendPhoto('eve', sharersJpeg);
        const legacyShared = new FormData(); legacyShared.append('files', new Blob([await FORMATS.png.make(point())], { type: 'image/png' }), 'c.png');
        assert.equal((await t.raw(t.as('eve'), '/api/upload', { method: 'POST', body: legacyShared })).status, 200);
        await sleep(1200);
        assert.equal(immich.bodies.length, 5);
        assert.ok(immich.bodies.slice(3).every(({ body }) => carriesPosition(body, undefined)), 'a sharer\'s photo is sent as stored');
      }, { env: { IMMICH_URL: immich.url, IMMICH_API_KEY: 'stand-in' } });
    } finally { immich.server.close(); }
  });

  test('the photo-library claim: a private member\'s photo goes to the owner\'s library without its position, a sharer\'s as stored, and one that cannot be cleaned ends failed', async () => {
    await withServer({ ...ON, photo_library: true }, async (t) => {
      assert.equal((await t.choose('bob', false)).status, 200);
      await t.sendPhoto('bob', await FORMATS.jpeg.make(point(), 6));
      await t.sendPhoto('eve', await FORMATS.png.make(point()), FORMATS.png);
      await t.sendPhoto('bob', Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(90, 5)]), FORMATS.png);
      const post = (path, body) => t.raw({ 'x-api-key': EXCHANGE_KEY }, `${BASE}/photo-library/${path}`, { method: 'POST', body: JSON.stringify({ tripId: TRIP_ID, ...body }) });
      const claimed = [];
      for (let i = 0; i < 5; i += 1) {
        const c = (await post('claim', {})).body;
        if (!c.job) break;
        claimed.push(c);
        await post('result', { job_id: c.job.id, claim_token: c.job.claim_token, status: 'done', library_ref: `r${i}`, album_ref: null, share_url: null, reason: null });
      }
      const photo = (c) => Buffer.from(c.photo.base64, 'base64');
      assert.equal(claimed.length, 2, 'two photos were sent; the third could not be cleaned and never left');
      noPosition({ status: 200, bytes: photo(claimed[0]), headers: new Map([['content-length', String(photo(claimed[0]).length)]]), text: '' }, 'library, a private member');
      assert.equal((await sharp(photo(claimed[0])).metadata()).orientation, 6);
      assert.ok(carriesPosition(photo(claimed[1]), undefined), 'a sharer\'s photo is sent as stored');
      const d = t.db();
      try {
        const failed = d.prepare("SELECT status, detail FROM photo_library_jobs WHERE status = 'failed'").all();
        assert.equal(failed.length, 1);
      } finally { d.close(); }
    });
  });
});

describe('structure: no road that serves a stored photo goes around the gate', () => {
  const server = readFileSync(join(REPO, 'server', 'server.js'), 'utf8');
  const chatSource = readFileSync(join(REPO, 'server', 'trip-chat.js'), 'utf8');
  const librarySource = readFileSync(join(REPO, 'server', 'photo-library.js'), 'utf8');
  const lines = (text, needle) => text.split('\n').map((l, i) => ({ l, n: i + 1 })).filter(({ l }) => l.includes(needle) && !l.trim().startsWith('//'));
  const functionAround = (text, line) => { // the nearest enclosing `function name(` above a line
    const above = text.split('\n').slice(0, line).reverse().find((l) => /^(async )?function \w+\(/.test(l));
    return above ? above.replace(/^(async )?function (\w+).*/, '$2') : null;
  };

  test('server.js: a stored photo is read for sending in exactly the places that ask the gate', () => {
    assert.deepEqual(lines(server, 'sendFile(filePath').map(({ n }) => functionAround(server, n)), ['sendStoredPhotoNow', 'sendStoredPhotoNow'], 'the stored file as it is: for an owner/sharer decision, and for a leftover that is not a picture');
    assert.deepEqual(lines(server, 'createReadStream(').map(({ n }) => functionAround(server, n)), ['pushPhotoToImmich']);
    const calls = lines(server, 'resolveUploadedPhoto(').filter(({ l }) => !l.startsWith('function '));
    assert.equal(calls.length, 2, 'the album file route and the public share picture');
    for (const { n } of calls) assert.match(server.split('\n').slice(n - 1, n + 8).join('\n'), /sendStoredPhoto\(/, `line ${n}`);
    assert.match(server, /function sendStoredPhoto[\s\S]{0,1800}photoGate\.decide/);
    assert.match(functionBody(server, 'pushPhotoToImmich'), /photoGate\.decide/);
  });

  test('trip-chat.js: the one place that streams an attachment asks the gate, and both routes that call it pass it', () => {
    assert.deepEqual(lines(chatSource, 'createReadStream(').map(({ n }) => functionAround(chatSource, n)), ['sendAttachment']);
    const calls = lines(chatSource, 'sendAttachment(').filter(({ l }) => !l.startsWith('function '));
    assert.equal(calls.length, 2, 'the member route and the relay route');
    for (const { l } of calls) assert.match(l, /servedImage/, l.trim());
  });

  test('photo-library.js: the stored file is read for a job in one place, and its bytes go through photoBytes', () => {
    assert.equal(lines(librarySource, 'readFileSync(').length, 1);
    assert.match(librarySource, /readFileSync\(file\)[\s\S]{0,400}photoBytes\(/);
  });

  test('server.js hands the gate to the chat and the library', () => {
    // `strip` (S4b): a private conversation's photo goes to the relay with no position whatever the owner's setting; it can only narrow.
    assert.match(server, /servedImage: async \(\{ row, viewer, read, strip = false \}\)/);
    assert.match(server, /if \(!strip && \(!row\.owner \|\| photoGate\.decide\(/);
    assert.match(server, /photoBytes: \(\{ owner, bytes \}\)/);
  });

  test('nothing rewrites a stored photo: no write to a path in the uploads or the attachments directory except at creation', () => {
    const writes = lines(server, 'writeFileSync(').map(({ l }) => l.trim());
    assert.ok(!writes.some((l) => /file\.path|req\.file\.path|row\.filename/.test(l)), writes.join('\n'));
    assert.ok(!/stripJpegLocation/.test(server));
  });
});

function functionBody(text, name) {
  const start = text.indexOf(`function ${name}(`);
  return start < 0 ? '' : text.slice(start, start + 2500);
}
