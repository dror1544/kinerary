// Changing a trip's dates from the dashboard's "Edit trip" (docs/specs/sprint-9/x-dashboard-user-pages.md, S4: D2, AC-13 to AC-15).
//
// THE RULES (spec, "S4 decisions"):
//   * The offset is the START date's change. Every plan day moves by it; no booking's own date or time is ever rewritten.
//   * A day that falls outside the new range, or before "today" on a trip that is already running, is never deleted: its ITEMS become
//     "Not on a day yet" (date = NULL). Only a day's headline, which is a label for a date and cannot exist without one, goes with it.
//   * A longer trip adds empty days: nothing is created, the new days simply have no plan.
//   * On a running trip the days before today stay as they are (and the caller must say it is sure: `confirmRunning`).
//   * An ANCHORED reservation (a flight or a hotel; a car, or anything named a train; any reservation a plan item with a fixed time or a
//     ticket link points at) is FLAGGED when its own dates fall outside the new range, or when its linked plan item moved to a day
//     outside the booking's own dates. A flag is a row here, never a change to the booking. It stays until the booking's dates change
//     (the flag remembers the dates it was raised for) or an organizer confirms it.
//
// WHERE A CHANGE LIVES. Never in trip.config.json (a re-provision would undo it, and no live site is stopped to write a file): the new
// dates are one row of `trip_details` (the same overlay as the trip's name), applied over the file's values IN MEMORY at boot and when
// the control plane sends a change. The plan itself moves through the same path every other Modern write takes (journey.applyChange: a
// new immutable revision, projected into the compatibility tables), under an author the plan-change feed treats as the system's, so the
// per-item lines never reach the group.
//
// IDEMPOTENT BY CONSTRUCTION. The caller sends the TARGET dates, never an offset, and the offset is worked out here against the dates
// the site has NOW. A retry after "the site took it but the control plane's own write failed" therefore moves nothing a second time.
'use strict';

const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
// The author of the plan revision a date change writes. server/recent-changes.js lists it among the system writers.
const DATES_AUTHOR = 'trip-dates';
const TRAIN_NAME = /\b(train|rail|tgv|ice)\b|רכבת/i;

function isDay(value) {
  if (typeof value !== 'string' || !ISO_RE.test(value)) return false;
  const t = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === value;
}
// A day READ from somewhere that may carry a time after the date (meta.departure, a booking's date_from).
const isoDay = (value) => {
  const s = typeof value === 'string' ? value.slice(0, 10) : '';
  return isDay(s) ? s : null;
};
function addDays(day, n) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const diffDays = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
// "2026-09-05T20:00:00+03:00" with a new day keeps its time and zone: the departure is an instant on the trip's first day.
const withDay = (old, day) => (typeof old === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(old) ? `${day}${old.slice(10)}` : day);

/** The day a stored target names, or null. */
function cleanTarget(target) {
  if (!target || typeof target !== 'object') return { error: 'invalid_dates' };
  const departure = target.departure;
  const returnDate = target.returnDate === undefined ? null : target.returnDate;
  if (!isDay(departure)) return { error: 'invalid_dates', detail: 'departure must be a real day, YYYY-MM-DD' };
  if (returnDate !== null && !isDay(returnDate)) return { error: 'invalid_dates', detail: 'returnDate must be a real day, YYYY-MM-DD, or null' };
  if (returnDate !== null && returnDate < departure) return { error: 'invalid_dates', detail: 'the return date cannot be before the departure' };
  return { departure, returnDate };
}

/**
 * Moves a config's own dates to the target, IN MEMORY: meta.departure (its time and zone kept), meta.returnDate (removed when the target
 * has none), meta.totalDays, and every stop's `dates` (and the top-level start/end a hand-authored phase may carry) by the start date's
 * change. The offset is read from the config as it is now, so applying the same target twice moves nothing the second time. A phase's
 * `days[]` and `accommodation` are NOT touched: the day items are the plan's seed (their identity embeds their date, and the plan has been
 * the plan's own since it was imported), and a hotel's dates are a reservation's.
 */
