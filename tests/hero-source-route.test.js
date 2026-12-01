/**
 * hero-source-route.test.js — GET /api/internal/control-plane/hero-source, the route the control plane's dashboard asks which
 * photo the trip site itself shows as its hero when no hero was uploaded
 * (docs/specs/sprint-9/x-dashboard-user-pages.md, S2b, AC-6b).
 *
 * The answer is an ADDRESS (`{ url }`), never bytes: neither the site nor the control plane fetches the image, the organizer's
 * browser does. So the whole risk is which strings may be handed on, and this file drives that rule with the real server and a
 * real config:
 *
 *   - the gate is the hero route's: no key, a wrong key, the agent key, a member's session 401; another trip's id 403;
 *   - the order is meta.homePhoto, phases[0].hero.photo, meta.mapPhoto, then the other phases' hero.photo, and a candidate that is
 *     not a plain public https address is SKIPPED, the next one answered;
 *   - every bad form is a 404 (http, credentials, a port, an IP literal, a private-network name, data:, javascript:, a
 *     protocol-relative address, a site-relative path, over 2048 characters, a control character, a space, a backslash);
 *   - the body is exactly `{ url }`, with nothing else of the config in it.
 *
 * The config is read once at boot, so each scenario boots its own server over a config built for it (`configure`).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTestServer, stopTestServer, loginAsAlice } from './helpers/server.js';
import { freePort } from './helpers/port-guard.js';

const EXCHANGE_KEY = 'test-dedicated-exchange-key';
const AGENT_KEY = 'test-hermes-key';
const TRIP_ID = 'trip_herosource01';
const ROUTE = '/api/internal/control-plane/hero-source';
const SECRET_NOTE = 'private-note-do-not-serve';
const good = { 'x-api-key': EXCHANGE_KEY, 'x-control-plane-trip-id': TRIP_ID };

const scratch = mkdtempSync(join(tmpdir(), 'hero-source-'));
const manifest = join(scratch, 'identity.json');
writeFileSync(manifest, JSON.stringify({ version: 1, tripId: TRIP_ID, owner: { userId: 'user_herosource1', username: 'alice' } }));
after(() => { stopTestServer(); rmSync(scratch, { recursive: true, force: true }); });

/** Boot a server over the fixture trip with these photo fields (the others are emptied), and return a caller for the route. */
async function boot({ home, map, phases = [] }) {
  stopTestServer();
  const port = await freePort();
  await startTestServer({ PORT: String(port), CONTROL_PLANE_EXCHANGE_KEY: EXCHANGE_KEY, CONTROL_PLANE_IDENTITY_FILE: manifest }, {
    configure(config) {
      config.meta = { ...config.meta, notes: SECRET_NOTE };
      delete config.meta.homePhoto; delete config.meta.mapPhoto;
      if (home !== undefined) config.meta.homePhoto = home;
      if (map !== undefined) config.meta.mapPhoto = map;
      const template = config.phases[0];
      config.phases = phases.map((photo, index) => ({
        ...structuredClone(template), id: index < 2 ? config.phases[index].id : `extra${index}`,
        hero: { ...template.hero, photo },
      }));
      if (config.phases.length === 0) config.phases = [{ ...structuredClone(template), hero: { ...template.hero, photo: '' } }];
    },
  });
  return { port, call: (headers = good) => fetch(`http://localhost:${port}${ROUTE}`, { headers }) };
}
const urlOf = async (site) => {
  const res = await site.call();
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text), headers: res.headers };
};
const GOOD = (name) => `https://images.example.test/${name}?w=2400&q=80&auto=format&fit=crop`;

test('the right key: 200 with exactly { url }, the address as the config names it, no-store, and no other field of the config', async () => {
  const site = await boot({ home: GOOD('home'), map: GOOD('map'), phases: [GOOD('p0'), GOOD('p1')] });
  const r = await urlOf(site);
  console.log(`EVIDENCE site hero-source, key + trip id: HTTP ${r.status} cache-control=${r.headers.get('cache-control')} body=${r.text}`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { url: GOOD('home') });
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.ok(!r.text.includes(SECRET_NOTE) && !r.text.includes('Test Trip') && !r.text.includes('"meta"'), 'nothing else of the config');
});

