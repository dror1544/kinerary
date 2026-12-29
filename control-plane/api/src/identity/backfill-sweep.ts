/**
 * THE RELAY'S STANDING CHORE FOR THE IDENTITY BACKFILL (single-message-identity project, PR 4; spec section 6 and 7).
 *
 * "Re-backfill on every switch-on, no migration": there is nothing to run once. Every few minutes the relay asks which trips have
 * `single_identity` on, and runs the backfill (`backfill.ts`, EXECUTE mode) for each trip that is DUE:
 *   - a trip it has not run for since this relay started, or whose switch it has just seen turn on (a trip that drops off the list is forgotten,
 *     so switching it off and on again runs it at once): immediately, on the first tick that sees it;
 *   - otherwise once an hour per trip (`BACKFILL_EVERY_MS`), which repairs what the shadow writers missed (a dropped task, the Python
 *     provisioner's organizer link, a decision taken while the switch was off).
 * A trip whose switch is off is never listed, so nothing of the new table is read or written for it, and the trip site is never asked.
 *
 * THROTTLED IN MEMORY, BOUNDED, AND QUIET. At most `MAX_CONCURRENT` trips run at once; a round never overlaps the next; a failure (a lock
 * timeout, a lost connection, a site that threw) is ONE fixed-word line (`identity.backfill_failed`, a SQLSTATE or an error class, never a message,
 * trip or name) and the trip is tried again after `RETRY_AFTER_MS`, not at the next tick. A run that changed nothing logs nothing.
 *
 * Started beside `startWhatsAppPresenceSweep`, not inside it: that sweep is about WhatsApp presence and the trip site's "not a member", is gated
 * on a site being present, and its round shape is pinned by its own tests; this one is gated on the identity switch.
 */
import type pg from "pg";
import { structuredLog } from "../redaction.js";
import { NOT_RETIRED_SQL } from "../trip-retirement.js";
import { scheduleIdentityMirrorPush } from "./mirror.js";
import { backfillTripIdentities, reportLog, type BackfillReport, type SiteReader, STEPS } from "./backfill.js";
import { SINGLE_IDENTITY_SWITCH } from "./resolve.js";

/** How often a trip is backfilled once it has been. */
export const BACKFILL_EVERY_MS = 60 * 60_000;
/** How often the relay looks at which trips are due. */
export const BACKFILL_TICK_MS = 5 * 60_000;
/** The first look after boot. */
export const BACKFILL_START_DELAY_MS = 90_000;
/** A failed trip is tried again after this long. */
export const BACKFILL_RETRY_AFTER_MS = 10 * 60_000;
export const BACKFILL_MAX_CONCURRENT = 2;

export interface BackfillSweepDeps {
  db: pg.Pool;
  /** Absent when the relay has no trip site to read: the backfill still runs, without step 4. */
  siteReader?: SiteReader | null;
  log?: (line: string) => void;
  now?: () => number;
  /** The backfill itself (a test substitutes it). */
  backfill?: typeof backfillTripIdentities;
}

/** The memory of one relay: when each trip was last run. Held by the caller, so a test owns it. */
export type BackfillSweepState = Map<string, number>;

export interface BackfillSweepRound { listed: number; ran: number; failed: number }

/** Trips whose `single_identity` switch is on, as the SQL resolver reads it (a switch it cannot read is off). */
export async function tripsWithSwitchOn(db: pg.Pool): Promise<string[]> {
  const found = await db.query<{ id: string }>(
    `SELECT t.id FROM control_plane.trips t
      WHERE ${NOT_RETIRED_SQL} AND control_plane.feature_enabled(t.id, $1) IS TRUE
      ORDER BY t.id`,
    [SINGLE_IDENTITY_SWITCH],
  );
  return found.rows.map((row) => row.id);
}

const errorCode = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
  return error instanceof Error && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : "UNKNOWN";
};

const changed = (report: BackfillReport): boolean =>
  report.kind === "done" && STEPS.some((step) => report.steps[step].created + report.steps[step].updated + report.steps[step].cleared + report.steps[step].failed + report.steps[step].conflicts > 0);

