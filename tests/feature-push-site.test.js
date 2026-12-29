/**
 * feature-push-site.test.js — the site half of "the dashboard's feature switch is the ONE control"
 * (docs/specs/sprint-9/567-feature-switches.md, slice S3; owner's decision 2026-12-09, Option C).
 *
 *   POST /api/internal/control-plane/features   { tripId, switches: { <registered name>: true|false, ... } }
 *
 * The control plane (through the runtime gateway) pushes the RESOLVED value of the trip's site switches. The site keeps the
 * last value it was given in its own SQLite and lets it win over the boot block in trip.config.json: `featureOn` and the
 * `features` node of GET /api/config both read it. This file pins:
 *
 *   - the gate: exchange key + this trip's id, exactly as the other /api/internal/control-plane/* routes (401 / 403 / 503);
 *   - the closed contract: a registered name with a boolean value, all or nothing (one bad entry writes nothing);
 *   - the overlay: a pushed ON turns a switch on, a pushed OFF turns a file-ON switch off, an absent value keeps the file;
 *   - persistence across a restart, and a stored row that is not the site's own (another trip's, an unregistered name) is ignored;
 *   - a standalone site (no control-plane identity) keeps the file as its control;
 *   - GET /api/config follows the same overlay and still serves only member-visible names (the blanket rule).
 *
 * Over HTTP, against the real server, as the gateway and a member would call it. web_chat is the switch used: it gates a route
 * (`/api/chat/*` answers 409 feature_off) and is member-visible (the chat button reads features.web_chat).
 */
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, cpSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort } from './helpers/port-guard.js';
import { makeFeatureOn, applyFeatureOverlay } from '../shared/config-visibility.js';
import { FEATURE_SWITCHES } from '../shared/feature-switches.js';

const require = createRequire(import.meta.url);
const Database = require('../server/node_modules/better-sqlite3');
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..');
const FIXTURE = JSON.parse(readFileSync(join(HERE, 'fixtures', 'trip.config.json'), 'utf8'));
const AGENT_KEY = 'test-hermes-key';
const EXCHANGE_KEY = 'test-dedicated-exchange-key';
const TRIP_ID = 'trip_featurepush01';
const OTHER_TRIP_ID = 'trip_someoneelse02';
const ROUTE = '/api/internal/control-plane/features';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const roots = [];
after(() => { for (const dir of roots) rmSync(dir, { recursive: true, force: true }); });

/**
 * Boots the real server on a data dir. `dataDir` given: a restart over the same files. `identity: false`: a standalone site
 * (no control-plane manifest). Returns helpers and `stop()`.
 */
