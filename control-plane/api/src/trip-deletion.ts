/**
 * Deleting a trip, slice S1 (docs/specs/sprint-10/x-trip-delete.md): what the owner is told before anything is asked of them, and the two
 * rules the later routes will hold a request to. Nothing here changes a row.
 *
 *   - `previewDeletion`: the read-only preview behind `GET /v1/trips/:id/deletion`. It says WHICH choice the trip gets, whether the trip is
 *     running now, whether a build is in the way, and COUNTS. It never returns a name, a slug, a profile, a chat id, a person or a path:
 *     the shape is closed (`DeletionPreview`) and a test pins its exact key set.
 *   - `isRunningNow`: "today, in the trip's own time zone, is on or between its start and end dates", on the dates the reconciler's UNDERWAY
 *     rule reads (the plan snapshot's departure and return first, the columns after). The server decides; the browser only shows it.
 *   - `checkDeletionConfirmation`: the typed trip name (trimmed, case-insensitive, Unicode NFC) and, for a trip running now, the safe word.
 *     The comparison is server-side (AC-4). S2's request routes call it; S1 has no route that changes anything, so it is exercised by its
 *     own tests and by nothing else yet.
 *
 * FAIL SAFE, in the direction of asking more. A trip whose time zone is unknown or unusable counts as running if ANY zone on earth has
 * reached a day inside its dates: the safe word is a speed bump on a live family's site, so over-asking costs a typed word and
 * under-asking costs the site. (`dayInZone` reads an unusable zone as UTC, which is the wrong direction here, so it is not used for that case.)
 */
import type pg from "pg";
import { dayInZone } from "./plan-change-line.js";
import { everProvisioned } from "./trip-clear.js";

// ── the safe word and the typed name ────────────────────────────────────────────────────────────────────────────────

/** Accepted whatever language the panel is in (spec: "DELETE or מחיקה"). Compared after the same normalisation as the name. */
export const SAFE_WORDS: readonly string[] = Object.freeze(["DELETE", "מחיקה"]);

/** Trimmed, NFC, lower-cased; null for anything that is not text. */
function normalised(value: unknown): string | null {
  return typeof value === "string" ? value.normalize("NFC").trim().toLowerCase() : null;
}

export type DeletionConfirmation = { ok: true } | { ok: false; reason: "NAME_MISMATCH" | "SAFE_WORD_MISMATCH" };

/**
 * Does what the owner typed match? The name is checked FIRST, so a wrong name never tells the caller whether the safe word was right. A trip
 * with no usable name (empty after trimming) can never be confirmed, not even by typing nothing. Anything that is not a string is a mismatch.
 */
export function checkDeletionConfirmation(input: {
  typedName: unknown; tripName: string; typedSafeWord?: unknown; safeWordRequired: boolean;
}): DeletionConfirmation {
  const expected = normalised(input.tripName);
  const typed = normalised(input.typedName);
  if (expected === null || expected === "" || typed === null || typed !== expected) return { ok: false, reason: "NAME_MISMATCH" };
  if (input.safeWordRequired) {
    const word = normalised(input.typedSafeWord);
    if (word === null || !SAFE_WORDS.some((accepted) => normalised(accepted) === word)) return { ok: false, reason: "SAFE_WORD_MISMATCH" };
  }
  return { ok: true };
}

/** The name the dashboard shows for a trip, so it is the name the owner is asked to type. The one place the fallbacks are written. */
export function shownTripName(row: { title: string | null; destination_label: string | null }): string {
  return row.title ?? row.destination_label ?? "Untitled trip";
}

// ── running now ─────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The leading YYYY-MM-DD of `text` if it is a real calendar date, else null. A departure is an ISO datetime, a return date a date, a
 * column a date: all start the same way (the reconciler's `parse_date` reads them the same way).
 */
export function leadingDate(text: unknown): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(typeof text === "string" ? text : "");
  if (!match) return null;
  const [, y, m, d] = match;
  const probe = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  return probe.getUTCFullYear() === Number(y) && probe.getUTCMonth() === Number(m) - 1 && probe.getUTCDate() === Number(d) ? `${y}-${m}-${d}` : null;
}

/** An IANA zone this runtime knows, or null. */
function usableZone(zone: unknown): string | null {
  if (typeof zone !== "string" || zone.trim() === "") return null;
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: zone });
    return zone;
  } catch {
    return null;
  }
}

const HOUR_MS = 3_600_000;
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function isRunningNow(input: { startDate: unknown; endDate: unknown; timeZone: unknown; now: Date }): boolean {
  const start = leadingDate(input.startDate), end = leadingDate(input.endDate);
  const zone = usableZone(input.timeZone);
  if (start === null) return false;
  // No return date yet (an open-ended trip): once it has started it counts as running, in the direction of asking more.
  if (end === null) return start <= (zone ? dayInZone(input.now, zone) : utcDay(input.now.getTime() + 14 * HOUR_MS));
  if (zone) {
    const today = dayInZone(input.now, zone);
    return start <= today && today <= end;
  }
  // No usable zone: the trip is running if any zone's today (from UTC-12 to UTC+14) is inside its dates.
  const earliestToday = utcDay(input.now.getTime() - 12 * HOUR_MS);
  const latestToday = utcDay(input.now.getTime() + 14 * HOUR_MS);
  return start <= latestToday && earliestToday <= end;
}

/** The trip row's dates and zone, as selected by `RUNNING_DATES_SQL`. */
export interface RunningDates { start_date: string | null; end_date: string | null; departure: string | null; return_date: string | null; time_zone: string | null }