/** One round: lists the trips that are on, forgets the ones that are not, and runs the due ones. Never throws. */
export async function sweepIdentityBackfill(deps: BackfillSweepDeps, state: BackfillSweepState): Promise<BackfillSweepRound> {
  const log = (line: string) => { try { (deps.log ?? (() => {}))(line); } catch { /* the log is not the sweep's to repair */ } };
  const now = deps.now ?? Date.now;
  const run = deps.backfill ?? backfillTripIdentities;
  const round: BackfillSweepRound = { listed: 0, ran: 0, failed: 0 };
  let trips: string[];
  try { trips = await tripsWithSwitchOn(deps.db); }
  catch (error) { log(structuredLog("warn", "identity.backfill_failed", { stage: "list", safe_error_code: errorCode(error) })); round.failed += 1; return round; }
  round.listed = trips.length;
  const on = new Set(trips);
  for (const trip of [...state.keys()]) if (!on.has(trip)) state.delete(trip);
  const started = now();
  const due = trips.filter((trip) => {
    const last = state.get(trip);
    return last === undefined || started - last >= BACKFILL_EVERY_MS;
  });
  // Marked before it runs, so two rounds can never run one trip twice; a failure moves the mark so the retry is soon, not in an hour.
  for (const trip of due) state.set(trip, started);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < due.length) {
      const trip = due[next++]!;
      try {
        const report = await run(deps.db, trip, { dryRun: false, siteReader: deps.siteReader ?? null, now: new Date(now()), log });
        round.ran += 1;
        if (changed(report)) { log(reportLog(report)); scheduleIdentityMirrorPush(deps.db, trip); }
        else if (report.kind !== "done") state.delete(trip); // disabled between the list and the run: forgotten, so a switch-on is seen again
      } catch (error) {
        round.failed += 1;
        state.set(trip, now() - BACKFILL_EVERY_MS + BACKFILL_RETRY_AFTER_MS);
        log(structuredLog("warn", "identity.backfill_failed", { stage: "run", safe_error_code: errorCode(error) }));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(BACKFILL_MAX_CONCURRENT, due.length) }, worker));
  return round;
}

export interface BackfillScheduler {
  setTimeout(fn: () => void, ms: number): { unref?: () => unknown };
  setInterval(fn: () => void, ms: number): { unref?: () => unknown };
  clearTimeout(handle: unknown): void;
  clearInterval(handle: unknown): void;
}
const realScheduler: BackfillScheduler = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
  clearInterval: (handle) => clearInterval(handle as NodeJS.Timeout),
};

/** Starts the chore and returns the function that stops it. Every timer is `unref`'d, and a round still running when the next tick comes is not started twice. */
export function startIdentityBackfillSweep(
  deps: BackfillSweepDeps,
  options: { scheduler?: BackfillScheduler; startDelayMs?: number; tickMs?: number; state?: BackfillSweepState } = {},
): () => void {
  const scheduler = options.scheduler ?? realScheduler;
  const state = options.state ?? new Map<string, number>();
  // Said once, loudly enough to find: with no trip site this relay copies the control plane's own tables only; a site-only assignment is not seen.
  if (!deps.siteReader) {
    try { (deps.log ?? (() => {}))(structuredLog("warn", "identity.backfill_site_inactive", { effect: "no trip site is configured for this relay: the identity backfill copies the control plane's own tables only" })); } catch { /* the log is not the sweep's to repair */ }
  }
  let running = false;
  let stopped = false;
  const tick = (): void => {
    if (stopped || running) return;
    running = true;
    void sweepIdentityBackfill(deps, state).catch(() => undefined).finally(() => { running = false; });
  };
  const first = scheduler.setTimeout(tick, options.startDelayMs ?? BACKFILL_START_DELAY_MS);
  const repeat = scheduler.setInterval(tick, options.tickMs ?? BACKFILL_TICK_MS);
  first.unref?.();
  repeat.unref?.();
  return () => { stopped = true; scheduler.clearTimeout(first); scheduler.clearInterval(repeat); };
}
