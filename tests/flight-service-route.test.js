/**
 * flight-service-route.test.js — the shared flight service's two site routes over the real running server
 * (docs/specs/sprint-9/x-flight-status-service.md). The site has NO provider key of its own here; the control plane asks what it
 * wants (GET .../flight-watch/wanted) and posts what it found (POST .../flight-watch/observations), behind internal().
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, cpSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort } from './helpers/port-guard.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..');
const FIXTURE = JSON.parse(readFileSync(join(HERE, 'fixtures', 'trip.config.json'), 'utf8'));
const AGENT_KEY = 'test-hermes-key';
const EXCHANGE_KEY = 'test-dedicated-exchange-key';
const TRIP_ID = 'trip_flightwatch01';
const BASE = '/api/internal/control-plane/flight-watch';

async function withServer(features, fn) {
  const state = {};
  const port = await freePort();
  const base = `http://localhost:${port}`;
  const dataDir = mkdtempSync(join(tmpdir(), 'trip-flight-watch-'));
  const tripDir = join(dataDir, 'trip');
  cpSync(join(HERE, 'fixtures'), tripDir, { recursive: true });
  const cfg = JSON.parse(JSON.stringify(FIXTURE));
  if (features !== undefined) cfg.features = features;
  writeFileSync(join(tripDir, 'trip.config.json'), JSON.stringify(cfg, null, 2));
  mkdirSync(join(dataDir, 'site'), { recursive: true });
  const manifest = join(dataDir, 'identity.json');
  writeFileSync(manifest, JSON.stringify({ version: 1, tripId: TRIP_ID, owner: { userId: 'user_flightowner1', username: 'alice' } }));
  const proc = spawn('node', [join(REPO, 'server', 'server.js')], {
    cwd: join(REPO, 'server'),
    env: { ...process.env, PORT: String(port), TRIP_DIR: tripDir, DATA_DIR: dataDir, SITE_DIR: join(dataDir, 'site'), AVATARS_DIR: join(dataDir, 'avatars'),
      JWT_SECRET: 'test-secret-000', IMMICH_URL: '', IMMICH_API_KEY: '', HERMES_API_KEY: AGENT_KEY, SEED_PASSWORD: '1234',
      CONTROL_PLANE_EXCHANGE_KEY: EXCHANGE_KEY, CONTROL_PLANE_IDENTITY_FILE: manifest,
      FLIGHTAWARE_API_KEY: '' },
  });
  let log = '';
  proc.stderr.on('data', (c) => { log += c; });
  proc.stdout.on('data', (c) => { log += c; });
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
        await new Promise((res) => setTimeout(res, 100));
      }
      throw new Error(`${username} could not log in`);
    };
    const member = { Authorization: `Bearer ${await tokenFor('bob')}` };
    const organizer = { Authorization: `Bearer ${await tokenFor('alice')}` };
    const agent = { 'X-API-Key': AGENT_KEY };
    const call = async (headers, path, init = {}) => {
      const res = await fetch(`${base}${path}`, { ...init, headers: { ...headers, ...(init.body ? { 'Content-Type': 'application/json' } : {}) } });
      const text = await res.text();
      let body = null;
      try { body = JSON.parse(text); } catch { /* not JSON */ }
      return { status: res.status, text, body };
    };
    const feed = { 'x-api-key': EXCHANGE_KEY, 'x-control-plane-trip-id': TRIP_ID };
    const wanted = (headers = feed) => call(headers, `${BASE}/wanted`);
    const observe = (body, headers = feed) => call(headers, `${BASE}/observations`, { method: 'POST', body: JSON.stringify(body) });
    const changes = (since) => call(feed, `/api/internal/control-plane/flight-changes${since === undefined ? '' : `?since=${since}`}`);
    // A flight two hours from now, on its own UTC day, so the watcher's window holds whatever the time of day.
    state.out = Date.now() + 2 * 3_600_000;
    const today = new Date(state.out).toISOString().slice(0, 10);
    const added = await call(organizer, '/api/bookings', { method: 'POST', body: JSON.stringify({ phase: 'ny', type: 'flight', name: 'LY 8801 JFK → TLV', date_from: today, confirmation: 'SECRET-PNR-77', passengers: 'Alice Secret, Bob Secret', notes: 'private note' }) });
    assert.equal(added.status, 200, added.text);
    return await fn({ member, organizer, agent, call, wanted, observe, changes, state, base, today });
  } finally {
    proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 150));
    rmSync(dataDir, { recursive: true, force: true });
  }
}

const ON = { flight_status_watch: true };
const instance = (state, over = {}) => ({
  status: 'Expected', cancelled: false, diverted: false,
  scheduled_out: new Date(state.out).toISOString(), estimated_out: new Date(state.out).toISOString(),
  scheduled_in: new Date(state.out + 3 * 3_600_000).toISOString(), estimated_in: new Date(state.out + 3 * 3_600_000).toISOString(),
  origin: { code_iata: 'JFK', timezone: 'UTC' }, destination: { code_iata: 'TLV', timezone: 'UTC' },
  gate_origin: null, terminal_origin: null, gate_destination: null, terminal_destination: null, baggage_claim: null, ...over,
});

test('both routes refuse no key, a wrong key, the agent key and a member session; another trip is 403', async () => {
  await withServer(ON, async ({ member, agent, wanted, observe, today }) => {
    const body = { tripId: TRIP_ID, identifier: 'LY8801', date_from: today, flights: [] };
    for (const headers of [{}, { 'x-api-key': 'nope', 'x-control-plane-trip-id': TRIP_ID }, agent, member]) {
      assert.equal((await wanted(headers)).status, 401);
      assert.equal((await observe(body, headers)).status, 401);
    }
    assert.equal((await wanted({ 'x-api-key': EXCHANGE_KEY, 'x-control-plane-trip-id': 'trip_someoneelse01' })).status, 403);
    assert.equal((await observe({ ...body, tripId: 'trip_someoneelse01' }, { 'x-api-key': EXCHANGE_KEY })).status, 403);
  });
});