test('no key, a wrong key, the agent key and a member session are 401 and carry no address; another trip id (or none) is 403', async () => {
  const site = await boot({ home: GOOD('home') });
  const token = await loginAsAlice();
  for (const [label, headers] of [
    ['no key', { 'x-control-plane-trip-id': TRIP_ID }],
    ['a wrong key', { 'x-api-key': 'not-the-key', 'x-control-plane-trip-id': TRIP_ID }],
    ['the agent key', { 'x-api-key': AGENT_KEY, 'x-control-plane-trip-id': TRIP_ID }],
    ['a member bearer token', { authorization: `Bearer ${token}`, 'x-control-plane-trip-id': TRIP_ID }],
  ]) {
    const res = await site.call(headers);
    const text = await res.text();
    console.log(`EVIDENCE site hero-source, ${label}: HTTP ${res.status} body=${text}`);
    assert.equal(res.status, 401, label);
    assert.ok(!text.includes('images.example.test'), `${label}: the address was sent`);
  }
  for (const headers of [{ 'x-api-key': EXCHANGE_KEY, 'x-control-plane-trip-id': 'trip_someoneelse01' }, { 'x-api-key': EXCHANGE_KEY }]) {
    const res = await site.call(headers);
    const text = await res.text();
    console.log(`EVIDENCE site hero-source, key with trip id ${headers['x-control-plane-trip-id'] ?? '(none)'}: HTTP ${res.status} body=${text}`);
    assert.equal(res.status, 403);
    assert.ok(!text.includes('images.example.test'));
  }
});

test('the order: homePhoto, then the first phase, then mapPhoto, then the other phases', async () => {
  const steps = [
    [{ home: GOOD('home'), map: GOOD('map'), phases: [GOOD('p0'), GOOD('p1'), GOOD('p2')] }, 'home'],
    [{ map: GOOD('map'), phases: [GOOD('p0'), GOOD('p1'), GOOD('p2')] }, 'p0'],
    [{ map: GOOD('map'), phases: ['', GOOD('p1'), GOOD('p2')] }, 'map'],
    [{ phases: ['', GOOD('p1'), GOOD('p2')] }, 'p1'],
    [{ phases: ['', '', GOOD('p2')] }, 'p2'],
  ];
  for (const [fields, expected] of steps) {
    const r = await urlOf(await boot(fields));
    assert.equal(r.status, 200, expected);
    assert.deepEqual(r.body, { url: GOOD(expected) }, expected);
  }
});

test('no photo anywhere is a plain 404 with the fixed body', async () => {
  const r = await urlOf(await boot({ phases: ['', ''] }));
  assert.equal(r.status, 404);
  assert.deepEqual(r.body, { error: 'NOT_FOUND' });
});

