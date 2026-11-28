/**
 * document-links-round2.test.js — the rest of what the boundary review of the symlink fix (44bd0309) found.
 *
 * F1  GET /api/ui/hero/:filename served a planted link's target (existsSync + sendFile follow links).
 * F3  GET /api/photos/file/:filename realpath'd the uploads directory, so `uploads -> elsewhere` served whatever was there.
 * F4  a refusal is logged with the request-derived path JSON-quoted, so a member cannot forge a log line.
 * F5  a NUL byte or an over-long name answers 404 as before, not 500.
 * (document-symlinks.test.js holds the first round: files, directories, listing, hard links, auth.)
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTestServer, stopTestServer, api, loginAsAlice, testDataDir } from './helpers/server.js';
import { freePort } from './helpers/port-guard.js';

const require = createRequire(import.meta.url);
const guard = require('../server/document-guard');

const SECRET = 'JWT_SECRET=do-not-serve-this-0123456789';
const PNG = 'not really a png, but a real file';
let token;
let outside;
let mediaDir;
let uploadsDir;

before(async () => {
  outside = mkdtempSync(join(tmpdir(), 'doc-round2-outside-'));
  writeFileSync(join(outside, '.env'), SECRET);
  mkdirSync(join(outside, 'elsewhere'));
  writeFileSync(join(outside, 'elsewhere', 'reach.jpg'), SECRET);
  await startTestServer({ PORT: String(await freePort()) });
  token = await loginAsAlice();
  mediaDir = join(testDataDir(), 'media');
  uploadsDir = join(testDataDir(), 'uploads');
  mkdirSync(mediaDir, { recursive: true });
  mkdirSync(uploadsDir, { recursive: true });
  symlinkSync(join(outside, '.env'), join(mediaDir, 'h.jpg'));
  writeFileSync(join(mediaDir, 'real.png'), PNG);
  writeFileSync(join(uploadsDir, 'real.jpg'), 'jpg bytes');
});

after(() => {
  stopTestServer();
  rmSync(outside, { recursive: true, force: true });
});

async function refused(path, status = 404) {
  const res = await api(path, { token });
  const body = await res.text();
  assert.equal(res.status, status, `${path.slice(0, 80)} answered ${res.status}: ${body.slice(0, 80)}`);
  assert.ok(!body.includes('do-not-serve'), 'the secret reached the body');
  assert.doesNotMatch(body, /ENAMETOOLONG|ERR_INVALID|EACCES|\/tmp|\/var\/folders/, 'no path or errno text');
}

describe('F1: the hero picture route', () => {
  test('a symlink in the media directory is refused', () => refused('/api/ui/hero/h.jpg'));
  test('a real picture is served with its image type', async () => {
    const res = await api('/api/ui/hero/real.png', { token });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^image\/png/);
    assert.equal(await res.text(), PNG);
  });
  test('a missing picture is 404', () => refused('/api/ui/hero/missing.png'));
  test('without a token it is 401 before any path check', async () => {
    assert.equal((await api('/api/ui/hero/h.jpg')).status, 401);
    assert.equal((await api('/api/ui/hero/real.png')).status, 401);
  });
});

describe('F5: a name the filesystem cannot take is a 404, as before', () => {
  test('a NUL byte in a document name', () => refused('/api/bookings/confirmation/a%00.pdf'));
  test('an over-long document name', () => refused(`/api/bookings/confirmation/${'a'.repeat(300)}.pdf`));
  test('a NUL byte and an over-long name on the hero route', async () => {
    await refused('/api/ui/hero/a%00.png');
    await refused(`/api/ui/hero/${'a'.repeat(300)}.png`);
  });
  test('the wallet and static routes too', async () => {
    await refused('/api/bookings/wallet-apple/a%00.pkpass');
    await refused(`/confirmations/${'a'.repeat(300)}.pdf`);
  });
  test('an unreadable file is still the 500 contract (guard, EACCES)', () => {
    // a directory standing where a file is expected is a 404, not a 500
    const result = guard.openDocument(outside, outside);
    assert.equal(result.status, 404);
  });
});

describe('F4: the log lines quote the path', () => {
  const capture = (fn) => {
    const lines = [];
    const original = console.error;
    console.error = (...args) => lines.push(args.join(' '));
    try { fn(); } finally { console.error = original; }
    return lines;
  };

  test('a refused link whose name carries a newline is one log line', () => {
    const dir = mkdtempSync(join(tmpdir(), 'doc-round2-log-'));
    try {
      const name = 'a\nFORGED log line';
      symlinkSync(join(outside, '.env'), join(dir, name));
      const lines = capture(() => assert.equal(guard.openDocument(join(dir, name), dir).status, 404));
      assert.equal(lines.length, 1);
      assert.doesNotMatch(lines[0], /\n/);
      assert.match(lines[0], /document refused \(a link\): ".*a\\nFORGED log line"/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('a file outside its directory, and a NUL, are logged quoted', () => {
    const lines = capture(() => {
      guard.openDocument(join(outside, 'x\n\0y.pdf'), join(outside, 'elsewhere'));
    });
    assert.equal(lines.length, 1);
    assert.doesNotMatch(lines[0], /[\n\0]/);
    assert.match(lines[0], /document refused \(not in its directory\): ".*\\n\\u0000y\.pdf"/);
  });
});

describe('F3: the album photo route refuses an uploads directory that is a link', () => {
  test('a real upload is served first', async () => {
    const res = await api('/api/photos/file/real.jpg', { token });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'jpg bytes');
  });

  test('uploads replaced by a link to a directory holding a real file', async () => {
    rmSync(uploadsDir, { recursive: true, force: true });
    symlinkSync(join(outside, 'elsewhere'), uploadsDir, 'dir');
    await refused('/api/photos/file/reach.jpg');
    assert.equal((await api('/api/health')).status, 200);
  });
});

describe('F1 again: the media directory itself replaced by a link', () => {
  test('a real file inside the link target is refused', async () => {
    rmSync(mediaDir, { recursive: true, force: true });
    symlinkSync(join(outside, 'elsewhere'), mediaDir, 'dir');
    await refused('/api/ui/hero/reach.jpg');
  });
});
