// Flight status watch (docs/specs/sprint-9/x-flight-status-watch.md, video Release 2).
//
// ONE function observes a flight (fetch, diff, record, in one transaction) and everything calls it: the watcher's tick and the
// page's route, so a member opening Today can never swallow a change the watcher would have seen.
//
// WHICH FLIGHT. The identifier is read from the START of the booking's NAME only (a confirmation such as ABC123 fits the
// pattern and must never be sent to a provider). The provider answers a flight number with that number's recent and coming
// instances; the one watched is the instance whose scheduled departure falls on the booking's day in the ORIGIN airport's own
// time zone, on the booked route when the name carries airport codes, pinned afterwards by the provider's instance id. No match
// is no observation, never "the first one".
//
// WHAT IS A CHANGE. Against what was last REPORTED (not last seen, so a slow drift cannot creep past the threshold): a gate,
// terminal or baggage value appearing or changing, the effective departure or arrival moving 15 minutes or more, the flight
// becoming cancelled or diverted. The first observation is a baseline, except that it is compared with the schedule.
const FLIGHTAWARE_API_BASE = () => (process.env.FLIGHTAWARE_API_BASE_URL || 'https://aeroapi.flightaware.com/aeroapi').replace(/\/$/, '');
const MIN = 60_000;
// THE SHARED SERVICE. A trip with no key of its own is fed by the control plane (docs/specs/sprint-9/x-flight-status-service.md):
// it reads `wanted()` through the gateway and posts what the provider said to `ingest()`. A site that was asked recently is
// "served" (this is what the organizer's no-provider notice reads); one process serves one trip, so this is plain module state.
let servicePolledAt = 0;
const handed = new Map(); // flight key -> when `wanted` last handed it out: `ingest` takes only these
const HANDED_MS = 15 * 60_000;
const MAX_WANTED_PER_ASK = 6; // one trip cannot spend the shared monthly budget by booking many flights
const SERVICE_FRESH_MS = 6 * 60 * MIN;
function serviceActive(at = Date.now()) { return servicePolledAt > 0 && at - servicePolledAt <= SERVICE_FRESH_MS; }
const MAX_FED_FLIGHTS = 10;
const HOUR = 60 * MIN;
const MOVE_MS = 15 * MIN;
const FETCH_TIMEOUT_MS = 8000;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PLACE_RE = /^[A-Za-z0-9 /-]{1,12}$/;
const KINDS = ['gate_origin', 'gate_destination', 'terminal_origin', 'terminal_destination', 'baggage_claim', 'departure_time', 'arrival_time', 'status'];
const PLACE_FIELDS = [['gate_origin', 'gate_origin'], ['gate_destination', 'gate_destination'], ['terminal_origin', 'terminal_origin'], ['terminal_destination', 'terminal_destination'], ['baggage_claim', 'baggage_claim']];
const MAX_SERVED_CHANGES = 10;
const MAX_INTERNAL_CHANGES = 50;
const UNSAFE = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u00ad\\u061c\\u180e\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u206f\\ufeff\\ufff9-\\ufffb]', 'g');

// The flight number at the START of the booking's name: an IATA designator (two characters, one a letter) or an ICAO one
// (three letters), upper case, then 1-4 digits. "LY 8801 TLV → ATH" is LY8801; "TLV → FRA" and "Hotel 12" are not flights.
const NAME_FLIGHT_RE = /^\s*(?:[Ff]light\s+)?([A-Z][A-Z0-9]|[0-9][A-Z]|[A-Z]{3})\s?(\d{1,4})(?![\dA-Za-z])(.*)$/s;

function flightIdentifier(booking) {
  const m = NAME_FLIGHT_RE.exec(String(booking?.name || ''));
  return m ? `${m[1]}${m[2]}` : null;
}

