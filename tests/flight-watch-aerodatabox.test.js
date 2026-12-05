/**
 * flight-watch-aerodatabox.test.js — the AeroDataBox adapter of the flight status watch
 * (docs/specs/sprint-9/x-flight-status-watch.md, "Provider").
 *
 * An AeroDataBox stand-in on a port the OS picks; the real provider is never called. The response shape is the
 * FlightContract of the provider's OpenAPI spec (departure/arrival with airport, scheduledTime, revisedTime, terminal,
 * gate, baggageBelt; status "Canceled" with one L).
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import test, { describe, before, after, beforeEach } from 'node:test';

const require = createRequire(import.meta.url);
const Database = require('../server/node_modules/better-sqlite3');
const { createFlightWatch, flightProvider, fromAeroDataBox } = require('../server/flight-watch.js');

const KEY = 'test-aerodatabox-key-not-real';
const DAY = '2026-12-02';
const at = (iso) => Date.parse(iso);
const stand = { flights: [], calls: [], status: 200 };
let server;
before(async () => {
  server = http.createServer((req, res) => {
    stand.calls.push({ url: req.url, key: req.headers['x-api-key'] });
    if (req.headers['x-api-key'] !== KEY) { res.writeHead(401); return res.end('{}'); }
    if (stand.status !== 200) { res.writeHead(stand.status); return res.end(); }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(stand.flights));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.AERODATABOX_API_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.AERODATABOX_API_KEY = KEY;
  delete process.env.FLIGHTAWARE_API_KEY;
});
after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));

const move = (airport, tz, time, rest = {}) => ({ airport: { iata: airport, timeZone: tz }, scheduledTime: { utc: `${DAY} ${time}Z`, local: `${DAY} ${time}+00:00` }, quality: ['Basic'], ...rest });
const flight = (dep = {}, arr = {}, over = {}) => ({
  number: 'LY 8801', status: 'Expected', codeshareStatus: 'Unknown', isCargo: false, lastUpdatedUtc: `${DAY} 03:00Z`,
  departure: move('TLV', 'Asia/Jerusalem', '06:00', dep), arrival: move('ATH', 'Europe/Athens', '09:30', arr), ...over,
});

let db, watch, clock;
function fresh() {
  db = new Database(':memory:');
  db.exec(`CREATE TABLE bookings (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT, name TEXT, date_from TEXT, date_to TEXT, confirmation TEXT, notes TEXT, conf_file TEXT, review_status TEXT DEFAULT 'approved');
    CREATE TABLE trip_settings (id INTEGER PRIMARY KEY, flight_status_check INTEGER NOT NULL DEFAULT 1, flight_group_report INTEGER NOT NULL DEFAULT 1);
    INSERT INTO trip_settings (id) VALUES (1);`);
  clock = at(`${DAY}T04:00:00Z`);
  watch = createFlightWatch({ db, fetchImpl: fetch, featureOn: (n) => n === 'flight_status_watch', now: () => clock });
  watch.schema();
  stand.flights = [flight()]; stand.calls = []; stand.status = 200;
  db.prepare('INSERT INTO bookings (type,name,date_from,confirmation) VALUES (?,?,?,?)').run('flight', 'LY 8801 TLV → ATH', DAY, 'ABC123');
}
const run = async (force = true) => { for (const g of watch.groups(watch.approvedFlights()).values()) await watch.observe(g, { force }); };
const changes = () => db.prepare('SELECT kind, previous, current FROM flight_changes ORDER BY id').all();
beforeEach(fresh);

describe('AeroDataBox adapter', () => {
  test('the provider is chosen by the key; AeroDataBox wins when both are set; none is none', () => {
    assert.equal(flightProvider(), 'aerodatabox');
    process.env.FLIGHTAWARE_API_KEY = 'x';
    assert.equal(flightProvider(), 'aerodatabox');
    delete process.env.AERODATABOX_API_KEY;
    assert.equal(flightProvider(), 'flightaware');
    delete process.env.FLIGHTAWARE_API_KEY;
    assert.equal(flightProvider(), null);
    process.env.AERODATABOX_API_KEY = KEY;
  });

  test('asks by number and local day with the key header, and the first look is a baseline', async () => {
    await run();
    assert.equal(stand.calls.length, 1);
    assert.equal(stand.calls[0].url, `/flights/Number/LY8801/${DAY}`);
    assert.deepEqual(changes(), []);
  });

  test('a gate, a terminal and a revised time are recorded as changes', async () => {
    await run();
    stand.flights = [flight({ gate: 'B12', terminal: '3', revisedTime: { utc: `${DAY} 06:40Z`, local: `${DAY} 06:40+00:00` } }, { baggageBelt: '5' })];
    clock += 60 * 60_000;
    await run();
    const kinds = changes().map((c) => c.kind).sort();
    assert.deepEqual(kinds, ['baggage_claim', 'departure_time', 'gate_origin', 'terminal_origin']);
  });

  test('Canceled (one L) is a cancellation; CanceledUncertain is not', async () => {
    await run();
    stand.flights = [flight({}, {}, { status: 'CanceledUncertain' })];
    await run();
    assert.deepEqual(changes(), []);
    stand.flights = [flight({}, {}, { status: 'Canceled' })];
    await run();
    assert.deepEqual(changes().map((c) => c.kind), ['status']);
    assert.equal(changes()[0].current, 'cancelled');
  });

  test('a flight on another day or route is no match; an empty 204 and a failure record nothing', async () => {
    stand.flights = [flight({ scheduledTime: { utc: '2026-12-01 06:00Z', local: '2026-12-01 06:00+00:00' } })];
    await run();
    assert.equal(db.prepare('SELECT last_error FROM flight_watch').get().last_error, 'NO_MATCH');
    stand.status = 204; await run();
    assert.equal(db.prepare('SELECT last_error FROM flight_watch').get().last_error, 'NO_MATCH');
    stand.status = 503; await run();
    assert.match(db.prepare('SELECT last_error FROM flight_watch').get().last_error, /AeroDataBox 503/);
    assert.deepEqual(changes(), []);
  });

  test('cadence is coarser than FlightAware: one look an hour far away', async () => {
    clock = at('2026-12-01T10:00:00Z'); // 20 hours out: far
    await run(false);
    clock += 30 * 60_000; await run(false);
    assert.equal(stand.calls.length, 1);
    clock += 31 * 60_000; await run(false);
    assert.equal(stand.calls.length, 2);
  });

  test('the adapter keeps only closed, checked fields', () => {
    const out = fromAeroDataBox(flight({ gate: 'B12' }, {}, { status: 'Boarding' }));
    assert.equal(out.gate_origin, 'B12');
    assert.equal(out.cancelled, false);
    assert.equal(out.origin.code_iata, 'TLV');
    assert.deepEqual(Object.keys(fromAeroDataBox({})).includes('scheduled_out'), true);
  });
});
