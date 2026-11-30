/**
 * flight-watch.test.js — the flight status watch's logic (docs/specs/sprint-9/x-flight-status-watch.md: AC-1 to AC-9).
 *
 * In process, over an in-memory trip database, a FlightAware stand-in on a port the OS picks (the real provider is never
 * called) and an injected clock.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import test, { describe, before, after, beforeEach } from 'node:test';

const require = createRequire(import.meta.url);
const Database = require('../server/node_modules/better-sqlite3');
const { createFlightWatch, flightIdentifier, routeCodes } = require('../server/flight-watch.js');

const KEY = 'test-flightaware-key-not-real';
const DAY = '2026-12-02';
const MIN = 60_000;
const at = (iso) => Date.parse(iso);

// The stand-in: answers the two shapes the watcher uses, from `instances`, and counts calls.
const stand = { instances: [], calls: [], fail: false };
let server;
before(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://stand-in.invalid');
    stand.calls.push(req.url);
    if (req.headers['x-apikey'] !== KEY) { res.writeHead(401); return res.end('{}'); }
    if (stand.fail) { res.writeHead(502); return res.end('{}'); }
    const byId = url.searchParams.get('ident_type') === 'fa_flight_id';
    const id = decodeURIComponent(url.pathname.split('/').pop());
    const flights = byId ? stand.instances.filter((f) => f.fa_flight_id === id) : stand.instances;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ flights, num_pages: 1 }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.FLIGHTAWARE_API_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.FLIGHTAWARE_API_KEY = KEY;
});
after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));

const instance = (over = {}) => ({
  fa_flight_id: 'LY8801-1-airline-0001', ident: 'ELY8801', status: 'Scheduled', cancelled: false, diverted: false,
  scheduled_out: `${DAY}T06:00:00Z`, estimated_out: `${DAY}T06:00:00Z`, scheduled_in: `${DAY}T09:30:00Z`, estimated_in: `${DAY}T09:30:00Z`,
  gate_origin: null, gate_destination: null, terminal_origin: null, terminal_destination: null, baggage_claim: null,
  origin: { code_iata: 'TLV', timezone: 'Asia/Jerusalem' }, destination: { code_iata: 'ATH', timezone: 'Europe/Athens' },
  ...over,
});

let db, watch, clock, on, check;
function fresh() {
  db = new Database(':memory:');
  db.exec(`CREATE TABLE bookings (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT, name TEXT, date_from TEXT, date_to TEXT, confirmation TEXT, notes TEXT, conf_file TEXT, review_status TEXT DEFAULT 'approved');
    CREATE TABLE trip_settings (id INTEGER PRIMARY KEY, flight_status_check INTEGER NOT NULL DEFAULT 1, flight_group_report INTEGER NOT NULL DEFAULT 1);
    INSERT INTO trip_settings (id) VALUES (1);`);
  on = true;
  clock = at(`${DAY}T04:00:00Z`);
  watch = createFlightWatch({ db, fetchImpl: fetch, featureOn: (n) => on && n === 'flight_status_watch', now: () => clock });
  watch.schema();
  stand.instances = [instance()];
  stand.calls = [];
  stand.fail = false;
}
const book = (name = 'LY 8801 TLV → ATH', over = {}) => db.prepare('INSERT INTO bookings (type,name,date_from,confirmation) VALUES (?,?,?,?)').run('flight', name, over.date ?? DAY, over.confirmation ?? 'ABC123').lastInsertRowid;
const run = async (force = true) => { for (const g of watch.groups(watch.approvedFlights()).values()) await watch.observe(g, { force }); };
const changes = () => db.prepare('SELECT kind, previous, current FROM flight_changes ORDER BY id').all();
beforeEach(fresh);

describe('which flight (AC-1 to AC-4)', () => {
  test('AC-1: the identifier is read from the start of the NAME only; a confirmation is never one', () => {
    assert.equal(flightIdentifier({ name: 'LY 8801 TLV (TLV) → Athens (ATH)', confirmation: 'ABC123' }), 'LY8801');
    assert.equal(flightIdentifier({ name: 'Flight DL496 JFK → TLV' }), 'DL496');
    assert.equal(flightIdentifier({ name: 'TLV → FRA', confirmation: 'ABC123', notes: 'LY 345' }), null);
    assert.equal(flightIdentifier({ name: 'Hotel Meridian 12' }), null);
    assert.equal(flightIdentifier({ name: 'ly 8801 lowercase' }), null);
  });

  test('AC-1: a booking with no flight number in its name is never sent to the provider', async () => {
    book('TLV → FRA', { confirmation: 'ABC123' });
    await run();
    assert.deepEqual(stand.calls, []);
  });

  test('AC-2: the instance on the booked day (origin zone) is pinned, the others are ignored, and later checks ask by id', async () => {
    stand.instances = [
      instance({ fa_flight_id: 'yesterday', scheduled_out: '2026-12-01T06:00:00Z', gate_origin: 'A1' }),
      instance({ fa_flight_id: 'today', gate_origin: 'B12' }),
      instance({ fa_flight_id: 'tomorrow', scheduled_out: '2026-12-03T06:00:00Z', gate_origin: 'C3' }),
    ];
    book();
    await run();
    const served = [...watch.served(watch.approvedFlights()).values()][0].entry;
    assert.equal(served.status.gate_origin, 'B12');
    assert.equal(db.prepare('SELECT fa_flight_id FROM flight_watch').get().fa_flight_id, 'today');
    stand.calls = [];
    await run();
    assert.match(stand.calls[0], /ident_type=fa_flight_id/);
  });

  test('AC-2: no instance on the day is no observation, and says NO_MATCH', async () => {
    stand.instances = [instance({ fa_flight_id: 'yesterday', scheduled_out: '2026-12-01T06:00:00Z' })];
    book();
    await run();
    const row = db.prepare('SELECT observation, last_error FROM flight_watch').get();
    assert.equal(row.observation, null);
    assert.equal(row.last_error, 'NO_MATCH');
    assert.deepEqual(changes(), []);
  });

  test('AC-2: the day is the ORIGIN airport\'s day: 22:30Z on the 1st is already the 2nd in Tel Aviv', async () => {
    stand.instances = [instance({ fa_flight_id: 'late', scheduled_out: '2026-12-01T22:30:00Z', estimated_out: '2026-12-01T22:30:00Z', gate_origin: 'D4' })];
    clock = at('2026-12-01T20:00:00Z');
    book();
    await run();
    assert.equal(db.prepare('SELECT fa_flight_id FROM flight_watch').get().fa_flight_id, 'late');
  });

  test('AC-3: a same-day instance flying the reverse route is not matched', async () => {
    stand.instances = [instance({ origin: { code_iata: 'ATH', timezone: 'Europe/Athens' }, destination: { code_iata: 'TLV', timezone: 'Asia/Jerusalem' } })];
    assert.deepEqual(routeCodes({ name: 'LY 8801 TLV → ATH' }), ['TLV', 'ATH']);
    book();
    await run();
    assert.equal(db.prepare('SELECT observation FROM flight_watch').get().observation, null);
  });

  test('AC-4: two bookings on one flight are one watch: one provider call and the same observation on both', async () => {
    const a = book();
    const b = book('LY 8801 TLV → ATH');
    stand.instances = [instance({ gate_origin: 'B12' })];
    await run();
    assert.equal(stand.calls.length, 1);
    const served = watch.served(watch.approvedFlights());
    assert.equal(served.size, 1);
    assert.deepEqual([...served.values()][0].group.bookings.map((x) => x.id), [a, b]);
  });
});

describe('what is a change (AC-5, AC-6)', () => {
  test('AC-5: a first observation is a baseline: a gate and a 5-minute drift write nothing', async () => {
    stand.instances = [instance({ gate_origin: 'B12', estimated_out: `${DAY}T06:05:00Z` })];
    book();
    await run();
    assert.deepEqual(changes(), []);
  });

  test('AC-5: a first observation already 40 minutes late writes one departure_time change from the schedule', async () => {
    stand.instances = [instance({ estimated_out: `${DAY}T06:40:00Z` })];
    book();
    await run();
    assert.deepEqual(changes(), [{ kind: 'departure_time', previous: `${DAY}T06:00:00.000Z`, current: `${DAY}T06:40:00.000Z` }]);
  });

  test('AC-6: a new gate, a 15-minute move and a cancellation each write exactly one change', async () => {
    stand.instances = [instance({ gate_origin: 'B12' })];
    book();
    await run();
    stand.instances = [instance({ gate_origin: 'B42', estimated_out: `${DAY}T06:10:00Z` })];
    await run();
    assert.deepEqual(changes(), [{ kind: 'gate_origin', previous: 'B12', current: 'B42' }]);
    stand.instances = [instance({ gate_origin: 'B42', estimated_out: `${DAY}T06:15:00Z` })];
    await run();
    assert.deepEqual(changes().slice(1), [{ kind: 'departure_time', previous: `${DAY}T06:00:00.000Z`, current: `${DAY}T06:15:00.000Z` }]);
    stand.instances = [instance({ gate_origin: 'B42', estimated_out: `${DAY}T06:15:00Z`, cancelled: true, status: 'Cancelled' })];
    await run();
    assert.deepEqual(changes().slice(2), [{ kind: 'status', previous: 'scheduled', current: 'cancelled' }]);
  });

  test('a gate that first appears after the baseline is news; one that disappears is not, and is not forgotten', async () => {
    book();
    await run();
    stand.instances = [instance({ gate_origin: 'B12' })];
    await run();
    assert.deepEqual(changes(), [{ kind: 'gate_origin', previous: null, current: 'B12' }]);
    stand.instances = [instance({ gate_origin: null })];
    await run();
    assert.equal(changes().length, 1);
    stand.instances = [instance({ gate_origin: 'B12' })];
    await run();
    assert.equal(changes().length, 1, 'the same gate back is not a second change');
  });

  test('a slow drift cannot creep past the threshold: each step is compared with what was last reported', async () => {
    book();
    await run();
    for (const m of [6, 12, 14]) { stand.instances = [instance({ estimated_out: `${DAY}T06:${String(m).padStart(2, '0')}:00Z` })]; await run(); }
    assert.deepEqual(changes(), []);
    stand.instances = [instance({ estimated_out: `${DAY}T06:16:00Z` })];
    await run();
    assert.equal(changes().length, 1);
  });

  test('provider text is data: a gate that is not a short plain value is dropped, the status is capped', async () => {
    stand.instances = [instance({ gate_origin: '<script>alert(1)</script>', status: 'x'.repeat(200) })];
    book();
    await run();
    const served = [...watch.served(watch.approvedFlights()).values()][0].entry;
    assert.equal(served.status.gate_origin, null);
    assert.equal(served.status.status.length, 60);
  });
});

describe('the page and the watcher share one path (AC-7)', () => {
  test('AC-7: a change seen by the route-side call is recorded, and the next call does not record it twice', async () => {
    book();
    await run();
    stand.instances = [instance({ gate_origin: 'B42' })];
    await run(false); // the route's call, at a time the cadence allows
    clock += 31 * MIN;
    await run(false);
    assert.equal(changes().length, 1);
  });
});

describe('when it asks (AC-8, AC-9)', () => {
  test('AC-8: with the check setting off, or the switch off, the provider is not called', async () => {
    book();
    db.prepare('UPDATE trip_settings SET flight_status_check = 0').run();
    await run();
    assert.deepEqual(stand.calls, []);
    db.prepare('UPDATE trip_settings SET flight_status_check = 1').run();
    on = false;
    await run();
    assert.deepEqual(stand.calls, []);
  });

  test('AC-8: no key, no call', async () => {
    book();
    const saved = process.env.FLIGHTAWARE_API_KEY;
    delete process.env.FLIGHTAWARE_API_KEY;
    try { await run(); } finally { process.env.FLIGHTAWARE_API_KEY = saved; }
    assert.deepEqual(stand.calls, []);
  });

  test('AC-9: more than 24 hours before departure, and long after arrival, the provider is not called', async () => {
    book();
    clock = at('2026-11-30T05:00:00Z');
    await run();
    assert.deepEqual(stand.calls, []);
    clock = at('2026-12-03T03:00:00Z');
    await run();
    assert.deepEqual(stand.calls, []);
  });

  test('AC-9: inside the window an observation younger than its cadence is not refreshed; an older one is', async () => {
    book();
    await run(false);
    assert.equal(stand.calls.length, 2 - 1 + 0 || 1);
    const first = stand.calls.length;
    clock += 5 * MIN;
    await run(false);
    assert.equal(stand.calls.length, first, '5 minutes into a 30-minute cadence: no call');
    clock += 30 * MIN;
    await run(false);
    assert.ok(stand.calls.length > first);
  });

  test('a provider failure keeps the last observation and records the error', async () => {
    stand.instances = [instance({ gate_origin: 'B12' })];
    book();
    await run();
    stand.fail = true;
    await run();
    const row = db.prepare('SELECT observation, last_error FROM flight_watch').get();
    assert.match(row.last_error, /502/);
    assert.equal(JSON.parse(row.observation).gate_origin, 'B12');
  });
});

describe('what the control plane reads (the data side of AC-11)', () => {
  test('with no since it serves none and the newest id; with since it serves the later ones, oldest first, with the closed keys', async () => {
    book('LY 8801 TLV → ATH');
    stand.instances = [instance({ gate_origin: 'B12' })];
    await run();
    stand.instances = [instance({ gate_origin: 'B42', estimated_out: `${DAY}T06:40:00Z` })];
    await run();
    const first = watch.changesSince(null);
    assert.deepEqual(first.changes, []);
    assert.equal(first.last_change_id, 2);
    const later = watch.changesSince(0);
    assert.deepEqual(later.changes.map((c) => c.kind), ['gate_origin', 'departure_time']);
    assert.deepEqual(Object.keys(later.changes[0]).sort(), ['current', 'date_from', 'destination_code', 'destination_tz', 'effective_arrival', 'effective_departure', 'flight_key', 'flight_name', 'id', 'identifier', 'kind', 'observed_at', 'origin_code', 'origin_tz', 'previous'].sort());
    assert.equal(JSON.stringify(later).includes('ABC123'), false, 'a confirmation never leaves the site');
    assert.deepEqual(watch.changesSince(2).changes, []);
  });
});
