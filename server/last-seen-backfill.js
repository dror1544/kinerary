// Boot backfill of `users.last_login_at` from what each person has already done on THIS site
// (docs/specs/sprint-9/x-dashboard-people-and-status.md, Amendment 2026-12-06).
//
// The column arrived after the travellers did, and a session that is already open never calls login again, so on the day it shipped
// every person read "Hasn't logged in yet". Someone who commented, answered an RSVP, ticked a task or wrote in the web chat was
// certainly on the site, at the latest such time. This sets that time, ONCE, for a person who has none:
//
//   - additive and idempotent: it writes only where `last_login_at IS NULL`, so it never overwrites a time (a login's, a request's, or
//     one it wrote itself on an earlier boot), and a second boot changes nothing;
//   - never invented: a value that is not a readable instant, or is in the future, is ignored; a table that has no usable rows gives
//     nothing; a person with no usable row stays NULL ("Hasn't logged in yet" is what we saw, not "never");
//   - only what the PERSON certainly did in their own session; anything the companion can write in their name is left out (see below);
//   - written as an ISO instant (`...Z`), the only shape the gateway and the portal accept: a single other-shaped value would make them
//     refuse the whole traveller list. SQLite's own `datetime('now')` ("2026-12-02 18:30:00", UTC, no T or Z) is converted in JS, and
//     times are compared as instants in JS, never as strings across formats.
//
// Each source is read on its own and a missing table or column is reported, not fatal: one line at the end says how many people each
// source gave, so a table that went missing is loud.
//
// Used: ONLY the tables below, each of which is written from the signed-in person's own session (their username comes from their
// verified token; the agent key's service account is not a person). Never used, because a row can be written in a person's name by the
// companion and cannot be told from their own (boundary review, 2026-12-06): `photos` (the agent's `uploaded_for` defaults its source
// to 'site'), `trip_moments` (the agent may name an author and a source), `trivia_scores` (a trivia run by the companion registers the
// admin as a player). Also never used (no time on the row, or not the person's own act): ratings, photo_reactions, chat_read_state,
// photo `best` picks, budget_items.created_by, companion_conversation, bookings, lost_found. A person with only such rows stays NULL
// until their next request; under-claiming is the rule here, never over-claiming.

const SOURCES = [
  { name: 'venue_comments', sql: 'SELECT username AS who, created_at AS at FROM venue_comments' },
  { name: 'photo_comments', sql: 'SELECT username AS who, created_at AS at FROM photo_comments' },
  { name: 'rsvps', sql: 'SELECT username AS who, updated_at AS at FROM rsvps' },
  { name: 'task_done', sql: 'SELECT done_by AS who, done_at AS at FROM task_done' },
  { name: 'chat_messages', sql: "SELECT author AS who, created_at AS at FROM chat_messages WHERE author_kind = 'member'" },
];

// "2026-12-02 18:30:00" (SQLite, UTC) or an ISO instant, with optional fraction and Z. Anything else is not a time.
const READABLE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?Z?$/;
function instantOf(value) {
  if (typeof value !== 'string') return null;
  const match = READABLE.exec(value.trim());
  if (!match) return null;
  const [, y, mo, d, h, mi, s, fraction] = match;
  const ms = Date.parse(`${y}-${mo}-${d}T${h}:${mi}:${s}${fraction ? fraction.slice(0, 4).padEnd(4, '0') : '.000'}Z`);
  return Number.isFinite(ms) ? ms : null;
}

function backfillLastSeen(db, { now = Date.now(), log = console.log, warn = console.warn } = {}) {
  const latest = new Map(); // username -> latest usable instant (ms)
  const report = [];
  for (const source of SOURCES) {
    let rows;
    try { rows = db.prepare(source.sql).all(); } catch (error) {
      report.push(`${source.name}=unreadable(${error?.code || error?.name || 'error'})`);
      continue;
    }
    const people = new Set();
    for (const { who, at } of rows) {
      if (typeof who !== 'string' || !who) continue;
      const ms = instantOf(at);
      if (ms === null || ms > now) continue; // not a time, or not yet: never invented
      people.add(who);
      if (!(latest.get(who) >= ms)) latest.set(who, ms);
    }
    report.push(`${source.name}=${people.size}`);
  }
  let written = 0;
  try {
    const set = db.prepare('UPDATE users SET last_login_at = ? WHERE username = ? AND last_login_at IS NULL');
    db.transaction(() => { for (const [who, ms] of latest) written += set.run(new Date(ms).toISOString(), who).changes; })();
  } catch (error) {
    warn(`last_seen_backfill: not written (${error?.code || error?.name || 'error'}); the People tile will show times from the next request on`);
    return { written: 0, report };
  }
  log(`last_seen_backfill: ${written} person(s) set from the site's own activity (people per source: ${report.join(' ')})`);
  return { written, report };
}

module.exports = { backfillLastSeen, instantOf };
