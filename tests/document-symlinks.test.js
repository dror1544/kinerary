/**
 * document-symlinks.test.js — no document route follows a symlink out of the directory it serves.
 *
 * The boundary review of PR #706 (2026-11-28): with `documents/hosts.pdf -> /etc/hosts`, any trip member got the target's bytes,
 * because stat() and createReadStream() both follow links. In a vm-container trip the same link could name the site's own
 * secrets file. Only a writer to the trip store can plant one today; this closes it before that placement is the default.
 *
 * Every route that serves a document goes through protectedDocumentResponse, so each is covered here: a link to a file outside
 * the trip, a link to a directory outside the trip, a document directory that is itself a link, and the listing.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTestServer, stopTestServer, api, loginAsAlice, testTripDir, testDataDir } from './helpers/server.js';
import { freePort } from './helpers/port-guard.js';

const SECRET = 'JWT_SECRET=do-not-serve-this-0123456789';
const REAL = '%PDF-1.4 a real confirmation';
const hashName = (text, ext) => `${createHash('sha256').update(text).digest('hex')}.${ext}`;

let token;
const outside = {}; // dir: a directory that is not part of the trip, holding the "secret"; parent: where the linked documents directory sits
let secretFile;
let docsDir;      // TRIP_DIR/documents
let extraDocsDir; // a second trip document directory (TRIP_DOCUMENTS_DIR), itself a symlink to another directory
let confDir;
let staticDir;
let siteDir;

const LISTED_REAL = hashName('listed real', 'pdf');
const LISTED_LINK = hashName('listed link', 'pdf');
const HARD = hashName('hard linked', 'pdf');
const LINKED_DIR_FILE = hashName('inside a linked directory', 'pdf');

before(async () => {
  outside.dir = mkdtempSync(join(tmpdir(), 'doc-symlink-outside-'));
  secretFile = join(outside.dir, '.env');
  writeFileSync(secretFile, SECRET);
  mkdirSync(join(outside.dir, 'elsewhere'));
  writeFileSync(join(outside.dir, 'elsewhere', LINKED_DIR_FILE), SECRET);
  writeFileSync(join(outside.dir, 'elsewhere', 'reach.pdf'), SECRET);
  writeFileSync(join(outside.dir, 'elsewhere', 'reach.txt'), SECRET);

  outside.parent = mkdtempSync(join(tmpdir(), 'doc-symlink-docs-'));
  extraDocsDir = join(outside.parent, 'documents');
  symlinkSync(join(outside.dir, 'elsewhere'), extraDocsDir, 'dir');

  // The trailing slash is deliberate: lstat on `link/` resolves the link, so a naive "is the root a link" check passes it.
  await startTestServer({ PORT: String(await freePort()), TRIP_DOCUMENTS_DIR: `${extraDocsDir}/` });
  token = await loginAsAlice();
  docsDir = join(testTripDir(), 'documents');
  confDir = join(testDataDir(), 'confirmations');
  siteDir = join(testDataDir(), 'site');
  staticDir = join(siteDir, 'confirmations');
  mkdirSync(docsDir, { recursive: true });
  mkdirSync(confDir, { recursive: true });

  // A link to a file outside the trip, in every directory a route reads from.
  symlinkSync(secretFile, join(confDir, 'link-conf.pdf'));
  symlinkSync(secretFile, join(confDir, 'link-wallet.pkpass'));
  symlinkSync(secretFile, join(docsDir, 'link-doc.pdf'));
  symlinkSync(secretFile, join(docsDir, LISTED_LINK));
  symlinkSync(secretFile, join(staticDir, 'link-static.pdf'));
  symlinkSync(secretFile, join(siteDir, 'link-site.pdf'));
  // A dangling link answers the same as a missing file.
  symlinkSync(join(outside.dir, 'does-not-exist'), join(confDir, 'dangling.pdf'));
  // A link whose directory is a link: the file itself is real, only the directory leads out.
  symlinkSync(join(outside.dir, 'elsewhere'), join(siteDir, 'sub'), 'dir');

  // Real files, which must keep working exactly as before.
  writeFileSync(join(confDir, 'real-conf.pdf'), REAL);
  writeFileSync(join(confDir, 'real-wallet.pkpass'), 'pkpass bytes');
  writeFileSync(join(docsDir, 'real-doc.pdf'), REAL);
  writeFileSync(join(docsDir, LISTED_REAL), REAL);
  writeFileSync(join(staticDir, 'real-static.pdf'), REAL);
  writeFileSync(join(siteDir, 'real-site.pdf'), REAL);
  mkdirSync(join(siteDir, 'real-sub'));
  writeFileSync(join(siteDir, 'real-sub', 'nested.pdf'), REAL);
  // Trips provisioned before #706 hard-link each document from the control plane's store: a second name for the same inode.
  writeFileSync(join(outside.dir, 'store-copy.pdf'), REAL);
  linkSync(join(outside.dir, 'store-copy.pdf'), join(docsDir, HARD));
  writeFileSync(join(testTripDir(), 'documents.json'), JSON.stringify([LISTED_REAL, LISTED_LINK, HARD, LINKED_DIR_FILE]
    .map((file) => ({ file, filename: 'x.pdf', mime: 'application/pdf', links: [] }))));
});

after(() => {
  stopTestServer();
  rmSync(outside.dir, { recursive: true, force: true });
  rmSync(outside.parent, { recursive: true, force: true });
});

async function refused(path) {
  const res = await api(path, { token });
  const body = await res.text();
  assert.equal(res.status, 404, `${path} answered ${res.status}`);
  assert.deepEqual(JSON.parse(body), { error: 'not found' }, path);
  assert.ok(!body.includes('do-not-serve'), `the secret reached the body of ${path}`);
  assert.equal(res.headers.get('content-disposition'), null, `${path} offered a download`);
}

describe('a symlinked file is never served', () => {
  const routes = {
    'confirmation, in the uploads directory': '/api/bookings/confirmation/link-conf.pdf',
    'confirmation, in a trip documents directory': '/api/bookings/confirmation/link-doc.pdf',
    'confirmation, in the static confirmations directory': '/api/bookings/confirmation/link-static.pdf',
    'confirmations/view (static only)': '/confirmations/view/link-static.pdf',
    'confirmations (static only)': '/confirmations/link-static.pdf',
    'wallet-apple': '/api/bookings/wallet-apple/link-wallet.pkpass',
    'a document under the site directory': '/link-site.pdf',
    'a dangling link': '/api/bookings/confirmation/dangling.pdf',
  };
  for (const [name, path] of Object.entries(routes)) {
    test(name, () => refused(path));
  }
});

describe('a symlinked directory is never served from', () => {
  test('a trip documents directory that is itself a link to another directory holding a real file', () =>
    refused('/api/bookings/confirmation/reach.pdf'));
  test('a subdirectory of the site directory that is a link to another directory', () => refused('/sub/reach.pdf'));
  test('the same, for a document type the site route also matches', () => refused('/sub/reach.txt'));
});

describe('the document listing', () => {
  test('leaves out a symlink and a file in a linked directory, and keeps real and hard-linked documents', async () => {
    const list = await (await api('/api/trip-documents', { token })).json();
    assert.deepEqual(list.map((d) => d.file).sort(), [HARD, LISTED_REAL].sort());
  });
});

describe('real files are served as before', () => {
  const expected = (res, disposition) => {
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/pdf');
    assert.match(res.headers.get('content-disposition'), new RegExp(`^${disposition}; filename="`));
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
  };
  const cases = [
    ['confirmation from the uploads directory', '/api/bookings/confirmation/real-conf.pdf', 'inline'],
    ['confirmation from a trip documents directory', '/api/bookings/confirmation/real-doc.pdf', 'inline'],
    ['confirmation from the static directory', '/api/bookings/confirmation/real-static.pdf', 'inline'],
    ['confirmations/view', '/confirmations/view/real-static.pdf', 'inline'],
    ['confirmations', '/confirmations/real-static.pdf', 'attachment'],
    ['a document under the site directory', '/real-site.pdf', 'attachment'],
    ['a document in a real subdirectory of the site', '/real-sub/nested.pdf', 'attachment'],
    ['a hard-linked document (pre-#706 trips)', `/api/bookings/confirmation/${HARD}`, 'inline'],
  ];
  for (const [name, path, disposition] of cases) {
    test(name, async () => {
      const res = await api(path, { token });
      expected(res, disposition);
      assert.equal(await res.text(), REAL);
    });
  }

  test('wallet-apple', async () => {
    const res = await api('/api/bookings/wallet-apple/real-wallet.pkpass', { token });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/vnd.apple.pkpass');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await res.text(), 'pkpass bytes');
  });
});

describe('authentication comes before any path check', () => {
  for (const path of ['/api/bookings/confirmation/link-conf.pdf', '/api/bookings/confirmation/real-conf.pdf', '/confirmations/link-static.pdf',
    '/api/bookings/wallet-apple/link-wallet.pkpass', '/link-site.pdf', '/api/trip-documents']) {
    test(`${path} without a token is 401`, async () => {
      assert.equal((await api(path)).status, 401);
    });
  }
});

describe('the directory a route serves from may not be a link', () => {
  test('the uploads directory replaced by a link to a directory holding a real file', async () => {
    rmSync(confDir, { recursive: true, force: true });
    mkdirSync(join(outside.dir, 'swapped'));
    writeFileSync(join(outside.dir, 'swapped', 'inside.pdf'), SECRET);
    symlinkSync(join(outside.dir, 'swapped'), confDir, 'dir');
    await refused('/api/bookings/confirmation/inside.pdf');
    await refused('/api/bookings/wallet-apple/inside.pdf');
    assert.equal((await api('/api/health')).status, 200);
  });
});