test('wanted lists a due flight with its route and nothing else; the organizer is told a provider is serving', async () => {
  await withServer(ON, async ({ organizer, call, wanted, today }) => {
    assert.equal((await call(organizer, '/api/settings')).body.flight_status_provider, null, 'before the control plane has asked');
    const res = await wanted();
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { flights: [{ identifier: 'LY8801', date_from: today, route: ['JFK', 'TLV'] }] });
    assert.equal(res.text.includes('SECRET-PNR-77'), false);
    assert.equal((await call(organizer, '/api/settings')).body.flight_status_provider, 'control_plane');
  });
});

test('wanted is empty when the feature switch is off or the organizer turned the check off', async () => {
  await withServer({ flight_status_watch: false }, async ({ wanted }) => {
    assert.deepEqual((await wanted()).body, { flights: [] });
  });
  await withServer(ON, async ({ organizer, call, wanted }) => {
    assert.equal((await call(organizer, '/api/settings', { method: 'PATCH', body: JSON.stringify({ flight_status_check: false }) })).status, 200);
    assert.deepEqual((await wanted()).body, { flights: [] });
  });
});

test('an observation is recorded, a later one becomes a change the control plane can read, and the page serves it', async () => {
  await withServer(ON, async ({ member, call, wanted, observe, changes, state, today }) => {
    await wanted();
    const send = (over) => observe({ tripId: TRIP_ID, identifier: 'LY8801', date_from: today, flights: [instance(state, over)] });
    assert.deepEqual((await send({})).body, { ok: true, recorded: true });
    assert.equal((await changes(0)).body.changes.length, 0, 'the first look is a baseline');
    assert.equal((await send({ gate_origin: 'B42' })).status, 200);
    const read = (await changes(0)).body;
    assert.deepEqual(read.changes.map((c) => [c.kind, c.current]), [['gate_origin', 'B42']]);
    const page = (await call(member, '/api/operations/flights')).body;
    assert.equal(page.statuses[0].status.gate_origin, 'B42');
    assert.equal(page.statuses[0].changes.length, 1);
    assert.equal(page.statuses[0].facts.confirmation !== undefined, true);
  });
});

test('a flight the site did not ask about, a malformed body and a provider error code are handled', async () => {
  await withServer(ON, async ({ wanted, observe, state, today, call, member }) => {
    await wanted();
    assert.equal((await observe({ tripId: TRIP_ID, identifier: 'DL496', date_from: today, flights: [] })).status, 404);
    for (const bad of [{ tripId: TRIP_ID, identifier: 'ly8801', date_from: today }, { tripId: TRIP_ID, identifier: 'LY8801', date_from: 'today' }, { tripId: TRIP_ID, identifier: 'LY8801', date_from: today, flights: 'x' }]) {
      assert.equal((await observe(bad)).status, 400);
    }
    // a flight on another day or route is no match, and an error code is kept as a code
    assert.equal((await observe({ tripId: TRIP_ID, identifier: 'LY8801', date_from: today, flights: [instance(state, { origin: { code_iata: 'LAX', timezone: 'UTC' } })] })).status, 200);
    assert.equal((await observe({ tripId: TRIP_ID, identifier: 'LY8801', date_from: today, error: 'BUDGET_SPENT' })).status, 200);
    const page = (await call(member, '/api/operations/flights')).body;
    assert.equal(page.statuses[0].status, null);
  });
});

test('boundary review: a flight not just handed out by wanted is refused; far-off times and a hostile id are not kept; wanted is capped', async () => {
  await withServer(ON, async ({ organizer, member, call, wanted, observe, changes, state, today }) => {
    // not handed out yet: refused
    assert.equal((await observe({ tripId: TRIP_ID, identifier: 'LY8801', date_from: today, flights: [instance(state)] })).status, 404);
    await wanted();
    const hostile = instance(state, { estimated_in: '9999-12-31T23:59:59Z', status: '<img src=x onerror=1> DELAYED', fa_flight_id: '<svg/onload=1>' });
    assert.equal((await observe({ tripId: TRIP_ID, identifier: 'LY8801', date_from: today, flights: [{ ...hostile, fa_flight_id: '<svg/onload=1>' }] })).status, 200);
    const page = (await call(member, '/api/operations/flights')).body.statuses[0];
    assert.equal(page.status.status.includes('<'), false);
    assert.equal(page.status.scheduled_in.startsWith('2'), true);
    assert.notEqual(page.status.estimated_in?.startsWith('9999'), true);
    assert.equal((await changes(0)).body.changes.length, 0);
    // many bookings: the site hands out a few at a time
    for (let i = 0; i < 12; i++) {
      await call(organizer, '/api/bookings', { method: 'POST', body: JSON.stringify({ phase: 'ny', type: 'flight', name: `ZZ${100 + i} JFK → TLV`, date_from: today }) });
    }
    const second = await wanted();
    assert.ok(second.body.flights.length <= 6, `wanted listed ${second.body.flights.length}`);
  });
});

test('a booking the provider never matched is asked about every 3 hours, not every look', async () => {
  await withServer(ON, async ({ wanted, observe, today }) => {
    assert.equal((await wanted()).body.flights.length, 1);
    assert.equal((await observe({ tripId: TRIP_ID, identifier: 'LY8801', date_from: today, flights: [] })).status, 200); // no match
    assert.deepEqual((await wanted()).body, { flights: [] });
  });
});
