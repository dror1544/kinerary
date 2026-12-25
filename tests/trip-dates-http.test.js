/**
 * trip-dates-http.test.js — "Edit trip" dates on a real trip site (docs/specs/sprint-9/x-dashboard-user-pages.md, S4: AC-13, AC-14,
 * AC-15), through the one route the control plane reaches: POST /api/internal/control-plane/trip-details with `dates`.
 *
 * What a person would check: the plan days moved by the offset, the bookings did not, the stops and the served config say the new dates,
 * a reservation that no longer fits is flagged (in the bookings and in the companion's briefing) until it changes or an organizer
 * confirms it, nothing is said to the group per item, a retry moves nothing twice, and a restart (with the seed reconcile ON) keeps all
 * of it. The gate is the exchange key of THIS trip: no key, a wrong key, the agent key, a member and an organizer are refused.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, cpSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { freePort } from './helpers/port-guard.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..');
const Database = createRequire(join(REPO, 'server', 'package.json'))('better-sqlite3');
const FIXTURE = JSON.parse(readFileSync(join(HERE, 'fixtures', 'trip.config.json'), 'utf8'));
const AGENT_KEY = 'test-hermes-key';
const EXCHANGE_KEY = 'test-dedicated-exchange-key';
const TRIP_ID = 'trip_tripdates001';
const BASE = '/api/internal/control-plane';
const day = (offset) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const plus = (isoDay, n) => new Date(Date.parse(`${isoDay}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** A trip that has not started: 20 days from now, five days long (so `start` .. `start + 4`). */
function futureTrip(startOffset = 20) {
  const start = day(startOffset);
  return { start, end: plus(start, 4) };
}

async function withTrip({ start, end }, fn, { dataDir: given, keepData = false, env = {} } = {}) {
  const port = await freePort();
  const base = `http://localhost:${port}`;
  const dataDir = given || mkdtempSync(join(tmpdir(), 'trip-dates-'));
  const tripDir = join(dataDir, 'trip');
  if (!existsSync(join(tripDir, 'trip.config.json'))) {
    cpSync(join(HERE, 'fixtures'), tripDir, { recursive: true });
    const cfg = JSON.parse(JSON.stringify(FIXTURE));
    cfg.meta.departure = `${start}T06:00:00+03:00`;
    cfg.meta.returnDate = end;
    cfg.meta.totalDays = 5;
    cfg.phases = [
      { id: 'ny', title: { he: 'ניו יורק', en: 'New York' }, tabLabel: 'NY', dates: { start, end: plus(start, 2) }, days: [] },
      { id: 'colorado', title: { he: 'קולורדו', en: 'Colorado' }, tabLabel: 'CO', dates: { start: plus(start, 3), end }, days: [] },
    ];
    writeFileSync(join(tripDir, 'trip.config.json'), JSON.stringify(cfg, null, 2));
    writeFileSync(join(tripDir, 'bookings.json'), '[]');
    mkdirSync(join(dataDir, 'site'), { recursive: true });
    writeFileSync(join(dataDir, 'identity.json'), JSON.stringify({ version: 1, tripId: TRIP_ID, owner: { userId: 'user_tripdates001', username: 'alice' } }));
  }
  const proc = spawn('node', [join(REPO, 'server', 'server.js')], {
    cwd: join(REPO, 'server'),
    env: { ...process.env, PORT: String(port), TRIP_DIR: tripDir, DATA_DIR: dataDir, SITE_DIR: join(dataDir, 'site'), AVATARS_DIR: join(dataDir, 'avatars'),
      JWT_SECRET: 'test-secret-000', IMMICH_URL: '', IMMICH_API_KEY: '', HERMES_URL: '', HERMES_API_KEY: AGENT_KEY, SEED_PASSWORD: '1234',
      CONTROL_PLANE_EXCHANGE_KEY: EXCHANGE_KEY, CONTROL_PLANE_IDENTITY_FILE: join(dataDir, 'identity.json'), ...env },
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
    const internal = ({ key = EXCHANGE_KEY, trip = TRIP_ID } = {}) => ({ ...(key ? { 'x-api-key': key } : {}), ...(trip ? { 'x-control-plane-trip-id': trip } : {}) });
    const change = (dates, extra = {}, headers) => call(headers ?? internal({ trip: null }), `${BASE}/trip-details`, { method: 'POST', body: JSON.stringify({ tripId: TRIP_ID, updatedBy: 'user_tripdates001', dates, ...extra }) });
    const readDb = (sql, ...args) => { const handle = new Database(join(dataDir, 'trip.db'), { readonly: true }); try { return handle.prepare(sql).all(...args); } finally { handle.close(); } };
    const plan = async () => (await call(agent, '/api/itinerary/active')).body;
    const addItem = async (phase, date, extra = {}) => (await call(agent, `/api/phases/${phase}/plan`, { method: 'POST', body: JSON.stringify({ date, text_he: `פריט ${date ?? 'ללא'}`, text_en: `Item ${date ?? 'none'}`, ...extra }) })).body;
    const addBooking = async (fields) => (await call(agent, '/api/bookings', { method: 'POST', body: JSON.stringify(fields) })).body;
    return await fn({ base, member, organizer, agent, call, change, internal, readDb, plan, addItem, addBooking, dataDir, log: () => log });
  } finally {
    proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 200));
    if (!keepData) rmSync(dataDir, { recursive: true, force: true });
  }
}