const BAD = [
  ['http', 'http://images.example.test/a.jpg'],
  ['credentials', 'https://user:pass@images.example.test/a.jpg'],
  ['a user name only', 'https://user@images.example.test/a.jpg'],
  ['an explicit port', 'https://images.example.test:8443/a.jpg'],
  ['the default port written out', 'https://images.example.test:443/a.jpg'],
  ['an IPv4 literal', 'https://203.0.113.9/a.jpg'],
  ['a loopback literal', 'https://127.0.0.1/a.jpg'],
  ['an integer address', 'https://2130706433/a.jpg'],
  ['a hex address', 'https://0x7f.1/a.jpg'],
  ['an IPv6 literal', 'https://[::1]/a.jpg'],
  ['a .lan name', 'https://nas.lan/a.jpg'],
  ['a .local name', 'https://printer.local/a.jpg'],
  ['an .internal name', 'https://photos.internal/a.jpg'],
  ['a name with no dot', 'https://intranet/a.jpg'],
  ['a percent-encoded host', 'https://images.exampl%65.test/a.jpg'],
  ['a trailing-dot host', 'https://images.example.test./a.jpg'],
  ['data:', 'data:image/png;base64,iVBORw0KGgo='],
  ['javascript:', 'javascript:alert(1)'],
  ['a protocol-relative address', '//images.example.test/a.jpg'],
  ['a site-relative path', '/media/hero.jpg'],
  ['a relative path', 'hero.jpg'],
  ['over 2048 characters', `https://images.example.test/${'a'.repeat(2048)}.jpg`],
  ['a tab inside', 'https://images.exam\tple.test/a.jpg'],
  ['a newline inside', 'https://images.example.test/a\n.jpg'],
  ['a NUL inside', 'https://images.example.test/a\u0000.jpg'],
  ['a space inside', 'https://images.example.test/a b.jpg'],
  ['a backslash', 'https://images.example.test\\@evil.test/a.jpg'],
  ['a file: address', 'file:///etc/passwd'],
  ['not a string', 42],
];
test('every bad form is a 404 and the address is not echoed', async () => {
  for (const [label, bad] of BAD) {
    const r = await urlOf(await boot({ home: bad, phases: ['', ''] }));
    if (['http', 'credentials', 'an IPv4 literal', 'a site-relative path'].includes(label)) console.log(`EVIDENCE site hero-source, config names ${label}: HTTP ${r.status} body=${r.text}`);
    assert.equal(r.status, 404, label);
    assert.deepEqual(r.body, { error: 'NOT_FOUND' }, label);
  }
});

test('a bad candidate is SKIPPED and the next good one is answered (a site-relative path does not end the search)', async () => {
  const r = await urlOf(await boot({ home: '/media/hero.jpg', map: 'http://images.example.test/m.jpg', phases: ['https://u:p@images.example.test/a.jpg', GOOD('p1')] }));
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { url: GOOD('p1') });
});

test('the address is answered in its parsed form (host in lower case, spaces never), and a surrounding blank is trimmed as the site does', async () => {
  const r = await urlOf(await boot({ home: '  https://Images.Example.TEST/Photo.jpg?w=1  ', phases: ['', ''] }));
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { url: 'https://images.example.test/Photo.jpg?w=1' });
});

// Boundary review of #754, F2: the route's four candidates must be exactly fields the allow-list serves to a member. If one is
// ever withheld there, this fails and the route (which reads through publicConfig) stops serving it with no further change.
test('the four photo fields the route may answer are all allow-listed by shared/config-visibility.js, and the route reads through that list', async () => {
  const { createRequire } = await import('node:module');
  const { readFileSync } = await import('node:fs');
  const require = createRequire(import.meta.url);
  const { publicConfig } = require('../shared/config-visibility.js');
  const probe = { meta: { homePhoto: 'https://a.example.test/h.jpg', mapPhoto: 'https://a.example.test/m.jpg', notes: 'PRIVATE' },
    phases: [{ id: 'p0', hero: { photo: 'https://a.example.test/0.jpg' } }, { id: 'p1', hero: { photo: 'https://a.example.test/1.jpg' } }] };
  const served = publicConfig(probe);
  assert.equal(served.meta.homePhoto, probe.meta.homePhoto);
  assert.equal(served.meta.mapPhoto, probe.meta.mapPhoto);
  assert.deepEqual(served.phases.map((phase) => phase.hero.photo), ['https://a.example.test/0.jpg', 'https://a.example.test/1.jpg']);
  assert.equal(served.meta.notes, undefined, 'a field off the list is not in the projection the route reads');
  const source = readFileSync(new URL('../server/living-journey.js', import.meta.url), 'utf8');
  const handler = source.slice(source.indexOf("app.get('/api/internal/control-plane/hero-source'"));
  assert.match(handler.slice(0, 900), /const config = publicConfig\(cfg\(\)\);/, 'the handler reads the allow-listed projection, not cfg() itself');
});
