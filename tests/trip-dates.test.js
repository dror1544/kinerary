/**
 * trip-dates.test.js — the date move of "Edit trip" (docs/specs/sprint-9/x-dashboard-user-pages.md, S4: D2, AC-13, AC-14, AC-15), with
 * no server: server/trip-dates.js's pure decision (`planChange`) and its config shift (`shiftConfig`).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { planChange, shiftConfig, isAnchored, cleanTarget } = createRequire(import.meta.url)('../server/trip-dates.js');

const item = (uid, date, extra = {}) => ({ item_uid: uid, phase_id: 'colmar', date, time: null, text_he: uid, ...extra });
const day = (date, label) => ({ phase_id: 'colmar', date, label_he: label, label_en: label });
// A trip 2 to 6 December, a plan day each, with one headline per day.
function rows() {
  return {
    days: ['2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06'].map((d) => day(d, `Day ${d.slice(8)}`)),
    items: [item('a', '2026-12-02'), item('b', '2026-12-03'), item('c', '2026-12-04'), item('d', '2026-12-05'), item('e', '2026-12-06'), item('loose', null)],
  };
}
const OLD = { oldStart: '2026-12-02', oldEnd: '2026-12-06' };
const FUTURE = '2026-11-01';
const run = (over, input = rows()) => {
  const change = planChange({ rows: input, bookings: [], ...OLD, today: FUTURE, ...over });
  const next = { days: input.days.map((d) => ({ ...d })), items: input.items.map((i) => ({ ...i })) };
  change.transform(next);
  return { ...change, next, byUid: Object.fromEntries(next.items.map((i) => [i.item_uid, i.date])) };
};

describe('AC-13: dates moved by N days, every plan day moves by N', () => {
  test('forward by 3: every item and headline moves by 3, undated items stay undated, the summary says how many', () => {
    const r = run({ newStart: '2026-12-05', newEnd: '2026-12-09' });
    assert.equal(r.summary.offset_days, 3);
    assert.deepEqual(r.byUid, { a: '2026-12-05', b: '2026-12-06', c: '2026-12-07', d: '2026-12-08', e: '2026-12-09', loose: null });
    assert.deepEqual(r.next.days.map((d) => d.date), ['2026-12-05', '2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09']);
    assert.equal(r.next.days[0].label_he, 'Day 02', 'the headline travels with its day');
    assert.equal(r.summary.items_moved, 5);
    assert.equal(r.summary.days_moved, 5);
    assert.equal(r.summary.items_unscheduled, 0);
    assert.equal(r.summary.running, false);
  });

  test('backward by 2 moves the same way; nothing else about an item changes (time, text, booking link)', () => {
    const input = rows();
    input.items[1] = item('b', '2026-12-03', { time: '09:30', booking_id: 7, text_en: 'Museum', ticket_url: 'https://t.example/x' });
    const r = run({ newStart: '2026-11-30', newEnd: '2026-12-04' }, input);
    assert.equal(r.byUid.b, '2026-12-01');
    const moved = r.next.items.find((i) => i.item_uid === 'b');
    assert.deepEqual({ ...moved, date: '2026-12-03' }, input.items[1], 'only the date differs');
  });

  test('the end alone changing is not an offset: nothing moves', () => {
    const r = run({ newStart: '2026-12-02', newEnd: '2026-12-08' });
    assert.equal(r.summary.offset_days, 0);
    assert.equal(r.summary.items_moved, 0);
    assert.equal(r.summary.days_moved, 0);
  });

  test('an item the plan holds outside the old range moves by the offset and is never unscheduled by it', () => {
    const input = rows();
    input.items.push(item('pre', '2026-12-01'));
    const r = run({ newStart: '2026-12-12', newEnd: '2026-12-16' }, input);
    assert.equal(r.byUid.pre, '2026-12-11');
  });
});

describe('AC-15: a shorter trip keeps the removed days as unscheduled; a longer trip adds empty days', () => {
  test('shorter by two days: the items of the removed days are kept with no day, and their headlines are named as removed', () => {
    const r = run({ newStart: '2026-12-02', newEnd: '2026-12-04' });
    assert.deepEqual(r.byUid, { a: '2026-12-02', b: '2026-12-03', c: '2026-12-04', d: null, e: null, loose: null });
    assert.equal(r.next.items.length, rows().items.length, 'nothing is deleted');
    assert.equal(r.summary.items_unscheduled, 2);
    assert.equal(r.summary.headlines_removed, 2);
    assert.deepEqual(r.next.days.map((d) => d.date), ['2026-12-02', '2026-12-03', '2026-12-04']);
  });

  test('shifted later AND shorter: days past the new end become unscheduled after the move', () => {
    const r = run({ newStart: '2026-12-03', newEnd: '2026-12-05' });
    assert.deepEqual(r.byUid, { a: '2026-12-03', b: '2026-12-04', c: '2026-12-05', d: null, e: null, loose: null });
  });

  test('longer by two days: the new days are empty and counted; nothing else moves', () => {
    const r = run({ newStart: '2026-12-02', newEnd: '2026-12-08' });
    assert.equal(r.summary.new_empty_days, 2);
    assert.equal(r.summary.items_unscheduled, 0);
    assert.deepEqual(r.next.items, rows().items);
  });

  test('an empty end (no return date yet) never caps a day', () => {
    const r = run({ newStart: '2026-12-10', newEnd: null });
    assert.equal(r.byUid.e, '2026-12-14');
    assert.equal(r.summary.items_unscheduled, 0);
    assert.equal(r.summary.new_empty_days, 0);
  });
});

describe('a trip that is already running', () => {
  const today = '2026-12-04';
  test('the days before today stay as they are; today and the days after move; the summary says so', () => {
    const r = run({ newStart: '2026-12-06', newEnd: '2026-12-10', today });
    assert.equal(r.summary.running, true);
    assert.deepEqual(r.byUid, { a: '2026-12-02', b: '2026-12-03', c: '2026-12-08', d: '2026-12-09', e: '2026-12-10', loose: null });
    assert.deepEqual(r.next.days.map((d) => d.date), ['2026-12-02', '2026-12-03', '2026-12-08', '2026-12-09', '2026-12-10']);
    assert.equal(r.summary.days_kept_as_they_are, 2);
  });

  test('moving earlier cannot put a day before today: that day is unscheduled, not stacked on a past day', () => {
    const r = run({ newStart: '2026-11-30', newEnd: '2026-12-04', today });
    assert.equal(r.byUid.a, '2026-12-02');
    assert.equal(r.byUid.c, null);
    assert.equal(r.byUid.d, null);
  });
});

describe('AC-14: anchored reservations outside the new range are listed', () => {
  const booking = (id, type, name, from, to) => ({ id, type, name, date_from: from, date_to: to });
  const flagged = (bookings, over = {}, input = rows()) => planChange({ rows: input, bookings, ...OLD, newStart: '2026-12-02', newEnd: '2026-12-06', today: FUTURE, ...over }).summary.flagged;

  test('a hotel, a flight and a car outside the new range are flagged, with their own dates untouched in the answer', () => {
    const list = flagged([
      booking(1, 'hotel', 'Hotel Colmar', '2026-12-02', '2026-12-06'),
      booking(2, 'flight', 'TLV-BSL', '2026-12-02T08:00', '2026-12-02T12:30'),
      booking(3, 'car', 'Rental', '2026-12-02', '2026-12-06'),
    ], { newStart: '2026-12-10', newEnd: '2026-12-14' });
    assert.deepEqual(list.map((f) => [f.booking_id, f.reason, f.date_from, f.date_to]), [
      [1, 'outside_trip_dates', '2026-12-02', '2026-12-06'],
      [2, 'outside_trip_dates', '2026-12-02', '2026-12-02'],
      [3, 'outside_trip_dates', '2026-12-02', '2026-12-06'],
    ]);
  });

  test('a booking inside the range is not flagged; one that straddles the new range IS (a part of it is outside)', () => {
    assert.deepEqual(flagged([booking(1, 'hotel', 'Inside', '2026-12-03', '2026-12-05')]), []);
    assert.equal(flagged([booking(2, 'hotel', 'Straddles', '2026-12-01', '2026-12-04')]).length, 1);
    assert.equal(flagged([booking(3, 'hotel', 'Runs on', '2026-12-05', '2026-12-09')]).length, 1);
  });

  test('a booking with no dates, and an attraction nothing fixed points at, are not flagged', () => {
    assert.deepEqual(flagged([booking(1, 'hotel', 'Undated', null, null), booking(2, 'attraction', 'Museum', '2026-11-01', '2026-11-01')], { newStart: '2026-12-10', newEnd: '2026-12-14' }), []);
  });

  test('an attraction whose plan item has a fixed time, or a ticket link, is anchored; an "other" named a train is anchored', () => {
    const timed = [item('t', '2026-12-03', { time: '10:00', booking_id: 5 })];
    assert.equal(isAnchored(booking(5, 'attraction', 'Museum', '2026-12-03', '2026-12-03'), timed), true);
    assert.equal(isAnchored(booking(5, 'attraction', 'Museum', '2026-12-03', '2026-12-03'), [item('t', '2026-12-03', { time: 'morning', booking_id: 5 })]), false);
    assert.equal(isAnchored(booking(5, 'attraction', 'Museum', '2026-12-03', '2026-12-03'), [item('t', '2026-12-03', { ticket_url: 'https://t.example/x', booking_id: 5 })]), true);
    assert.equal(isAnchored(booking(6, 'other', 'TGV to Paris', '2026-12-03', '2026-12-03'), []), true);
    assert.equal(isAnchored(booking(7, 'other', 'Dinner', '2026-12-03', '2026-12-03'), []), false);
  });

  test('a booking whose range still fits but whose linked plan item moved to a day outside the booking is flagged, with its own reason', () => {
    const input = rows();
    input.items[2] = item('c', '2026-12-04', { time: '10:00', booking_id: 9 });
    // Shift later by 1: the item lands on the 5th; the booking is the 4th only, still inside the new range 3 to 7.
    const list = flagged([booking(9, 'attraction', 'Castle', '2026-12-04', '2026-12-04')], { newStart: '2026-12-03', newEnd: '2026-12-07' }, input);
    assert.deepEqual(list.map((f) => [f.booking_id, f.reason]), [[9, 'plan_item_moved']]);
    // The same booking with its item on the booking's own day is quiet.
    const same = flagged([booking(9, 'attraction', 'Castle', '2026-12-05', '2026-12-05')], { newStart: '2026-12-03', newEnd: '2026-12-07' }, input);
    assert.deepEqual(same, []);
  });

  test('the booking rows given are never changed', () => {
    const list = [booking(1, 'hotel', 'Hotel Colmar', '2026-12-02', '2026-12-06')];
    const copy = JSON.parse(JSON.stringify(list));
    flagged(list, { newStart: '2026-12-10', newEnd: '2026-12-14' });
    assert.deepEqual(list, copy);
  });
});

describe('shiftConfig: the in-memory dates of the trip file', () => {
  const config = () => ({
    meta: { title: 'Alsace', departure: '2026-12-02T20:00:00+02:00', returnDate: '2026-12-06', totalDays: 5 },
    phases: [
      { id: 'colmar', dates: { start: '2026-12-02', end: '2026-12-06', display: '2-6 Dec' }, days: [{ date: '2026-12-02' }], accommodation: { checkIn: '2026-12-02' } },
      { id: 'legacy', start: '2026-12-03', end: '2026-12-04' },
    ],
  });

  test('moves the departure (its time and zone kept), the return, the total, and every stop; leaves the day items and the hotel alone', () => {
    const c = config();
    assert.deepEqual(shiftConfig(c, { departure: '2026-12-05', returnDate: '2026-12-10' }), { offset: 3 });
    assert.equal(c.meta.departure, '2026-12-05T20:00:00+02:00');
    assert.equal(c.meta.returnDate, '2026-12-10');
    assert.equal(c.meta.totalDays, 6);
    assert.deepEqual(c.phases[0].dates, { start: '2026-12-05', end: '2026-12-09' }, 'the old display text does not survive');
    assert.deepEqual([c.phases[1].start, c.phases[1].end], ['2026-12-06', '2026-12-07']);
    assert.equal(c.phases[0].days[0].date, '2026-12-02');
    assert.equal(c.phases[0].accommodation.checkIn, '2026-12-02');
  });

  test('is idempotent: the same target a second time moves nothing (a retry after a half-saved change)', () => {
    const c = config();
    shiftConfig(c, { departure: '2026-12-05', returnDate: '2026-12-10' });
    const once = JSON.stringify(c);
    assert.deepEqual(shiftConfig(c, { departure: '2026-12-05', returnDate: '2026-12-10' }), { offset: 0 });
    assert.equal(JSON.stringify(c), once);
  });

  test('an empty return date removes the return and the total, and moves the stops by the start alone', () => {
    const c = config();
    shiftConfig(c, { departure: '2026-12-04', returnDate: null });
    assert.equal(Object.hasOwn(c.meta, 'returnDate'), false);
    assert.equal(Object.hasOwn(c.meta, 'totalDays'), false);
    assert.equal(c.phases[0].dates.start, '2026-12-04');
  });

  test('refuses what is not a day, a return before the departure, and a missing departure; changes nothing', () => {
    for (const bad of [null, {}, { departure: 'soon' }, { departure: '2026-02-30' }, { departure: '2026-12-05', returnDate: '2026-12-01' }, { departure: '2026-12-05', returnDate: 'x' }]) {
      const c = config();
      const before = JSON.stringify(c);
      assert.ok(shiftConfig(c, bad).error, JSON.stringify(bad));
      assert.equal(JSON.stringify(c), before);
      assert.ok(cleanTarget(bad).error);
    }
  });
});