const itemDates = async (t) => Object.fromEntries((await t.plan()).items.map((i) => [i.text_en, i.date]));

describe('who may change a trip\'s dates', () => {
  test('only this trip\'s exchange key: no key, a wrong key, the agent key, a member and an organizer are 401; another trip is 403; nothing moves', async () => {
    const t = futureTrip();
    await withTrip(t, async (s) => {
      const target = { departure: plus(t.start, 3), returnDate: plus(t.end, 3) };
      for (const [label, headers] of [['no credentials', {}], ['a wrong exchange key', { 'x-api-key': 'wrong' }], ['the agent key (X-API-Key)', s.agent], ['a member session (Bearer JWT)', s.member], ['an organizer session (Bearer JWT)', s.organizer]]) {
        const refused = await s.change(target, {}, headers);
        assert.equal(refused.status, 401, label);
        console.log(`EVIDENCE ${label}: REQUEST POST ${BASE}/trip-details {"tripId":"${TRIP_ID}","dates":${JSON.stringify(target)}} -> HTTP ${refused.status} body=${refused.text}`);
      }
      const other = await s.call(s.internal({ trip: null }), `${BASE}/trip-details`, { method: 'POST', body: JSON.stringify({ tripId: 'trip_other', dates: target }) });
      assert.equal(other.status, 403);
      console.log(`EVIDENCE the right key for ANOTHER trip: REQUEST POST ${BASE}/trip-details {"tripId":"trip_other","dates":...} -> HTTP ${other.status} body=${other.text}`);
      assert.equal((await s.call(s.member, '/api/config')).body.meta.departure.slice(0, 10), t.start, 'the dates did not move');
      assert.equal(s.readDb('SELECT COUNT(*) AS n FROM trip_details')[0].n, 0, 'a refusal writes nothing');
    });
  });

  test('a body that is not a pair of real days, or a return before the departure, is 400 and writes nothing; one change at a time', async () => {
    const t = futureTrip();
    await withTrip(t, async (s) => {
      for (const bad of [null, [], 'soon', {}, { departure: 'soon' }, { departure: '2027-02-30' }, { departure: t.start, returnDate: 'x' }, { departure: t.end, returnDate: t.start }]) {
        assert.equal((await s.change(bad)).status, 400, JSON.stringify(bad));
      }
      assert.equal((await s.change({ departure: t.start }, { title: 'Both' })).status, 400, 'a name and dates together are two changes');
      assert.equal(s.readDb('SELECT COUNT(*) AS n FROM trip_details')[0].n, 0);
    });
  });
});

