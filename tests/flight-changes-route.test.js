/**
 * flight-changes-route.test.js — the flight status watch over the real running server
 * (docs/specs/sprint-9/x-flight-status-watch.md: AC-10 to AC-13).
 *
 *   - GET /api/internal/control-plane/flight-changes is behind internal(): no key, a wrong key, the agent key and a member's
 *     session are 401, another trip's id is 403, and none of them is told anything;
 *   - with the right key it serves only the closed keys, never a confirmation, passenger or note;
 *   - GET /api/operations/flights serves the observation and its changes to a member;
 *   - PATCH /api/settings takes the two organizer switches (and refuses the agent key and a non-boolean);
 *   - a change moves the `flights` resource on the event stream.
 * The real provider is never called: a stand-in answers on a port the OS picks. Its answer is written to a fixture the control
 * plane's contract test parses with the poller's schema.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, cpSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort } from './helpers/port-guard.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..');
const FIXTURE = JSON.parse(readFileSync(join(HERE, 'fixtures', 'trip.config.json'), 'utf8'));
const FIXTURE_OUT = join(REPO, 'control-plane', 'api', 'test', 'fixtures', 'flight-changes-site-response.json');
const AGENT_KEY = 'test-hermes-key';
const EXCHANGE_KEY = 'test-dedicated-exchange-key';
const PROVIDER_KEY = 'test-flightaware-key-not-real';
const TRIP_ID = 'trip_flightwatch01';
const ROUTE = '/api/internal/control-plane/flight-changes';
const TOP_KEYS = ['changes', 'changes_omitted', 'flight_gate_report', 'flight_group_report', 'flight_status_check', 'language', 'last_change_id', 'now_local', 'time_zone', 'today'];
const CHANGE_KEYS = ['current', 'date_from', 'destination_code', 'destination_tz', 'effective_arrival', 'effective_departure', 'flight_key', 'flight_name', 'id', 'identifier', 'kind', 'observed_at', 'origin_code', 'origin_tz', 'previous'];

async function withServer(features, fn) {
  const state = { gate: 'B12', departure: 0 };
  const provider = http.createServer((req, res) => {
    state.asked?.push(req.url);
    const out = new Date(state.out);
    const eff = new Date(out.getTime() + state.departure * 60_000);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ flights: [{
      fa_flight_id: 'LY8801-1-airline-0001', status: 'Scheduled', cancelled: false, diverted: false,
      scheduled_out: out.toISOString(), estimated_out: eff.toISOString(),
      scheduled_in: new Date(out.getTime() + 3 * 3_600_000).toISOString(), estimated_in: new Date(eff.getTime() + 3 * 3_600_000).toISOString(),
      gate_origin: state.gate, origin: { code_iata: 'JFK', timezone: 'UTC' }, destination: { code_iata: 'TLV', timezone: 'UTC' },
    }] }));
  });
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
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
      FLIGHT_WATCH_CADENCE_MS: '0', FLIGHTAWARE_API_KEY: PROVIDER_KEY, FLIGHTAWARE_API_BASE_URL: `http://127.0.0.1:${provider.address().port}` },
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
    const poll = (since, { key = EXCHANGE_KEY, trip = TRIP_ID } = {}) => call(
      { ...(key ? { 'x-api-key': key } : {}), ...(trip ? { 'x-control-plane-trip-id': trip } : {}) },
      `${ROUTE}${since === undefined ? '' : `?since=${encodeURIComponent(since)}`}`,
    );
    // A flight two hours from now, on its own UTC day, so the watcher's window holds whatever the time of day.
    state.out = Date.now() + 2 * 3_600_000;
    const today = new Date(state.out).toISOString().slice(0, 10);
    const added = await call(organizer, '/api/bookings', { method: 'POST', body: JSON.stringify({ phase: 'ny', type: 'flight', name: 'LY 8801 JFK → TLV', date_from: today, confirmation: 'SECRET-PNR-77', passengers: 'Alice Secret, Bob Secret', notes: 'private note' }) });
    assert.equal(added.status, 200, added.text);
    return await fn({ member, organizer, agent, call, poll, state, base, today });
  } finally {
    proc.kill('SIGTERM');
    provider.closeAllConnections?.();
    provider.close();
    await new Promise((r) => setTimeout(r, 150));
    rmSync(dataDir, { recursive: true, force: true });
  }
}

const ON = { flight_status_watch: true };

test('AC-11: no key, a wrong key, the agent key and a member session are 401; another trip is 403; nothing is told', async () => {
  await withServer(ON, async ({ member, agent, call, poll }) => {
    await call(member, '/api/operations/flights'); // a change exists to leak
    for (const [label, res] of [
      ['no key', await poll(undefined, { key: null })],
      ['a wrong key', await poll(undefined, { key: 'nope' })],
      ['the agent key', await call({ ...agent, 'x-control-plane-trip-id': TRIP_ID }, ROUTE)],
      ['a member session', await call({ ...member, 'x-control-plane-trip-id': TRIP_ID }, ROUTE)],
    ]) {
      assert.equal(res.status, 401, label);
      assert.equal(res.text.includes('last_change_id'), false, `${label}: no flight data`);
    }
    const other = await poll(undefined, { trip: 'trip_someoneelse01' });
    assert.equal(other.status, 403);
    assert.equal(other.text.includes('last_change_id'), false);
    console.log(`flight-changes gate: no key / wrong key / agent key / member -> 401; another trip -> ${other.status}`);
  });
});

test('AC-11: with the key it serves the closed keys; no since serves none and the newest id; a bad since is 400', async () => {
  await withServer(ON, async ({ member, call, poll, state }) => {
    await call(member, '/api/operations/flights'); // baseline: gate B12
    state.gate = 'B42';
    state.departure = 40;
    const flights = await call(member, '/api/operations/flights'); // within the cadence: not refreshed
    assert.equal(flights.status, 200);
    const first = await poll();
    assert.equal(first.status, 200);
    assert.deepEqual(Object.keys(first.body).sort(), TOP_KEYS);
    assert.deepEqual(first.body.changes, []);
    assert.equal(first.body.flight_status_check, true);
    assert.equal(first.body.flight_group_report, true);
    for (const bad of ['abc', '-1', '1.5', '1234567890123', '']) assert.equal((await poll(bad)).status, 400, `since=${bad}`);
    const empty = await poll(String(first.body.last_change_id));
    assert.deepEqual(empty.body.changes, []);
  });
});

test('AC-10 AC-11 AC-13: a change reaches the member route, the internal route (closed keys, no confirmation) and the event stream', async () => {
  await withServer(ON, async ({ member, call, poll, state, base }) => {
    const baseline = await call(member, '/api/operations/flights');
    assert.equal(baseline.status, 200);
    assert.equal(baseline.body.statuses[0].status.gate_origin, 'B12');
    assert.deepEqual(baseline.body.statuses[0].changes, [], 'the first look is a baseline');
    // Listen on the event stream, then let the gate and the time move.
    const stream = await fetch(`${base}/api/events`, { headers: member });
    assert.equal(stream.status, 200);
    const reader = stream.body.getReader();
    state.gate = 'B42';
    state.departure = 40;
    const served = await call(member, '/api/operations/flights');
    const entry = served.body.statuses[0];
    assert.equal(entry.source, 'flightaware');
    assert.equal(entry.status.gate_origin, 'B42');
    assert.deepEqual(entry.changes.map((c) => c.kind).sort(), ['arrival_time', 'departure_time', 'gate_origin']);
    assert.deepEqual(Object.keys(entry.changes[0]).sort(), ['current', 'id', 'kind', 'observed_at', 'previous']);
    assert.equal(entry.status.reported, undefined, 'the internal bookkeeping is not served');
    assert.equal(entry.status.fa_flight_id, undefined);
    // The control plane's read: closed keys, and nothing a person wrote beside the flight's own name.
    const internal = await poll('0');
    assert.deepEqual(Object.keys(internal.body).sort(), TOP_KEYS);
    assert.equal(internal.body.changes.length, 3);
    for (const change of internal.body.changes) assert.deepEqual(Object.keys(change).sort(), CHANGE_KEYS);
    const text = JSON.stringify(internal.body);
    for (const secret of ['SECRET-PNR-77', 'Secret', 'private note']) assert.equal(text.includes(secret), false, secret);
    assert.deepEqual((await poll(String(internal.body.last_change_id))).body.changes, []);
    // AC-13: the `flights` resource moved on the stream.
    let seen = '';
    const deadline = Date.now() + 4000;
    while (!/"flights":\d+/.test(seen.split('event: change').slice(1).join('')) && Date.now() < deadline) {
      const { value, done } = await Promise.race([reader.read(), new Promise((r) => setTimeout(() => r({ done: true }), 1500))]);
      if (done) break;
      seen += Buffer.from(value).toString('utf8');
    }
    reader.cancel().catch(() => {});
    assert.match(seen, /event: change[\s\S]*"flights":\d+/);
  });
});

test('AC-1 (old path): even with the switch off the provider is asked about the NAME\'s flight number only', async () => {
  await withServer({}, async ({ organizer, member, call, state }) => {
    state.asked = [];
    await call(organizer, '/api/bookings', { method: 'POST', body: JSON.stringify({ phase: 'ny', type: 'flight', name: 'Return flight', date_from: new Date(state.out).toISOString().slice(0, 10), confirmation: 'AB1234', notes: 'door PIN 4421' }) });
    const served = await call(member, '/api/operations/flights');
    assert.equal(served.status, 200);
    for (const entry of served.body.statuses) assert.ok(entry.facts.identifier === null || entry.facts.identifier === 'LY8801', String(entry.facts.identifier));
    assert.equal(state.asked.some((url) => /AB1234|PIN4421/.test(url)), false);
  });
});

test('AC-12: the two organizer switches: organizer-only, booleans only, each on its own, on by default', async () => {
  await withServer(ON, async ({ member, organizer, agent, call }) => {
    const read = async () => (await call(member, '/api/settings')).body;
    const first = await read();
    assert.equal(first.flight_status_check, true);
    assert.equal(first.flight_group_report, true);
    assert.equal(first.flight_status_provider, 'flightaware');
    assert.equal(first.flight_gate_report, false, 'gate changes reach the group only when the organizer turns it on');
    const patch = (headers, body) => call(headers, '/api/settings', { method: 'PATCH', body: JSON.stringify(body) });
    assert.equal((await patch(organizer, { flight_group_report: false })).status, 200);
    assert.deepEqual([(await read()).flight_status_check, (await read()).flight_group_report], [true, false]);
    assert.equal((await patch(organizer, { flight_gate_report: true })).status, 200);
    assert.equal((await read()).flight_gate_report, true);
    assert.equal((await patch(organizer, { flight_gate_report: 'yes' })).status, 400);
    assert.equal((await patch(agent, { flight_gate_report: false })).status, 403);
    assert.equal((await patch(organizer, { flight_gate_report: false })).status, 200);
    assert.equal((await patch(organizer, { flight_status_check: false })).status, 200);
    assert.deepEqual([(await read()).flight_status_check, (await read()).flight_group_report], [false, false]);
    for (const value of ['false', 0, 1, null, 'yes', [], {}]) {
      const res = await patch(organizer, { flight_status_check: value });
      assert.equal(res.status, 400, JSON.stringify(value));
    }
    assert.equal((await patch(agent, { flight_group_report: true })).status, 403);
    assert.equal((await patch(member, { flight_group_report: true })).status === 403 || (await patch(member, { flight_group_report: true })).status === 401, true);
    assert.deepEqual([(await read()).flight_status_check, (await read()).flight_group_report], [false, false], 'a refused write changed nothing');
  });
});

test('with the switch off the route answers as before: no changes key, no flight settings served, a confirmation never leaves', async () => {
  await withServer({}, async ({ member, call, poll }) => {
    const settings = (await call(member, '/api/settings')).body;
    for (const key of ['flight_status_check', 'flight_group_report', 'flight_gate_report', 'flight_status_provider']) assert.equal(key in settings, false, key);
    const served = await call(member, '/api/operations/flights');
    assert.equal(served.status, 200);
    assert.equal(served.body.statuses[0].changes, undefined);
    // The internal route is mounted either way (it only reads); with the switch off nothing was ever recorded.
    assert.deepEqual((await poll()).body.changes, []);
  });
});

test('the contract fixture: the real route\'s answer, written for the control plane\'s schema test', async () => {
  await withServer(ON, async ({ member, call, poll, state }) => {
    await call(member, '/api/operations/flights');
    state.gate = 'B42';
    const res = await poll('0');
    assert.equal(res.status, 200);
    const answer = { ...res.body, changes: [{
      id: 1, flight_key: '2026-12-02|LY8801', flight_name: 'LY 8801 JFK → TLV', identifier: 'LY8801', date_from: '2026-12-02', kind: 'gate_origin',
      previous: 'B12', current: 'B42', observed_at: '2026-12-02T05:00:00.000Z', origin_code: 'JFK', destination_code: 'TLV', origin_tz: 'America/New_York', destination_tz: 'Asia/Jerusalem',
      effective_departure: '2026-12-02T06:00:00.000Z', effective_arrival: '2026-12-02T09:30:00.000Z',
    }] };
    assert.deepEqual(Object.keys(answer.changes[0]).sort(), CHANGE_KEYS);
    if (process.env.UPDATE_FLIGHT_CHANGES_FIXTURE === '1') writeFileSync(FIXTURE_OUT, `${JSON.stringify({ route_answer: answer }, null, 2)}\n`);
  });
});