function shiftConfig(config, target) {
  const checked = cleanTarget(target);
  if (checked.error) return { error: checked.error };
  if (!config.meta || typeof config.meta !== 'object') config.meta = {};
  const meta = config.meta;
  const current = isoDay(meta.departure);
  const offset = current ? diffDays(current, checked.departure) : 0;
  meta.departure = withDay(meta.departure, checked.departure);
  if (checked.returnDate === null) { delete meta.returnDate; delete meta.totalDays; }
  else {
    meta.returnDate = withDay(meta.returnDate, checked.returnDate);
    meta.totalDays = diffDays(checked.departure, checked.returnDate) + 1;
  }
  if (offset !== 0) {
    for (const phase of Array.isArray(config.phases) ? config.phases : []) {
      if (!phase || typeof phase !== 'object') continue;
      if (phase.dates && typeof phase.dates === 'object') {
        for (const key of ['start', 'end']) if (isoDay(phase.dates[key])) phase.dates[key] = withDay(phase.dates[key], addDays(isoDay(phase.dates[key]), offset));
        // `display` is text written for the old range; it does not survive (the stop layer's own rule).
        delete phase.dates.display;
      }
      for (const key of ['start', 'end']) if (isoDay(phase[key])) phase[key] = withDay(phase[key], addDays(isoDay(phase[key]), offset));
    }
  }
  return { offset };
}

/** Whether a booking is an anchored reservation (spec: "Anchored reservations"). `linked` are the plan items that point at it. */
function isAnchored(booking, linked) {
  if (booking.type === 'flight' || booking.type === 'hotel' || booking.type === 'car') return true;
  if (TRAIN_NAME.test(String(booking.name || ''))) return true;
  return linked.some((item) => HHMM_RE.test(String(item.time || '')) || (typeof item.ticket_url === 'string' && item.ticket_url.trim() !== ''));
}

/**
 * The whole decision, with no database: what moves, what becomes unscheduled, what is flagged. `rows` are the active plan's
 * `{days, items}`; `bookings` are `{id, type, name, date_from, date_to}`. Nothing is mutated. `transform(rows)` applies the plan to a
 * copy of the rows the way journey.applyChange expects.
 */
function planChange({ rows, bookings, oldStart, oldEnd, newStart, newEnd, today }) {
  const offset = oldStart && newStart ? diffDays(oldStart, newStart) : 0;
  const running = Boolean(oldStart && today && today >= oldStart);
  const keepBefore = running ? today : null;
  const wasOnTrip = (day) => !oldStart || (day >= oldStart && (!oldEnd || day <= oldEnd));
  const fits = (day) => day !== null
    && (!newStart || day >= newStart) && (!newEnd || day <= newEnd) && (!keepBefore || day >= keepBefore);
  // Where a dated plan day ends up: itself, a new day, or nowhere ("unscheduled").
  const destination = (day) => {
    if (!isoDay(day)) return { to: day, kind: 'stays' };
    if (keepBefore && day < keepBefore) return { to: day, kind: 'stays' };
    const moved = addDays(day, offset);
    if (!wasOnTrip(day)) return { to: moved, kind: moved === day ? 'stays' : 'moved' };
    if (!fits(moved)) return { to: null, kind: 'unscheduled' };
    return { to: moved, kind: moved === day ? 'stays' : 'moved' };
  };
  const items = rows.items.map((item) => ({ item, ...(item.date ? destination(item.date) : { to: null, kind: 'undated' }) }));
  const daysOut = rows.days.map((day) => {
    const d = destination(day.date);
    return { day, to: d.to, kind: d.kind === 'unscheduled' ? 'dropped' : d.kind };
  });
  const count = (list, kind) => list.filter((entry) => entry.kind === kind).length;
  // Days the new range has that the moved old range does not cover: they have no plan yet.
  let newEmptyDays = 0;
  if (newStart && newEnd && oldStart && oldEnd) {
    const coveredFrom = addDays(oldStart, offset);
    const coveredTo = addDays(oldEnd, offset);
    for (let day = newStart; day <= newEnd; day = addDays(day, 1)) if (day < coveredFrom || day > coveredTo) newEmptyDays += 1;
  }
  // Flags.
  const afterByBooking = new Map();
  for (const entry of items) {
    if (!entry.item.booking_id || !entry.item.date) continue;
    const list = afterByBooking.get(entry.item.booking_id) || [];
    list.push(entry);
    afterByBooking.set(entry.item.booking_id, list);
  }
  const flagged = [];
  for (const booking of bookings) {
    const linkedEntries = afterByBooking.get(booking.id) || [];
    const linked = rows.items.filter((item) => item.booking_id === booking.id);
    if (!isAnchored(booking, linked)) continue;
    const from = isoDay(booking.date_from);
    const to = isoDay(booking.date_to) || from;
    if (!from) continue;
    let reason = null;
    if ((newStart && (from < newStart || to < newStart)) || (newEnd && (to > newEnd || from > newEnd))) reason = 'outside_trip_dates';
    else if (linkedEntries.some((entry) => entry.kind === 'moved' && (entry.to < from || entry.to > to))
      || linkedEntries.some((entry) => entry.kind === 'unscheduled')) reason = 'plan_item_moved';
    if (reason) flagged.push({ booking_id: booking.id, name: booking.name, type: booking.type, date_from: from, date_to: to, reason });
  }
  const summary = {
    offset_days: offset,
    running,
    today: today || null,
    old_range: { start: oldStart || null, end: oldEnd || null },
    new_range: { start: newStart || null, end: newEnd || null },
    days_moved: count(daysOut, 'moved'),
    items_moved: count(items, 'moved'),
    items_unscheduled: count(items, 'unscheduled'),
    headlines_removed: count(daysOut, 'dropped'),
    days_kept_as_they_are: keepBefore ? new Set(rows.items.filter((i) => i.date && i.date < keepBefore).map((i) => i.date)).size : 0,
    new_empty_days: newEmptyDays,
    flagged,
  };
  const transform = (target) => {
    const moves = new Map(items.map((entry) => [entry.item.item_uid, entry]));
    target.items = target.items.map((item) => {
      const entry = moves.get(item.item_uid);
      if (!entry || entry.kind === 'stays' || entry.kind === 'undated') return item;
      return { ...item, date: entry.to };
    });
    const dayMoves = new Map(daysOut.map((entry) => [`${entry.day.phase_id}\u001f${entry.day.date}`, entry]));
    target.days = target.days
      .filter((day) => dayMoves.get(`${day.phase_id}\u001f${day.date}`)?.kind !== 'dropped')
      .map((day) => {
        const entry = dayMoves.get(`${day.phase_id}\u001f${day.date}`);
        return entry && entry.kind === 'moved' ? { ...day, date: entry.to } : day;
      });
  };
  return { summary, transform };
}