async function boot({ features, identity = true, dataDir } = {}) {
  const port = await freePort();
  const base = `http://localhost:${port}`;
  if (!dataDir) {
    dataDir = mkdtempSync(join(tmpdir(), 'feature-push-'));
    roots.push(dataDir);
    const tripDir = join(dataDir, 'trip');
    cpSync(join(HERE, 'fixtures'), tripDir, { recursive: true });
    const cfg = JSON.parse(JSON.stringify(FIXTURE));
    if (features !== undefined) cfg.features = features;
    writeFileSync(join(tripDir, 'trip.config.json'), JSON.stringify(cfg, null, 2));
    mkdirSync(join(dataDir, 'site'), { recursive: true });
    writeFileSync(join(dataDir, 'identity.json'), JSON.stringify({ version: 1, tripId: TRIP_ID, owner: { userId: 'user_pushowner001', username: 'alice' } }));
  }
  const env = {
    ...process.env, PORT: String(port), TRIP_DIR: join(dataDir, 'trip'), DATA_DIR: dataDir,
    SITE_DIR: join(dataDir, 'site'), AVATARS_DIR: join(dataDir, 'avatars'),
    JWT_SECRET: 'test-secret-000', IMMICH_URL: '', IMMICH_API_KEY: '', HERMES_API_KEY: AGENT_KEY, SEED_PASSWORD: '1234',
    CONTROL_PLANE_EXCHANGE_KEY: EXCHANGE_KEY,
    CONTROL_PLANE_IDENTITY_FILE: identity ? join(dataDir, 'identity.json') : join(dataDir, 'no-such-identity.json'),
  };
  const proc = spawn('node', [join(REPO, 'server', 'server.js')], { cwd: join(REPO, 'server'), env });
  let log = '';
  proc.stderr.on('data', (c) => { log += c; });
  proc.stdout.on('data', (c) => { log += c; });
  await new Promise((resolve, reject) => {
    const t = setInterval(() => { if (log.includes('Trip server running on')) { clearInterval(t); resolve(); } }, 20);
    proc.on('exit', (code) => { clearInterval(t); reject(new Error(`server exited ${code}: ${log}`)); });
    setTimeout(() => { clearInterval(t); reject(new Error(`boot timeout: ${log}`)); }, 15_000);
  });
  const call = async (headers, path, init = {}) => {
    const res = await fetch(`${base}${path}`, { ...init, headers: { ...headers, ...(init.body ? { 'Content-Type': 'application/json' } : {}) } });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, text, body };
  };
  const tokenFor = async (username) => {
    for (let i = 0; i < 30; i++) {
      const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password: '1234' }) });
      if (r.ok) return (await r.json()).token;
      await sleep(100);
    }
    throw new Error(`${username} could not log in`);
  };
  const bob = { Authorization: `Bearer ${await tokenFor('bob')}` };
  const agent = { 'x-api-key': AGENT_KEY };
  const db = () => { const d = new Database(join(dataDir, 'trip.db')); d.pragma('busy_timeout = 3000'); return d; };
  const push = (switches, { key = EXCHANGE_KEY, trip = TRIP_ID, raw } = {}) => call(
    key ? { 'x-api-key': key } : {}, ROUTE,
    { method: 'POST', body: raw ?? JSON.stringify({ ...(trip ? { tripId: trip } : {}), ...(switches === undefined ? {} : { switches }) }) });
  const memberConfig = async () => (await call(bob, '/api/config')).body;
  const memberChat = async () => (await call(bob, '/api/chat/changes')).status;
  const rows = () => { const d = db(); try { return d.prepare('SELECT * FROM feature_switches_pushed ORDER BY name').all(); } catch { return null; } finally { d.close(); } };
  const stop = async () => { proc.kill(); await new Promise((resolve) => { proc.on('exit', resolve); setTimeout(resolve, 2000); }); };
  return { base, dataDir, call, bob, agent, db, push, memberConfig, memberChat, rows, stop, log: () => log };
}

describe('the gate: exchange key + this trip id, as every /api/internal/control-plane/* route', () => {
  test('no key, a wrong key, the agent key: 401 and nothing written; a wrong trip id: 403 TRIP_MISMATCH and nothing written', async () => {
    const t = await boot();
    try {
      for (const key of [null, 'nope', AGENT_KEY]) {
        const res = await t.push({ web_chat: true }, { key });
        assert.equal(res.status, 401, `key ${key}`);
        assert.deepEqual(res.body, { error: 'AUTHENTICATION_REQUIRED' });
      }
      const mismatch = await t.push({ web_chat: true }, { trip: OTHER_TRIP_ID });
      assert.equal(mismatch.status, 403);
      assert.deepEqual(mismatch.body, { error: 'TRIP_MISMATCH' });
      const noTrip = await t.push({ web_chat: true }, { trip: null });
      assert.equal(noTrip.status, 403);
      // a member's own session is not the exchange key
      const asMember = await t.call({ ...t.bob }, ROUTE, { method: 'POST', body: JSON.stringify({ tripId: TRIP_ID, switches: { web_chat: true } }) });
      assert.equal(asMember.status, 401);
      assert.deepEqual(t.rows() ?? [], [], 'nothing written by any refused request');
      assert.equal(await t.memberChat(), 409, 'web_chat is still off');
    } finally { await t.stop(); }
  });

  test('a standalone site (no control-plane identity) refuses the push with 503 and keeps the file as its control', async () => {
    const t = await boot({ identity: false, features: { web_chat: true } });
    try {
      const res = await t.push({ web_chat: false });
      assert.equal(res.status, 503);
      assert.deepEqual(res.body, { error: 'RUNTIME_IDENTITY_NOT_CONFIGURED' });
      assert.equal(await t.memberChat(), 200, 'the file said on and still does');
      assert.deepEqual((await t.memberConfig()).features, { web_chat: true });
    } finally { await t.stop(); }
  });
});