describe('AC-13 and AC-14: moving a trip that has not started', () => {
  test('the preview writes nothing; the apply moves every plan day, the stops and the served dates, and never a booking', async () => {
    const t = futureTrip();
    await withTrip(t, async (s) => {
      const hotel = await s.addBooking({ phase: 'ny', type: 'hotel', name: 'Hotel Meridian', date_from: t.start, date_to: plus(t.start, 2), confirmation: 'C1' });
      await s.addItem('ny', t.start);
      await s.addItem('ny', plus(t.start, 1), { time: '10:00', booking_id: hotel.id });
      await s.addItem('colorado', plus(t.start, 4));
      await s.addItem('colorado', null);
      const target = { departure: plus(t.start, 3), returnDate: plus(t.end, 3) };

      const peek = await s.change(target, { preview: true });
      assert.equal(peek.status, 200, peek.text);
      assert.equal(peek.body.preview, true);
      assert.equal(peek.body.dates.offset_days, 3);
      assert.equal(peek.body.dates.items_moved, 3);
      assert.equal(peek.body.dates.running, false);
      assert.deepEqual(peek.body.dates.flagged.map((f) => [f.name, f.reason]), [['Hotel Meridian', 'outside_trip_dates']], 'the panel can list it BEFORE Save');
      assert.equal(s.readDb('SELECT COUNT(*) AS n FROM trip_details')[0].n, 0, 'a preview writes nothing');
      assert.equal((await s.call(s.member, '/api/config')).body.meta.departure.slice(0, 10), t.start);

      const done = await s.change(target);
      assert.equal(done.status, 200, done.text);
      assert.equal(done.body.dates.applied, true);
      assert.deepEqual(await itemDates(s), {
        [`Item ${t.start}`]: plus(t.start, 3), [`Item ${plus(t.start, 1)}`]: plus(t.start, 4), [`Item ${plus(t.start, 4)}`]: plus(t.start, 7), 'Item none': null,
      });
      const config = (await s.call(s.member, '/api/config')).body;
      assert.equal(config.meta.departure, `${plus(t.start, 3)}T06:00:00+03:00`, 'the departure keeps its time and zone');
      assert.equal(config.meta.returnDate, plus(t.end, 3));
      assert.deepEqual(config.phases.map((p) => p.dates), [{ start: plus(t.start, 3), end: plus(t.start, 5) }, { start: plus(t.start, 6), end: plus(t.end, 3) }]);
      // No booking's own date or time changed.
      const bookings = (await s.call(s.member, '/api/bookings')).body;
      assert.deepEqual([bookings[0].date_from, bookings[0].date_to], [t.start, plus(t.start, 2)]);
      // The trip FILE was never written.
      assert.equal(JSON.parse(readFileSync(join(s.dataDir, 'trip', 'trip.config.json'), 'utf8')).meta.departure.slice(0, 10), t.start);
    });
  });

  test('AC-14: the reservation is flagged on the bookings and in the briefing, until its own dates change or an organizer confirms it', async () => {
    const t = futureTrip();
    await withTrip(t, async (s) => {
      const hotel = await s.addBooking({ phase: 'ny', type: 'hotel', name: 'Hotel Meridian', date_from: t.start, date_to: plus(t.start, 2) });
      const dinner = await s.addBooking({ phase: 'ny', type: 'other', name: 'Dinner', date_from: t.start, date_to: t.start });
      await s.change({ departure: plus(t.start, 3), returnDate: plus(t.end, 3) });
      const flagOf = async (id) => (await s.call(s.member, '/api/bookings')).body.find((b) => b.id === id)?.date_flag;
      assert.equal(await flagOf(hotel.id), 'outside_trip_dates');
      assert.equal(await flagOf(dinner.id), undefined, 'a booking nothing anchors is not flagged');
      const brief = (await s.call(s.agent, '/api/agent/brief')).body;
      assert.deepEqual(brief.reservations_to_check.map((r) => [r.booking_id, r.name, r.reason]), [[hotel.id, 'Hotel Meridian', 'outside_trip_dates']]);
      assert.match(brief.reservations_to_check[0].detail, /own dates fall outside/);
      assert.equal((await s.call(s.member, '/api/agent/brief')).status, 403, 'the briefing stays the organizer\'s');

      // A member cannot confirm it; an organizer can; the booking's dates are still the booking's.
      assert.equal((await s.call(s.member, `/api/bookings/${hotel.id}/date-flag/confirm`, { method: 'POST' })).status, 403);
      assert.equal((await s.call(s.organizer, `/api/bookings/${hotel.id}/date-flag/confirm`, { method: 'POST' })).status, 200);
      assert.equal(await flagOf(hotel.id), undefined);
      assert.deepEqual((await s.call(s.agent, '/api/agent/brief')).body.reservations_to_check, []);
      assert.equal((await s.call(s.organizer, `/api/bookings/${hotel.id}/date-flag/confirm`, { method: 'POST' })).status, 404, 'nothing left to confirm');
      assert.equal((await s.call(s.member, '/api/bookings')).body.find((b) => b.id === hotel.id).date_from, t.start);
    });
  });

  test('a flag clears when the booking\'s own dates are changed to fit', async () => {
    const t = futureTrip();
    await withTrip(t, async (s) => {
      const hotel = await s.addBooking({ phase: 'ny', type: 'hotel', name: 'Hotel Meridian', date_from: t.start, date_to: plus(t.start, 2) });
      await s.change({ departure: plus(t.start, 3), returnDate: plus(t.end, 3) });
      const flagOf = async () => (await s.call(s.member, '/api/bookings')).body.find((b) => b.id === hotel.id)?.date_flag;
      assert.equal(await flagOf(), 'outside_trip_dates');
      const edit = await s.call(s.organizer, `/api/bookings/${hotel.id}`, { method: 'PATCH', body: JSON.stringify({ date_from: plus(t.start, 3), date_to: plus(t.start, 5) }) });
      assert.equal(edit.status, 200, edit.text);
      assert.equal(await flagOf(), undefined);
    });
  });

  test('the group is not told item by item: the plan-change feed has nothing to say about the move', async () => {
    const t = futureTrip();
    await withTrip(t, async (s) => {
      await s.addItem('ny', t.start);
      await s.addItem('ny', plus(t.start, 1));
      const before = (await s.call(s.internal(), `${BASE}/plan-changes`)).body.active_revision_id;
      const sent = await s.change({ departure: plus(t.start, 3), returnDate: plus(t.end, 3) });
      assert.equal(sent.status, 200);
      const after = await s.call(s.internal(), `${BASE}/plan-changes?since=${encodeURIComponent(before)}`);
      assert.equal(after.status, 200, after.text);
      assert.notEqual(after.body.active_revision_id, before, 'the plan did get a new revision');
      assert.deepEqual(after.body.changes, [], 'and the group line has no per-item change in it');
      const marked = (await s.plan()).items.filter((i) => i.recent_change);
      assert.deepEqual(marked, [], 'nor does the site mark the items as edited today');
    });
  });
});

