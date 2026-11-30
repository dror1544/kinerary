/**
 * hero-internal-route.test.js — GET /api/internal/control-plane/hero, the one route the control plane's dashboard reads the trip
 * site's current hero photo through (docs/specs/sprint-9/x-dashboard-user-pages.md, S2, AC-6).
 *
 * The public hero route (/api/ui/hero/:filename) needs a member's session, which the control plane does not hold; this one is the
 * exchange-key twin of it, shaped like photo-settings and plan-changes. It starts the real trip server with a control-plane
 * identity manifest and a dedicated exchange key and reads the route back:
 *
 *   - no key, a wrong key, the agent key, a member's session: 401, and no bytes;
 *   - the right key and ANOTHER trip's id (or none): 403, and no bytes;
 *   - a trip with no hero: 404;
 *   - a hero: 200 with its own image type, nosniff, no-store and the focal point as headers;
 *   - a GIF hero (the site accepts them, the dashboard does not show them): 404;
 *   - a hero file replaced by a symlink to a file outside the media directory: 404, and the target's bytes are never sent.
 *
 * The image is built in memory from base64: no binary file is committed (hard rule 3).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTestServer, stopTestServer, api, loginAsAlice, testDataDir } from './helpers/server.js';
import { freePort } from './helpers/port-guard.js';

const EXCHANGE_KEY = 'test-dedicated-exchange-key';
const AGENT_KEY = 'test-hermes-key';
const TRIP_ID = 'trip_herointernal01';
const ROUTE = '/api/internal/control-plane/hero';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGPg62/7DwAD9QIjIm2vNAAAAABJRU5ErkJggg==', 'base64');
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const SECRET = 'JWT_SECRET=do-not-serve-this-0123456789';

let token;
let scratch;
let port;

before(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'hero-internal-'));
  const manifest = join(scratch, 'identity.json');
  writeFileSync(manifest, JSON.stringify({ version: 1, tripId: TRIP_ID, owner: { userId: 'user_heroowner01', username: 'alice' } }));
  writeFileSync(join(scratch, 'secret.env'), SECRET);
  port = await freePort();
  await startTestServer({ PORT: String(port), CONTROL_PLANE_EXCHANGE_KEY: EXCHANGE_KEY, CONTROL_PLANE_IDENTITY_FILE: manifest });
  token = await loginAsAlice();
});
after(() => { stopTestServer(); rmSync(scratch, { recursive: true, force: true }); });

// The helper's api() sends only a bearer token or the agent key, so the exchange-key reads are made here.
const internal = (headers) => fetch(`http://localhost:${port}${ROUTE}`, { headers });
const good = { 'x-api-key': EXCHANGE_KEY, 'x-control-plane-trip-id': TRIP_ID };

async function uploadHero(bytes, type, name, focal = {}) {
  const body = new FormData();
  body.set('hero', new Blob([bytes], { type }), name);
  if (focal.x !== undefined) body.set('focal_x', String(focal.x));
  if (focal.y !== undefined) body.set('focal_y', String(focal.y));
  const res = await api('/api/ui-settings/hero', { method: 'POST', token, body });
  assert.equal(res.status, 200);
  return (await res.json()).hero;
}

test('with no hero set the route is a plain 404 (the dashboard then shows its plain band)', async () => {
  const res = await internal(good);
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: 'NOT_FOUND' });
});

test('no key, a wrong key, the agent key and a member session are 401 and never carry bytes', async () => {
  await uploadHero(PNG, 'image/png', 'hero.png');
  for (const [label, headers] of [
    ['no key', { 'x-control-plane-trip-id': TRIP_ID }],
    ['a wrong key', { 'x-api-key': 'not-the-key', 'x-control-plane-trip-id': TRIP_ID }],
    ['the agent key', { 'x-api-key': AGENT_KEY, 'x-control-plane-trip-id': TRIP_ID }],
    ['a member bearer token', { authorization: `Bearer ${token}`, 'x-control-plane-trip-id': TRIP_ID }],
  ]) {
    const res = await internal(headers);
    const body = Buffer.from(await res.arrayBuffer());
    assert.equal(res.status, 401, label);
    assert.ok(!body.equals(PNG), `${label}: the image was sent`);
    assert.match(res.headers.get('content-type'), /json/, label);
  }
});

test('the right key with another trip id, or none, is 403 and carries no bytes', async () => {
  for (const headers of [{ 'x-api-key': EXCHANGE_KEY, 'x-control-plane-trip-id': 'trip_someoneelse01' }, { 'x-api-key': EXCHANGE_KEY }]) {
    const res = await internal(headers);
    assert.equal(res.status, 403);
    assert.ok(!Buffer.from(await res.arrayBuffer()).equals(PNG));
  }
});

test('a hero is returned with its own type, nosniff, no-store, and the focal point as headers', async () => {
  await uploadHero(PNG, 'image/png', 'hero.png', { x: 0.25, y: 0.75 });
  const res = await internal(good);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-hero-focal-x'), '0.25');
  assert.equal(res.headers.get('x-hero-focal-y'), '0.75');
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG);
});

test('a focal point dragged to a long fraction is sent as at most four decimals, plain digits (the gateway and portal accept no more)', async () => {
  await uploadHero(PNG, 'image/png', 'hero.png', { x: 0.3333333333333333, y: 0.00000001 });
  const res = await internal(good);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-hero-focal-x'), '0.3333');
  assert.equal(res.headers.get('x-hero-focal-y'), '0');
  for (const name of ['x-hero-focal-x', 'x-hero-focal-y']) assert.match(res.headers.get(name), /^(?:0(?:\.\d{1,6})?|1(?:\.0{1,6})?)$/);
});

test('a GIF hero is not returned: the dashboard shows only jpeg, png, webp and avif', async () => {
  await uploadHero(GIF, 'image/gif', 'hero.gif');
  const res = await internal(good);
  assert.equal(res.status, 404);
  assert.ok(!Buffer.from(await res.arrayBuffer()).equals(GIF));
});

test('a hero file that is a symlink to a file outside the media directory is refused, and its target is never sent', async () => {
  const hero = await uploadHero(PNG, 'image/png', 'hero.png');
  const file = join(testDataDir(), 'media', decodeURIComponent(hero.url.split('/').pop()));
  unlinkSync(file);
  symlinkSync(join(scratch, 'secret.env'), file);
  const res = await internal(good);
  const body = await res.text();
  assert.equal(res.status, 404);
  assert.ok(!body.includes('do-not-serve'), 'the secret reached the body');
  assert.equal(res.headers.get('x-hero-focal-x'), null);
});

test('after the hero is reverted the route is a 404 again', async () => {
  const revert = await api('/api/ui-settings/hero/revert', { method: 'POST', token });
  assert.equal(revert.status, 200);
  assert.equal((await internal(good)).status, 404);
});