describe('the contract: registered names, boolean values, all or nothing', () => {
  const bad = [
    ['an unregistered name', { web_chat: true, not_a_real_switch: true }],
    ['a name that only looks registered', { Web_Chat: true }],
    ['a string "true"', { web_chat: 'true' }],
    ['the number 1', { web_chat: 1 }],
    ['null', { web_chat: null }],
    ['an object', { web_chat: { on: true } }],
    ['an array of switches', ['web_chat']],
    ['a string for the map', 'web_chat'],
    ['an empty map', {}],
    ['a map with more entries than any registry', Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`switch_number_${i}`, true]))],
    ['a prototype key', JSON.parse('{"__proto__": true, "web_chat": true}')],
  ];
  for (const [label, switches] of bad) {
    test(`${label}: 400 INVALID_REQUEST and not one row written`, async () => {
      const t = await boot();
      try {
        const res = await t.push(switches);
        assert.equal(res.status, 400);
        assert.deepEqual(res.body, { error: 'INVALID_REQUEST' });
        assert.deepEqual(t.rows() ?? [], []);
        assert.equal(await t.memberChat(), 409);
        assert.ok(!('features' in (await t.memberConfig())));
      } finally { await t.stop(); }
    });
  }

  test('a REGISTERED name whose code does not run on the site (not a site-surface switch) is refused: 400 and nothing written, even beside a good one', async () => {
    const notSite = FEATURE_SWITCHES.find((entry) => !entry.surfaces.includes('site'));
    assert.ok(notSite, 'the registry holds a switch that is not for the site');
    const t = await boot();
    try {
      for (const switches of [{ [notSite.name]: true }, { web_chat: true, [notSite.name]: true }]) {
        const res = await t.push(switches);
        assert.equal(res.status, 400, JSON.stringify(Object.keys(switches)));
        assert.deepEqual(res.body, { error: 'INVALID_REQUEST' });
      }
      assert.deepEqual(t.rows() ?? [], []);
      assert.equal(await t.memberChat(), 409);
    } finally { await t.stop(); }
  });

  test('a missing `switches` and a body that is not JSON are 400, not a crash', async () => {
    const t = await boot();
    try {
      assert.equal((await t.push(undefined)).status, 400);
      const garbage = await t.push(undefined, { raw: '{"tripId":' });
      assert.ok([400, 403].includes(garbage.status), `status ${garbage.status}`);
      assert.deepEqual(t.rows() ?? [], []);
    } finally { await t.stop(); }
  });

  test('a bad push after a good one leaves the good one as it was', async () => {
    const t = await boot();
    try {
      assert.equal((await t.push({ web_chat: true })).status, 200);
      assert.equal((await t.push({ web_chat: false, not_a_real_switch: true })).status, 400);
      assert.equal(await t.memberChat(), 200, 'still on');
      assert.deepEqual(t.rows().map((r) => [r.name, r.enabled]), [['web_chat', 1]]);
    } finally { await t.stop(); }
  });
});