describe('AC-15: a shorter or a longer trip', () => {
  test('shorter: the removed days\' items are kept with no day; their headlines go; the preview said so', async () => {
    const t = futureTrip();
    await withTrip(t, async (s) => {
      await s.addItem('colorado', plus(t.start, 3));
      await s.addItem('colorado', plus(t.start, 4));
      await s.call(s.agent, `/api/phases/colorado/plan/days/${plus(t.start, 4)}`, { method: 'PATCH', body: JSON.stringify({ label_en: 'Last day', label_he: 'יום אחרון' }) });
      const target = { departure: t.start, returnDate: plus(t.start, 3) };
      const peek = (await s.change(target, { preview: true })).body.dates;
      assert.equal(peek.items_unscheduled, 1);
      assert.equal(peek.headlines_removed, 1);
      assert.equal((await s.change(target)).status, 200);
      const dates = await itemDates(s);
      assert.equal(dates[`Item ${plus(t.start, 3)}`], plus(t.start, 3));
      assert.equal(dates[`Item ${plus(t.start, 4)}`], null, 'kept, not deleted');
      assert.equal((await s.call(s.member, '/api/config')).body.meta.returnDate, plus(t.start, 3));
    });
  });

  test('longer: the new days are empty and nothing else moves', async () => {
    const t = futureTrip();
    await withTrip(t, async (s) => {
      await s.addItem('ny', t.start);
      const done = await s.change({ departure: t.start, returnDate: plus(t.end, 2) });
      assert.equal(done.body.dates.new_empty_days, 2);
      assert.equal(done.body.dates.items_moved, 0);
      assert.deepEqual(await itemDates(s), { [`Item ${t.start}`]: t.start });
    });
  });

  test('no return date: the end is dropped from the served config and the plan is never capped', async () => {
    const t = futureTrip();
    await withTrip(t, async (s) => {
      await s.addItem('colorado', plus(t.start, 4));
      const done = await s.change({ departure: plus(t.start, 2), returnDate: null });
      assert.equal(done.status, 200, done.text);
      const meta = (await s.call(s.member, '/api/config')).body.meta;
      assert.equal(meta.returnDate, undefined);
      assert.deepEqual(await itemDates(s), { [`Item ${plus(t.start, 4)}`]: plus(t.start, 6) });
    });
  });
});