/** The trip_details row's date columns and the flags' table: additive and idempotent, so they exist before the overlay is read at boot. */
function ensureSchema(db) {
  for (const statement of [
    'ALTER TABLE trip_details ADD COLUMN departure TEXT',
    'ALTER TABLE trip_details ADD COLUMN return_date TEXT',
    'ALTER TABLE trip_details ADD COLUMN dates_set INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE trip_details ADD COLUMN original_departure TEXT',
    'ALTER TABLE trip_details ADD COLUMN original_return_date TEXT',
  ]) {
    try { db.exec(statement); } catch (err) { if (!/duplicate column name/i.test(String(err && err.message))) throw err; }
  }
  db.exec(`CREATE TABLE IF NOT EXISTS trip_date_flags (
    booking_id   INTEGER PRIMARY KEY,
    reason       TEXT NOT NULL,
    dates_sig    TEXT NOT NULL,
    flagged_at   TEXT NOT NULL DEFAULT (datetime('now')),
    flagged_by   TEXT,
    confirmed_at TEXT,
    confirmed_by TEXT
  )`);
}

/** The target the overlay row holds, or null when the dates were never edited here. */
function storedTarget(db) {
  const row = db.prepare('SELECT departure, return_date, dates_set FROM trip_details WHERE id = 1').get();
  return row && row.dates_set === 1 && isDay(row.departure) ? { departure: row.departure, returnDate: isDay(row.return_date) ? row.return_date : null } : null;
}