describe('the overlay: the pushed value wins over the boot block; absent keeps the file', () => {
  test('off in the file, pushed ON: the chat route opens and /api/config serves features.web_chat; pushed OFF closes it again', async () => {
    const t = await boot();
    try {
      assert.equal(await t.memberChat(), 409);
      assert.ok(!('features' in (await t.memberConfig())));
      const on = await t.push({ web_chat: true });
      assert.equal(on.status, 200);
      assert.deepEqual(on.body, { ok: true, changed: 1 });
      assert.equal(await t.memberChat(), 200);
      assert.deepEqual((await t.memberConfig()).features, { web_chat: true });
      const again = await t.push({ web_chat: true });
      assert.deepEqual(again.body, { ok: true, changed: 0 }, 'an idempotent repeat changes nothing');
      assert.equal((await t.push({ web_chat: false })).status, 200);
      assert.equal(await t.memberChat(), 409);
      assert.ok(!('features' in (await t.memberConfig())), 'nothing left to serve: no node at all');
    } finally { await t.stop(); }
  });

  test('ON in the file, pushed OFF: it is off, in the gate and in /api/config; a switch never pushed keeps the file', async () => {
    const t = await boot({ features: { web_chat: true, web_chat_dictation: true } });
    try {
      assert.equal(await t.memberChat(), 200);
      assert.deepEqual((await t.memberConfig()).features, { web_chat: true, web_chat_dictation: true });
      assert.equal((await t.push({ web_chat: false })).status, 200);
      assert.equal(await t.memberChat(), 409);
      assert.deepEqual((await t.memberConfig()).features, { web_chat_dictation: true }, 'only the pushed switch moved');
    } finally { await t.stop(); }
  });

  test('a pushed ON for a switch members may not be told about acts server-side and is never served', async () => {
    const t = await boot();
    try {
      assert.equal((await t.push({ telegram_identity_link: true, web_chat: true })).status, 200);
      const served = await t.memberConfig();
      assert.deepEqual(served.features, { web_chat: true }, 'the allow-list still holds: the hidden name is not served');
      assert.ok(!JSON.stringify(served).includes('telegram_identity_link'));
      const asAgent = await t.call(t.agent, '/api/config');
      assert.ok(!JSON.stringify(asAgent.body).includes('telegram_identity_link'));
    } finally { await t.stop(); }
  });

  test('the push is reported by counts only: no name, no trip id in the answer or in the server log', async () => {
    const t = await boot();
    try {
      const res = await t.push({ web_chat: true });
      assert.ok(!res.text.includes('web_chat') && !res.text.includes(TRIP_ID));
      // The line travels through the child's stdout pipe, so it can arrive after the HTTP answer.
      for (let i = 0; i < 100 && !t.log().includes('feature_push.applied'); i++) await new Promise((r) => setTimeout(r, 50));
      const log = t.log();
      assert.ok(!log.includes(EXCHANGE_KEY) && !log.includes(AGENT_KEY));
      assert.ok(!log.includes('web_chat') && !log.includes(TRIP_ID), 'the server log names no switch and no trip id for a push');
      assert.match(log, /feature_push\.applied: 1 switch value/);
    } finally { await t.stop(); }
  });
});