/** The columns `runsNow` needs, for a query whose `trips` row is named `t`. */
export const RUNNING_DATES_SQL = `t.start_date::text AS start_date, t.end_date::text AS end_date,
            t.plan_snapshot #>> '{meta,departure}' AS departure, t.plan_snapshot #>> '{meta,returnDate}' AS return_date,
            t.plan_snapshot #>> '{meta,timezone}' AS time_zone`;

/** Is the trip in this row running now? The dates the reconciler's UNDERWAY rule reads: the plan snapshot's, then the columns', each on its own. */
export function runsNow(row: RunningDates, now: Date): boolean {
  return isRunningNow({
    startDate: leadingDate(row.departure) ?? row.start_date, endDate: leadingDate(row.return_date) ?? row.end_date,
    timeZone: row.time_zone, now,
  });
}

/**
 * Bounds this transaction's wait for a lock. On a first build the worker holds the `trips` row for the whole deploy, so a route that waited for
 * it would hold an API connection for minutes. Below Postgres' 1 s deadlock check, so the caller, never the worker, gives way.
 */
export async function boundLockWait(client: pg.PoolClient, ms = 500): Promise<void> {
  await client.query("SELECT set_config('lock_timeout', $1, true)", [`${ms}ms`]);
}
/** The error a bounded wait ends in: somebody else holds the row, so the trip is busy. */
export const isLockTimeout = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === "55P03";

/**
 * Was the trip ever built? `everProvisioned`'s signals, plus an address: a trip registered by hand has a runtime route and may have no job and no
 * chat, and calling it a draft would skip the safe word on a live site.
 */
export async function everBuilt(db: pg.Pool | pg.PoolClient, tripId: string): Promise<boolean> {
  if (await everProvisioned(db, tripId)) return true;
  return ((await db.query("SELECT 1 FROM control_plane.runtime_routes WHERE trip_id = $1 LIMIT 1", [tripId])).rowCount ?? 0) > 0;
}

// ── the preview ─────────────────────────────────────────────────────────────────────────────────────────────────────

export type DeletionChoice = "delete_draft" | "archive" | "remove";

/** The whole of what the preview may say. Counts and flags: never a name, a row, a path or an id of a person. */
export interface DeletionPreview {
  /** Which choices the trip gets: a draft gets Delete draft only, a built trip the two others only, a trip already being removed or archived none. */
  choices: DeletionChoice[];
  built: boolean;
  /** Today, in the trip's own time zone, is within its dates. The server decides. */
  runningNow: boolean;
  /** A built trip running now needs the safe word, for both choices. A draft never does. */
  safeWordRequired: boolean;
  /** A provision job is not finished: S2's request routes refuse with TRIP_BUSY. */
  busy: boolean;
  /** A deletion was requested (or the trip is archived): nothing more is offered. */
  deletionRequested: boolean;
  disposition: "cancelled" | "postponed" | null;
  counts: { members: number; openChatBindings: number; documents: number; siteInvites: number };
}

/** A job in one of these states is a build in flight (AC-7). */
export const BUSY_JOB_STATES = ["queued", "leased", "running", "waiting_for_user_action"] as const;

/** The preview for a trip, or null when there is no such trip. The caller has already decided that this person may ask. */
export async function previewDeletion(db: pg.Pool, tripId: string, now: Date): Promise<DeletionPreview | null> {
  const trip = await db.query<RunningDates & {
    disposition: string | null; deletion_requested_at: Date | null; archived_at: Date | null;
  }>(
    `SELECT ${RUNNING_DATES_SQL}, t.disposition, t.deletion_requested_at, t.archived_at
       FROM control_plane.trips t WHERE t.id = $1`, [tripId]);
  const row = trip.rows[0];
  if (!row) return null;

  const [built, counts, busy] = await Promise.all([
    everBuilt(db, tripId),
    db.query<{ members: string; bindings: string; documents: string; invites: string }>(
      `SELECT (SELECT count(*) FROM control_plane.trip_memberships WHERE trip_id = $1 AND status = 'active')::text AS members,
              (SELECT count(*) FROM control_plane.telegram_chat_bindings WHERE trip_id = $1 AND closed_at IS NULL)::text AS bindings,
              (SELECT count(*) FROM control_plane.trip_documents WHERE trip_id = $1)::text AS documents,
              (SELECT count(*) FROM control_plane.site_invites WHERE trip_id = $1 AND state = 'unused' AND expires_at > now())::text AS invites`,
      [tripId]),
    db.query("SELECT 1 FROM control_plane.jobs WHERE trip_id = $1 AND state = ANY($2::text[]) LIMIT 1", [tripId, [...BUSY_JOB_STATES]]),
  ]);

  const runningNow = runsNow(row, now);
  const deletionRequested = row.deletion_requested_at !== null || row.archived_at !== null;
  const c = counts.rows[0]!;
  return {
    choices: deletionRequested ? [] : built ? ["archive", "remove"] : ["delete_draft"],
    built,
    runningNow,
    safeWordRequired: built && runningNow,
    busy: (busy.rowCount ?? 0) > 0,
    deletionRequested,
    disposition: row.disposition === "cancelled" || row.disposition === "postponed" ? row.disposition : null,
    counts: { members: Number(c.members), openChatBindings: Number(c.bindings), documents: Number(c.documents), siteInvites: Number(c.invites) },
  };
}