function createTripDates({ db, base, journey, structure, now = () => new Date() }) {
  ensureSchema(db);
  const sigOf = (booking) => `${booking.date_from || ''}|${booking.date_to || ''}`;

  const currentRange = () => {
    const meta = base().meta || {};
    return { start: isoDay(meta.departure), end: isoDay(meta.returnDate) };
  };
  const readBookings = () => db.prepare(
    "SELECT id, type, name, date_from, date_to FROM bookings WHERE retired_at IS NULL AND COALESCE(review_status, 'approved') = 'approved'"
  ).all();

  function evaluate(target) {
    const checked = cleanTarget(target);
    if (checked.error) return { error: checked.error, detail: checked.detail };
    const range = currentRange();
    const rows = journey().activeRows() || { days: [], items: [] };
    const today = journey().dayAt(now());
    const result = planChange({
      rows: { days: rows.days || [], items: rows.items || [] }, bookings: readBookings(),
      oldStart: range.start, oldEnd: range.end, newStart: checked.departure, newEnd: checked.returnDate, today,
    });
    return { checked, ...result };
  }

  /** What would change, with nothing written. */
  function preview(target) {
    const planned = evaluate(target);
    if (planned.error) return { status: 400, body: { error: planned.error, ...(planned.detail ? { detail: planned.detail } : {}) } };
    return { status: 200, body: { ok: true, preview: true, dates: planned.summary } };
  }

  /** Writes the change: the overlay row, the plan, the stop overrides and the flags, as one transaction. */
  function apply(target, { by = null, confirmRunning = false } = {}) {
    const planned = evaluate(target);
    if (planned.error) return { status: 400, body: { error: planned.error, ...(planned.detail ? { detail: planned.detail } : {}) } };
    if (planned.summary.running && !confirmRunning) {
      return { status: 409, body: { error: 'running_needs_confirm', dates: planned.summary } };
    }
    const { checked } = planned;
    const offset = planned.summary.offset_days;
    // The stops' base after the shift, as a clone, so the overrides' recorded digests are made against what the base will say.
    const shiftedBase = JSON.parse(JSON.stringify(base()));
    shiftConfig(shiftedBase, checked);
    const meta = base().meta || {};
    const fileDeparture = isoDay(meta.departure);
    const fileReturn = isoDay(meta.returnDate);
    db.transaction(() => {
      const existing = db.prepare('SELECT original_departure FROM trip_details WHERE id = 1').get();
      // The row may exist for the name alone; the first dates edit keeps what the site said before, so the original can come back.
      db.prepare(`INSERT INTO trip_details (id, updated_at, updated_by, departure, return_date, dates_set, original_departure, original_return_date)
                  VALUES (1, datetime('now'), ?, ?, ?, 1, ?, ?)
                  ON CONFLICT(id) DO UPDATE SET departure = excluded.departure, return_date = excluded.return_date, dates_set = 1,
                    updated_at = excluded.updated_at, updated_by = excluded.updated_by,
                    original_departure = COALESCE(trip_details.original_departure, excluded.original_departure),
                    original_return_date = COALESCE(trip_details.original_return_date, excluded.original_return_date)`)
        .run(by, checked.departure, checked.returnDate, existing?.original_departure ?? fileDeparture, fileReturn);
      if (planned.summary.items_moved || planned.summary.items_unscheduled || planned.summary.days_moved || planned.summary.headlines_removed) {
        journey().applyChange(DATES_AUTHOR, `Trip dates changed (${offset >= 0 ? '+' : ''}${offset} day(s))`, planned.transform);
      }
      structure().shiftOverrideDates(offset, shiftedBase.phases, DATES_AUTHOR);
      // A new range makes every earlier flag moot: they are worked out again against it, and an old confirmation does not carry over.
      db.prepare('DELETE FROM trip_date_flags').run();
      const flag = db.prepare('INSERT INTO trip_date_flags (booking_id, reason, dates_sig, flagged_by) VALUES (?, ?, ?, ?)');
      const bookings = new Map(readBookings().map((b) => [b.id, b]));
      for (const entry of planned.summary.flagged) flag.run(entry.booking_id, entry.reason, sigOf(bookings.get(entry.booking_id) || {}), DATES_AUTHOR);
    })();
    // Only after the transaction held: the in-memory config follows the row.
    shiftConfig(base(), checked);
    structure().dropCache();
    return { status: 200, body: { ok: true, dates: { ...planned.summary, applied: true } } };
  }

  /** The flags still standing: not confirmed, the booking not deleted or retired, and its own dates not changed since. */
  function activeFlags() {
    return db.prepare(
      `SELECT f.booking_id, f.reason, b.name, b.type, b.date_from, b.date_to
         FROM trip_date_flags f JOIN bookings b ON b.id = f.booking_id
        WHERE f.confirmed_at IS NULL AND b.retired_at IS NULL
          AND f.dates_sig = COALESCE(b.date_from, '') || '|' || COALESCE(b.date_to, '')
        ORDER BY b.date_from, b.id`
    ).all();
  }
  const flagReasonFor = (bookingId) => activeFlags().find((f) => f.booking_id === bookingId)?.reason || null;

  /** An organizer says the booking is fine as it is. The dates are not touched. */
  function confirmFlag(bookingId, by) {
    const standing = activeFlags().some((f) => f.booking_id === bookingId);
    if (!standing) return false;
    db.prepare("UPDATE trip_date_flags SET confirmed_at = datetime('now'), confirmed_by = ? WHERE booking_id = ?").run(by || null, bookingId);
    return true;
  }

  /** What the companion's briefing says about them: ids, names and dates the organizer already holds, and why. */
  function briefFlags() {
    const sentence = (reason) => (reason === 'plan_item_moved'
      ? 'The plan day linked to this reservation moved to a day outside its own dates.'
      : 'This reservation\'s own dates fall outside the trip\'s new dates.');
    return activeFlags().map((f) => ({
      booking_id: f.booking_id, name: f.name, type: f.type, date_from: isoDay(f.date_from), date_to: isoDay(f.date_to),
      reason: f.reason, detail: sentence(f.reason),
    }));
  }

  return { preview, apply, activeFlags, flagReasonFor, confirmFlag, briefFlags };
}

module.exports = { createTripDates, ensureSchema, storedTarget, shiftConfig, planChange, cleanTarget, isAnchored, DATES_AUTHOR, isDay, isoDay, addDays, diffDays };