describe('persistence: the last pushed value survives a restart and is the site\'s own', () => {
  test('pushed ON, restarted over the same files: still on, with the file unchanged', async () => {
    const first = await boot();
    const before = readFileSync(join(first.dataDir, 'trip', 'trip.config.json'), 'utf8');
    assert.equal((await first.push({ web_chat: true })).status, 200);
    await first.stop();
    const second = await boot({ dataDir: first.dataDir });
    try {
      assert.equal(await second.memberChat(), 200);
      assert.deepEqual((await second.memberConfig()).features, { web_chat: true });
      assert.equal(readFileSync(join(first.dataDir, 'trip', 'trip.config.json'), 'utf8'), before, 'the site process never writes the shared trip.config.json');
    } finally { await second.stop(); }
  });

  test('a stored row for another trip, for an unregistered name, or for a switch the registry later dropped is ignored: the file answers', async () => {
    const first = await boot({ features: { web_chat: true } });
    assert.equal((await first.push({ web_chat_dictation: true })).status, 200);
    await first.stop();
    const d = new Database(join(first.dataDir, 'trip.db'));
    d.prepare('INSERT INTO feature_switches_pushed (trip_id, name, enabled, pushed_at) VALUES (?, ?, 0, ?)').run(OTHER_TRIP_ID, 'web_chat', new Date().toISOString());
    d.prepare('INSERT INTO feature_switches_pushed (trip_id, name, enabled, pushed_at) VALUES (?, ?, 1, ?)').run(TRIP_ID, 'not_a_real_switch', new Date().toISOString());
    d.close();
    const second = await boot({ dataDir: first.dataDir });
    try {
      assert.equal(await second.memberChat(), 200, "another trip's OFF for web_chat did not apply");
      assert.deepEqual((await second.memberConfig()).features, { web_chat: true, web_chat_dictation: true });
      assert.ok(!JSON.stringify(await second.memberConfig()).includes('not_a_real_switch'));
    } finally { await second.stop(); }
  });

  test('a standalone site ignores rows even when the table holds them', async () => {
    const first = await boot();
    assert.equal((await first.push({ web_chat: true })).status, 200);
    await first.stop();
    const second = await boot({ dataDir: first.dataDir, identity: false });
    try {
      assert.equal(await second.memberChat(), 409, 'no identity: the file (no block) is the only control');
      assert.ok(!('features' in (await second.memberConfig())));
    } finally { await second.stop(); }
  });
});

describe('the helpers the site and getPublicConfig share (shared/config-visibility.js)', () => {
  test('makeFeatureOn: an overlay answer of exactly true/false wins; anything else falls through to the file', () => {
    const quiet = { warn() {} };
    const fileOn = { web_chat: true };
    const on = (overlay) => makeFeatureOn(fileOn, quiet, undefined, overlay)('web_chat');
    assert.equal(on(() => false), false);
    assert.equal(on(() => true), true);
    for (const odd of [undefined, null, 0, 1, 'false', 'true', {}]) assert.equal(on(() => odd), true, `overlay ${JSON.stringify(odd)} must not turn the file's ON off`);
    assert.equal(makeFeatureOn(undefined, quiet, undefined, () => 1)('web_chat'), false, 'a non-boolean overlay never turns a switch ON');
    assert.equal(makeFeatureOn(undefined, quiet, undefined, () => { throw new Error('store down'); })('web_chat'), false, 'a throwing store fails safe: the file answers');
    assert.equal(makeFeatureOn(fileOn, quiet, undefined, () => { throw new Error('store down'); })('web_chat'), true, '...and the file said on');
  });

  test('applyFeatureOverlay: sets true, removes false, never mutates its input, and ignores names the registry does not hold', () => {
    const cfg = { meta: { title: 'x' }, features: { web_chat: true, web_chat_dictation: true } };
    const frozen = JSON.stringify(cfg);
    const out = applyFeatureOverlay(cfg, { web_chat: false, telegram_identity_link: true, ghost: true });
    assert.deepEqual(out.features, { web_chat_dictation: true, telegram_identity_link: true });
    assert.equal(JSON.stringify(cfg), frozen);
    assert.deepEqual(applyFeatureOverlay({ meta: {} }, { web_chat: true }).features, { web_chat: true });
    assert.ok(!('features' in applyFeatureOverlay({ meta: {} }, {})));
    assert.deepEqual(applyFeatureOverlay({ features: 'junk' }, { web_chat: true }).features, { web_chat: true });
    assert.deepEqual(applyFeatureOverlay({ features: { web_chat: true } }, {}).features, { web_chat: true }, 'an empty overlay is the file');
  });
});