/** The airport codes the name carries after the number, in order ("LY8801 TLV → ATH", "(TLV) … (ATH)"): at most two, else none. */
function routeCodes(booking) {
  const m = NAME_FLIGHT_RE.exec(String(booking?.name || ''));
  if (!m) return [];
  const codes = (m[3].match(/\b[A-Z]{3}\b/g) || []);
  return codes.length === 2 ? codes : [];
}

const day = (value) => (typeof value === 'string' && ISO_DATE_RE.test(value.slice(0, 10)) ? value.slice(0, 10) : null);

function addDays(date, n) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

function dayInZone(ms, timeZone) {
  try {
    const p = new Intl.DateTimeFormat('en-CA', { timeZone: timeZone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(ms));
    const pick = (t) => p.find((x) => x.type === t)?.value;
    return `${pick('year')}-${pick('month')}-${pick('day')}`;
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

function cleanName(value) {
  const folded = String(value || '').replace(UNSAFE, ' ').replace(/\s+/g, ' ').trim();
  const chars = [...folded];
  return chars.length > 80 ? `${chars.slice(0, 79).join('').trimEnd()}…` : folded;
}

const place = (value) => (typeof value === 'string' && PLACE_RE.test(value.trim()) ? value.trim() : null);
const instant = (value) => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null);
const code = (airport) => {
  const v = airport?.code_iata || airport?.code;
  return typeof v === 'string' && /^[A-Za-z0-9]{2,4}$/.test(v) ? v.toUpperCase() : null;
};
const zone = (airport) => (typeof airport?.timezone === 'string' && /^[A-Za-z0-9_+/-]{1,64}$/.test(airport.timezone) ? airport.timezone : null);

/** What is kept of one provider instance. Closed keys, every value checked: the provider's text is data. */
function normalize(f, previous) {
  const keep = (key, value) => value ?? previous?.[key] ?? null; // a value that disappears is not news, and is not forgotten
  const obs = {
    fa_flight_id: typeof f.fa_flight_id === 'string' && /^[A-Za-z0-9._:-]{1,120}$/.test(f.fa_flight_id) ? f.fa_flight_id : null,
    status: typeof f.status === 'string' ? f.status.replace(UNSAFE, ' ').replace(/[<>&"'`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60) : null,
    cancelled: f.cancelled === true,
    diverted: f.diverted === true,
    scheduled_out: instant(f.scheduled_out) || instant(f.scheduled_off),
    estimated_out: instant(f.estimated_out) || instant(f.estimated_off),
    actual_out: instant(f.actual_out) || instant(f.actual_off),
    scheduled_in: instant(f.scheduled_in) || instant(f.scheduled_on),
    estimated_in: instant(f.estimated_in) || instant(f.estimated_on),
    actual_in: instant(f.actual_in) || instant(f.actual_on),
    origin_code: code(f.origin), destination_code: code(f.destination),
    origin_tz: zone(f.origin), destination_tz: zone(f.destination),
  };
  for (const [key, from] of PLACE_FIELDS) obs[key] = keep(key, place(f[from]));
  return obs;
}

const effectiveOut = (o) => o.actual_out || o.estimated_out || o.scheduled_out || null;
const effectiveIn = (o) => o.actual_in || o.estimated_in || o.scheduled_in || null;

/** The changes `next` makes against what was last reported, and the new "reported" values. Pure. */
function diff(previous, next) {
  const changes = [];
  const reported = { ...(previous?.reported || {}) };
  if (!previous) {
    reported.out = next.scheduled_out; reported.in = next.scheduled_in; reported.status = 'scheduled';
    for (const [key] of PLACE_FIELDS) reported[key] = next[key]; // a baseline: the first value seen is not a change
  }
  for (const [key] of PLACE_FIELDS) {
    if (next[key] && reported[key] !== next[key]) {
      if (previous || reported[key] !== undefined) changes.push({ kind: key, previous: reported[key] ?? null, current: next[key] });
      reported[key] = next[key];
    }
  }
  for (const [kind, key, eff] of [['departure_time', 'out', effectiveOut(next)], ['arrival_time', 'in', effectiveIn(next)]]) {
    if (eff && reported[key] && Math.abs(Date.parse(eff) - Date.parse(reported[key])) >= MOVE_MS) {
      changes.push({ kind, previous: reported[key], current: eff });
      reported[key] = eff;
    } else if (eff && !reported[key]) reported[key] = eff;
  }
  const state = next.cancelled ? 'cancelled' : next.diverted ? 'diverted' : 'scheduled';
  if (state !== (reported.status || 'scheduled')) {
    changes.push({ kind: 'status', previous: reported.status || 'scheduled', current: state });
    reported.status = state;
  }
  return { changes, reported };
}

function createFlightWatch({ db, fetchImpl, featureOn, now = () => Date.now() }) {
  const inflight = new Map();
  const apiKey = () => process.env.FLIGHTAWARE_API_KEY || '';
  const readFlag = (column) => {
    try {
      const v = db.prepare(`SELECT ${column} AS v FROM trip_settings WHERE id = 1`).get()?.v;
      return v === 1;
    } catch { return false; } // unreadable reads as off
  };
  const checkOn = () => readFlag('flight_status_check');
  const on = () => featureOn('flight_status_watch') === true;

  /** One watch per flight: bookings with a flight number in the name and a day, two bookings on one flight sharing it. */
  function groups(bookings) {
    const out = new Map();
    for (const b of bookings) {
      const ident = flightIdentifier(b);
      const date = day(b.date_from);
      if (!ident || !date) continue;
      const key = `${date}|${ident}`;
      if (!out.has(key)) out.set(key, { key, ident, date_from: date, name: cleanName(b.name), codes: routeCodes(b), bookings: [] });
      out.get(key).bookings.push(b);
    }
    return out;
  }

  function cadence(obs, at) {
    // A test hook, never set in a deployment: the tests cannot wait ten minutes between two looks.
    const forced = Number(process.env.FLIGHT_WATCH_CADENCE_MS);
    if (process.env.FLIGHT_WATCH_CADENCE_MS !== undefined && Number.isFinite(forced) && forced >= 0) return forced;
    const dep = Date.parse(effectiveOut(obs) || '') || null;
    const arr = Date.parse(effectiveIn(obs) || '') || (dep ? dep + 3 * HOUR : null);
    // [far away, in the last 6 hours, from 1 hour before departure]. The shared service has a monthly call budget, so it is
    // asked less often than a trip's own key would be; the control plane enforces the budget, this only keeps the asking modest.
    const [far, near, close] = apiKey() ? [30 * MIN, 10 * MIN, 5 * MIN] : [60 * MIN, 30 * MIN, 15 * MIN];
    if (arr && at > arr + HOUR) return far;
    if (dep && at >= dep - HOUR) return close;
    if (dep && at >= dep - 6 * HOUR) return near;
    return far;
  }

  function inWindow(group, obs, at) {
    const start = obs?.scheduled_out ? Date.parse(obs.scheduled_out) - 24 * HOUR : Date.parse(`${group.date_from}T00:00:00Z`) - 24 * HOUR;
    const end = (obs && Date.parse(effectiveIn(obs) || '')) ? Date.parse(effectiveIn(obs)) + 2 * HOUR : Date.parse(`${addDays(group.date_from, 1)}T00:00:00Z`) + 2 * HOUR;
    return at >= start && at <= end;
  }

  async function ask(path) {
    const response = await fetchImpl(`${FLIGHTAWARE_API_BASE()}${path}`, {
      headers: { 'x-apikey': apiKey(), accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`FlightAware ${response.status}`);
    return response.json();
  }

  /** The instance on the booked day (origin time zone) and route, or null. Zero or several candidates is no match. */
  function pick(list, group) {
    const onDay = (Array.isArray(list) ? list : []).filter((f) => {
      const out = Date.parse(f?.scheduled_out || f?.scheduled_off || '');
      return Number.isFinite(out) && dayInZone(out, zone(f.origin)) === group.date_from;
    });
    const routed = group.codes.length
      ? onDay.filter((f) => code(f.origin) === group.codes[0] && code(f.destination) === group.codes[1])
      : onDay;
    return routed.length === 1 ? routed[0] : null;
  }

  async function fetchInstance(group, watch) {
    if (watch?.fa_flight_id) {
      const raw = await ask(`/flights/${encodeURIComponent(watch.fa_flight_id)}?ident_type=fa_flight_id`);
      const hit = (Array.isArray(raw.flights) ? raw.flights : []).find((f) => f?.fa_flight_id === watch.fa_flight_id);
      if (hit) return hit;
    }
    const raw = await ask(`/flights/${encodeURIComponent(group.ident)}?ident_type=designator&start=${addDays(group.date_from, -1)}&end=${addDays(group.date_from, 2)}`);
    return pick(raw.flights, group);
  }

  // Prepared on first use: the tables are created by schema(), which runs after this object is built.
  const lazy = (sql) => { let st; return { run: (...a) => (st ||= db.prepare(sql)).run(...a) }; };
  const insertChange = lazy('INSERT INTO flight_changes (flight_key, identifier, date_from, observed_at, kind, previous, current) VALUES (?,?,?,?,?,?,?)');
  const upsertWatch = lazy(`INSERT INTO flight_watch (flight_key, identifier, date_from, flight_name, fa_flight_id, observation, observed_at, checked_at, last_error)
    VALUES (@flight_key,@identifier,@date_from,@flight_name,@fa_flight_id,@observation,@observed_at,@checked_at,@last_error)
    ON CONFLICT(flight_key) DO UPDATE SET flight_name=excluded.flight_name, fa_flight_id=excluded.fa_flight_id, observation=excluded.observation,
      observed_at=excluded.observed_at, checked_at=excluded.checked_at, last_error=excluded.last_error`);

  async function observeOnce(group, force) {
    const at = now();
    const row = db.prepare('SELECT * FROM flight_watch WHERE flight_key = ?').get(group.key);
    const previous = row?.observation ? JSON.parse(row.observation) : null;
    if (!on() || !checkOn() || !apiKey()) return;
    if (!inWindow(group, previous, at)) return;
    if (!force && row?.checked_at && at - Date.parse(row.checked_at) < cadence(previous || {}, at)) return;
    const stamp = new Date(at).toISOString();
    const base = { flight_key: group.key, identifier: group.ident, date_from: group.date_from, flight_name: group.name,
      fa_flight_id: row?.fa_flight_id || null, observation: row?.observation || null, observed_at: row?.observed_at || null, checked_at: stamp, last_error: null };
    let instance;
    try {
      instance = await fetchInstance(group, row);
    } catch (error) {
      upsertWatch.run({ ...base, last_error: String(error?.message || 'FETCH_FAILED').slice(0, 80) });
      return;
    }
    apply(group, base, previous, instance, stamp);
  }

  /** What an observation does once there is one: no match is recorded as such; a match is normalized, diffed and stored in one transaction. */
  function apply(group, base, previous, instance, stamp) {
    if (!instance) { upsertWatch.run({ ...base, last_error: 'NO_MATCH' }); return; }
    const next = normalize(instance, previous);
    // A time days away from the booked day is not this flight's: it is dropped, so a hostile or broken answer cannot move the window or tell the group a date in the year 9999.
    const around = Date.parse(`${group.date_from}T00:00:00Z`);
    for (const k of ['scheduled_out', 'estimated_out', 'actual_out', 'scheduled_in', 'estimated_in', 'actual_in']) {
      if (next[k] && Math.abs(Date.parse(next[k]) - around) > 4 * 86_400_000) next[k] = null;
    }
    const { changes, reported } = diff(previous, next);
    next.reported = reported;
    db.transaction(() => {
      upsertWatch.run({ ...base, fa_flight_id: next.fa_flight_id || base.fa_flight_id, observation: JSON.stringify(next), observed_at: stamp });
      for (const c of changes) insertChange.run(group.key, group.ident, group.date_from, stamp, c.kind, c.previous, c.current);
    })();
  }

  /** The flights the shared service is to look up now: the same window and cadence as an own-key watch, and only for a site with no key of its own. */
  function wanted() {
    if (apiKey() || !on()) return [];
    servicePolledAt = now();
    if (!checkOn()) return [];
    const at = now();
    const out = [];
    for (const group of groups(approvedFlights()).values()) {
      if (out.length >= MAX_WANTED_PER_ASK) break;
      const row = db.prepare('SELECT * FROM flight_watch WHERE flight_key = ?').get(group.key);
      const previous = row?.observation ? JSON.parse(row.observation) : null;
      if (!inWindow(group, previous, at)) continue;
      // A booking the provider never matched (a wrong number or day) is asked about every 3 hours, not every look: each ask costs a call.
      const wait = row?.last_error === 'NO_MATCH' ? Math.max(3 * HOUR, cadence(previous || {}, at)) : cadence(previous || {}, at);
      if (row?.checked_at && at - Date.parse(row.checked_at) < wait) continue;
      handed.set(group.key, at);
      out.push({ identifier: group.ident, date_from: group.date_from, route: group.codes });
    }
    return out;
  }

  /**
   * What the shared service found for one wanted flight: `flights` are the provider's candidate instances for that number and
   * day (the site picks the one on the booked day and route, as ever) or `error` is a short code. A flight the site did not
   * ask about is refused: the service cannot add a watch.
   */
  function ingest(body) {
    const ident = typeof body?.identifier === 'string' ? body.identifier : '';
    const date = typeof body?.date_from === 'string' ? body.date_from : '';
    const group = [...groups(approvedFlights()).values()].find((g) => g.ident === ident && g.date_from === date);
    if (!group) return { ok: false, code: 'UNKNOWN_FLIGHT' };
    if (apiKey() || !on() || !checkOn()) return { ok: true, recorded: false };
    if (!(now() - (handed.get(group.key) || 0) <= HANDED_MS)) return { ok: false, code: 'UNKNOWN_FLIGHT' }; // only a flight `wanted` just named
    const flights = Array.isArray(body.flights) ? body.flights.slice(0, MAX_FED_FLIGHTS).filter((f) => f && typeof f === 'object') : [];
    const at = now();
    const stamp = new Date(at).toISOString();
    const row = db.prepare('SELECT * FROM flight_watch WHERE flight_key = ?').get(group.key);
    const previous = row?.observation ? JSON.parse(row.observation) : null;
    const base = { flight_key: group.key, identifier: group.ident, date_from: group.date_from, flight_name: group.name,
      fa_flight_id: row?.fa_flight_id || null, observation: row?.observation || null, observed_at: row?.observed_at || null, checked_at: stamp, last_error: null };
    if (typeof body.error === 'string' && body.error) {
      upsertWatch.run({ ...base, last_error: body.error.replace(/[^A-Z0-9_]/g, '').slice(0, 40) || 'SERVICE_ERROR' });
      return { ok: true, recorded: true };
    }
    apply(group, base, previous, pick(flights, group), stamp);
    return { ok: true, recorded: true };
  }

  /** Observes one flight at most once at a time: a tick and a page open that overlap share the same call. */
  function observe(group, { force = false } = {}) {
    if (inflight.has(group.key)) return inflight.get(group.key);
    const p = observeOnce(group, force).catch(() => {}).finally(() => inflight.delete(group.key));
    inflight.set(group.key, p);
    return p;
  }

  const approvedFlights = () => db.prepare("SELECT * FROM bookings WHERE type = 'flight' AND COALESCE(review_status, 'approved') = 'approved' ORDER BY date_from ASC, id ASC").all();

  async function tick() {
    if (!on()) return;
    await Promise.all([...groups(approvedFlights()).values()].map((g) => observe(g)));
  }

  /** What a booking's flight row serves, from what is stored (the caller observes first). */
  function served(bookings) {
    const g = groups(bookings);
    const at = now();
    const cutoff = new Date(at - 24 * HOUR).toISOString();
    const out = new Map();
    for (const group of g.values()) {
      const row = db.prepare('SELECT * FROM flight_watch WHERE flight_key = ?').get(group.key);
      const obs = row?.observation ? JSON.parse(row.observation) : null;
      const changes = db.prepare('SELECT id, kind, previous, current, observed_at FROM flight_changes WHERE flight_key = ? AND observed_at >= ? ORDER BY id DESC LIMIT ?').all(group.key, cutoff, MAX_SERVED_CHANGES);
      const { reported, fa_flight_id, ...shown } = obs || {};
      out.set(group.key, { group, entry: {
        source: obs ? 'flightaware' : 'stored_booking',
        stale: obs ? at - Date.parse(row.observed_at) > 45 * MIN : false,
        checked_at: row?.checked_at || null,
        status: obs ? shown : null,
        changes,
      } });
    }
    return out;
  }

  /** The control plane's read (the group's flight name is the flight number and airports, never the booking's free text): changes after `since`, oldest first; with no `since`, none and the newest id (a first reader starts now). */
  function changesSince(since) {
    const last = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM flight_changes').get().id;
    if (since == null) return { last_change_id: last, changes: [], changes_omitted: 0 };
    const rows = db.prepare('SELECT * FROM flight_changes WHERE id > ? ORDER BY id ASC').all(since);
    const out = rows.slice(0, MAX_INTERNAL_CHANGES).map((r) => {
      const w = db.prepare('SELECT flight_name, observation FROM flight_watch WHERE flight_key = ?').get(r.flight_key);
      const o = w?.observation ? JSON.parse(w.observation) : {};
      return {
        id: r.id, flight_key: r.flight_key, flight_name: cleanName(o.origin_code && o.destination_code ? `${r.identifier} ${o.origin_code} → ${o.destination_code}` : r.identifier), identifier: r.identifier, date_from: r.date_from,
        kind: r.kind, previous: r.previous, current: r.current, observed_at: r.observed_at,
        origin_code: o.origin_code || null, destination_code: o.destination_code || null, origin_tz: o.origin_tz || null, destination_tz: o.destination_tz || null,
        effective_departure: effectiveOut(o), effective_arrival: effectiveIn(o),
      };
    });
    return { last_change_id: last, changes: out, changes_omitted: Math.max(0, rows.length - out.length) };
  }

  function schema() {
    db.exec(`
      CREATE TABLE IF NOT EXISTS flight_watch (
        flight_key TEXT PRIMARY KEY, identifier TEXT NOT NULL, date_from TEXT NOT NULL, flight_name TEXT, fa_flight_id TEXT,
        observation TEXT, observed_at TEXT, checked_at TEXT, last_error TEXT
      );
      CREATE TABLE IF NOT EXISTS flight_changes (
        id INTEGER PRIMARY KEY AUTOINCREMENT, flight_key TEXT NOT NULL, identifier TEXT NOT NULL, date_from TEXT NOT NULL,
        observed_at TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN (${KINDS.map((k) => `'${k}'`).join(',')})), previous TEXT, current TEXT
      );
      CREATE INDEX IF NOT EXISTS flight_changes_key ON flight_changes(flight_key, id);
    `);
  }

  return { schema, observe, tick, served, groups, changesSince, approvedFlights, on, checkOn, readFlag, wanted, ingest };
}

module.exports = { createFlightWatch, serviceActive, flightIdentifier, routeCodes, normalize, diff, cleanName, KINDS };