describe('a retry, and a restart', () => {
  test('the same target twice moves nothing the second time (the control plane\'s retry after a half-saved change)', async () => {
    const t = futureTrip();
    await withTrip(t, async (s) => {
      await s.addItem('ny', t.start);
      const target = { departure: plus(t.start, 3), returnDate: plus(t.end, 3) };
      assert.equal((await s.change(target)).body.dates.offset_days, 3);
      const again = await s.change(target);
      assert.equal(again.status, 200);
      assert.equal(again.body.dates.offset_days, 0, 'the second one finds the site already there');
      assert.deepEqual(await itemDates(s), { [`Item ${t.start}`]: plus(t.start, 3) });
    });
  });

  test('a name set AFTER the dates still keeps what the file said as its original', async () => {
    const t = futureTrip();
    await withTrip(t, async (s) => {
      const before = (await s.call(s.member, '/api/config')).body.meta;
      assert.equal((await s.change({ departure: plus(t.start, 2), returnDate: plus(t.end, 2) })).status, 200);
      const res = await s.call(s.internal({ trip: null }), `${BASE}/trip-details`, { method: 'POST', body: JSON.stringify({ tripId: TRIP_ID, title: 'A new name' }) });
      assert.equal(res.status, 200, res.text);
      const row = s.readDb('SELECT title, original_title, original_title_en FROM trip_details')[0];
      assert.deepEqual([row.title, row.original_title, row.original_title_en], ['A new name', before.title, before.title_en ?? null]);
    });
  });

  test('a restart on the same data keeps the dates, the plan and the flags: no revert, no duplicate (also with the seed reconcile on)', async () => {
    const t = futureTrip();
    const dataDir = mkdtempSync(join(tmpdir(), 'trip-dates-restart-'));
    try {
      const target = { departure: plus(t.start, 3), returnDate: plus(t.end, 3) };
      let hotelId;
      let planBefore;
      await withTrip(t, async (s) => {
        hotelId = (await s.addBooking({ phase: 'ny', type: 'hotel', name: 'Hotel Meridian', date_from: t.start, date_to: plus(t.start, 2) })).id;
        await s.addItem('ny', t.start);
        await s.addItem('colorado', plus(t.start, 4));
        assert.equal((await s.change(target)).status, 200);
        planBefore = (await s.plan()).items.map((i) => [i.text_en, i.date]).sort();
      }, { dataDir, keepData: true });
      for (const env of [{}, { SEED_RECONCILE: '1' }]) {
        await withTrip(t, async (s) => {
          const config = (await s.call(s.member, '/api/config')).body;
          assert.equal(config.meta.departure.slice(0, 10), target.departure, 'the dates did not revert');
          assert.equal(config.meta.returnDate, target.returnDate);
          assert.deepEqual(config.phases.map((p) => p.dates.start), [plus(t.start, 3), plus(t.start, 6)]);
          assert.deepEqual((await s.plan()).items.map((i) => [i.text_en, i.date]).sort(), planBefore, 'no duplicate, no revert');
          assert.equal((await s.call(s.member, '/api/bookings')).body.find((b) => b.id === hotelId).date_flag, 'outside_trip_dates', 'the flag stands');
          // And the same target again still moves nothing.
          assert.equal((await s.change(target)).body.dates.offset_days, 0);
        }, { dataDir, keepData: true, env });
      }
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test('a re-provisioned file (the ORIGINAL dates written back) is moved to the owner\'s dates again at the next boot', async () => {
    const t = futureTrip();
    const dataDir = mkdtempSync(join(tmpdir(), 'trip-dates-reprov-'));
    try {
      const target = { departure: plus(t.start, 2), returnDate: plus(t.end, 2) };
      await withTrip(t, async (s) => { assert.equal((await s.change(target)).status, 200); }, { dataDir, keepData: true });
      const file = join(dataDir, 'trip', 'trip.config.json');
      const original = JSON.parse(readFileSync(file, 'utf8'));
      original.meta.departure = `${t.start}T06:00:00+03:00`;
      original.meta.returnDate = t.end;
      original.phases[0].dates = { start: t.start, end: plus(t.start, 2) };
      writeFileSync(file, JSON.stringify(original, null, 2));
      await withTrip(t, async (s) => {
        const config = (await s.call(s.member, '/api/config')).body;
        assert.equal(config.meta.departure.slice(0, 10), target.departure);
        assert.equal(config.phases[0].dates.start, target.departure);
      }, { dataDir, keepData: true });
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });
});

describe('a trip that is already running', () => {
  test('is refused until the owner says they are sure; the answer says how many days move and what stays', async () => {
    const t = { start: day(-2), end: day(2) };
    await withTrip(t, async (s) => {
      await s.addItem('ny', plus(t.start, 0));
      await s.addItem('ny', plus(t.start, 1));
      await s.addItem('colorado', plus(t.start, 3));
      const target = { departure: plus(t.start, 5), returnDate: plus(t.end, 5) };
      const peek = (await s.change(target, { preview: true })).body.dates;
      assert.equal(peek.running, true);
      assert.equal(peek.today, day(0));
      const refused = await s.change(target);
      assert.equal(refused.status, 409, refused.text);
      assert.equal(refused.body.error, 'running_needs_confirm');
      assert.equal(refused.body.dates.offset_days, 5);
      assert.equal(s.readDb('SELECT COUNT(*) AS n FROM trip_details')[0].n, 0, 'nothing was written');
      const sure = await s.change(target, { confirmRunning: true });
      assert.equal(sure.status, 200, sure.text);
      const dates = await itemDates(s);
      assert.equal(dates[`Item ${plus(t.start, 0)}`], plus(t.start, 0), 'a day before today stays as it is');
      assert.equal(dates[`Item ${plus(t.start, 1)}`], plus(t.start, 1), 'so does yesterday');
      assert.equal(dates[`Item ${plus(t.start, 3)}`], plus(t.start, 8), 'a day after today moves');
    });
  });
});

// ── the contract with the control plane ──────────────────────────────────────────────────────────────────────────────────────────
// The control plane reads the site's answer through a strict schema (control-plane/api/src/trip-dates.ts), and a site that does not
// fit it is "too old to change dates". The answers below are the REAL route's, with the days made fixed, written to a fixture that
// control-plane/api/test/trip-dates-contract.test.ts parses: the two halves cannot drift apart without a test failing on one side.
//   UPDATE_TRIP_DATES_FIXTURE=1 node --test tests/trip-dates-http.test.js    regenerates it, on purpose.
describe('the answers the control plane parses are what the real route says', () => {
  const FIXTURE_PATH = join(REPO, 'control-plane', 'api', 'test', 'fixtures', 'trip-dates-site-response.json');
  test('a preview, an applied change and a running trip\'s refusal equal the committed fixture', async () => {
    const t = futureTrip();
    // `today` is the real clock, so it is a fixed day here; every other day is made relative to the trip's start.
    const fixed = (value, base) => JSON.parse(
      JSON.stringify(value, (key, v) => (key === 'today' ? '2000-01-01' : v)).replace(/\d{4}-\d{2}-\d{2}/g, (d) => {
        if (d === '2000-01-01') return d;
        const n = 10 + Math.round((Date.parse(`${d}T00:00:00Z`) - Date.parse(`${base}T00:00:00Z`)) / 86_400_000);
        return `2030-01-${String(n).padStart(2, '0')}`;
      }),
    );
    const answers = {};
    await withTrip(t, async (s) => {
      const hotel = await s.addBooking({ phase: 'ny', type: 'hotel', name: 'Hotel Meridian', date_from: t.start, date_to: plus(t.start, 2) });
      await s.addBooking({ phase: 'ny', type: 'flight', name: 'TLV-BSL', date_from: t.start, date_to: t.start });
      await s.addItem('ny', plus(t.start, 1), { time: '10:00', booking_id: hotel.id });
      await s.addItem('colorado', plus(t.start, 4));
      const target = { departure: plus(t.start, 3), returnDate: plus(t.end, 1) };
      answers.preview = fixed((await s.change(target, { preview: true })).body, t.start);
      answers.applied = fixed((await s.change(target)).body, t.start);
    });
    await withTrip({ start: day(-2), end: day(2) }, async (s) => {
      await s.addItem('ny', day(-1));
      answers.running = fixed((await s.change({ departure: day(3), returnDate: day(7) })).body, day(-2));
    });
    const fixture = { _comment: 'Generated by tests/trip-dates-http.test.js from the real route (UPDATE_TRIP_DATES_FIXTURE=1). Parsed by control-plane/api/test/trip-dates-contract.test.ts.', ...answers };
    if (process.env.UPDATE_TRIP_DATES_FIXTURE === '1') writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`);
    assert.deepEqual(JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')), fixture, 'the route\'s answer changed: regenerate the fixture on purpose (UPDATE_TRIP_DATES_FIXTURE=1) and run the control plane\'s contract test');
  });
});
