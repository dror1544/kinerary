/**
 * THE RELAY'S TWO STANDING CHORES FOR THE WHATSAPP IDENTITY LINK (follow-ups to PR #841's re-review).
 *
 *   1. RETENTION, with no switch in the way. The 60-day purge used to run only as a side effect of writing a presence row, so a relay whose
 *      trips all had `whatsapp_identity_link` off wrote none and never purged: rows made while a switch was on stayed for ever once it went off.
 *      It now runs on its own, shortly after boot and then hourly, on EVERY trip, whatever the switches say. It reads and deletes metadata
 *      only (a timestamp, a state and a keyed hash; never text, an id or a number), and it is independent of the trip site.
 *   2. THE SITE'S "NOT A MEMBER", FOLLOWED (R1, R3). The organizer's Photo senders page is on the trip site and the control plane cannot be
 *      told, so every few minutes the relay asks the site for the senders of each trip that has something to follow (an identity link, or a row
 *      the site hid) and brings its own presence rows into line: ignored there is ignored here, which SUSPENDS a link (resolveWhatsAppPerson
 *      returns nobody for it), a linked sender the page Unassigned or moved to another traveller is suspended the same way (N2), and restored there
 *      is restored here by the rules of `restoreFromSite`. Only for a trip whose
 *      `whatsapp_identity_link` switch is on (the site routes answer 409 `feature_off` otherwise, and AC-1 says an off trip makes no site call).
 *      The lag between the organizer's click and the suspension is therefore at most one interval plus the switch answer's cache: the page
 *      is also followed at once whenever an organizer opens the list or the person answers a prompt. A site that cannot be read changes nothing.
 *
 * AMENDS AC-1's "the relay makes no new database call" for an off trip: the hourly purge is one DELETE across all trips, by design, and is
 * how rows of a trip that was switched off still leave. The site is never asked for a trip whose switch is off.
 */
import type pg from "pg";
import { featureEnabled } from "../../feature-switches.js";
import { structuredLog } from "../../redaction.js";
import { NOT_RETIRED_SQL } from "../../trip-retirement.js";
import { GROUP_MEMBERSHIP, ORGANIZER_CONFIRMED, syncSiteDecisions, type SenderSite } from "./identity-claim.js";
import { IDENTITY_LINK_SWITCH, purgeStalePresence } from "./presence.js";
import type { SiteSenderRead } from "./identity-claim.js";
import type { SiteReader } from "../../identity/backfill.js";
import { tripsWithSwitchOn } from "../../identity/backfill-sweep.js";
import { followIdentityForTrip, type SiteFollowMemory } from "../../identity/site-follow.js";
import type { MirrorSite } from "../../identity/mirror.js";

/** How often the site is asked. */
export const SITE_SYNC_EVERY_MS = 5 * 60_000;
/** How often presence is purged. */
export const PURGE_EVERY_MS = 60 * 60_000;
/** The first run after boot (the purge, and the first look at the site). */
export const SWEEP_START_DELAY_MS = 60_000;

export interface SweepDeps {
  db: pg.Pool;
  /** Absent when the relay has no trip site to read: the purge still runs, the site is never followed. */
  site?: SenderSite;
  log?: (line: string) => void;
  now?: () => number;
  /**
   * The new identity record's share of this sweep (single-message-identity PR 5): for a trip whose `single_identity` switch is on, a site-only
   * assignment becomes an identity row (the PR 4 backfill, run when there is one to make) and the site's mirror is pushed. Absent: neither runs.
   * Never read for a trip whose switch is off.
   */
  identity?: { siteReader?: SiteReader | null; mirror?: MirrorSite | null; memory?: SiteFollowMemory };
}

/** At most this many switch-on trips are handled by the identity part in one round (a trip past it is skipped, said once per round; the old follow is never affected). */
const IDENTITY_TRIPS_PER_ROUND = 500;
/** The retry memory of the identity part when the caller gives none (one relay, one memory). */
const defaultMemory: SiteFollowMemory = new Map();

export interface SweepRound { purged: number | null; followed: number; changed: number }

/** Trips with something to follow (every one, each round: a trip with an identity link is rare, and a round never overlaps the next): an identity link that has no account, or a row the SITE hid (it may have been restored since). */
async function tripsToFollow(db: pg.Pool): Promise<string[]> {
  const found = await db.query<{ trip_id: string }>(
    `SELECT DISTINCT x.trip_id FROM (
        SELECT l.trip_id FROM control_plane.trip_person_links l
         WHERE l.platform = 'whatsapp' AND l.verified_via = ANY($1::text[]) AND l.account_user_id IS NULL
        UNION
        SELECT p.trip_id FROM control_plane.whatsapp_chat_presence p WHERE p.state = 'ignored' AND p.ignored_by = 'site'
      ) x
      JOIN control_plane.trips t ON t.id = x.trip_id
     WHERE ${NOT_RETIRED_SQL}
     ORDER BY x.trip_id`,
    [[GROUP_MEMBERSHIP, ORGANIZER_CONFIRMED]],
  );
  return found.rows.map((row) => row.trip_id);
}

/** One round of either chore, for the schedule and for a test. Never throws: each part fails alone, and says so in one fixed line. */
export async function sweepWhatsAppPresence(deps: SweepDeps, what: { purge: boolean; site: boolean }): Promise<SweepRound> {
  const log = deps.log ?? (() => {});
  const round: SweepRound = { purged: null, followed: 0, changed: 0 };
  if (what.purge) {
    try { round.purged = await purgeStalePresence(deps.db, new Date((deps.now ?? Date.now)())); }
    catch (error) { log(structuredLog("warn", "whatsapp.presence_purge_failed", { safe_error_code: error instanceof Error ? error.name : "UNKNOWN" })); }
  }
  if (what.site && deps.site) {
    // THE OLD FOLLOW, exactly as it was (switch-off behaviour is pinned to this block): one try around the whole loop, trips from `tripsToFollow`.
    // The only addition is that the list each trip's senders answer is kept for the identity part below (no second read).
    const reads = new Map<string, SiteSenderRead>();
    try {
      for (const tripId of await tripsToFollow(deps.db)) {
        if (!(await featureEnabled(deps.db, tripId, IDENTITY_LINK_SWITCH, log).catch(() => false))) continue;
        round.followed += 1;
        const read = await deps.site.senders(tripId);
        reads.set(tripId, read);
        round.changed += await syncSiteDecisions(deps.db, read, tripId);
      }
    } catch (error) { log(structuredLog("warn", "whatsapp.site_follow_failed", { safe_error_code: error instanceof Error ? error.name : "UNKNOWN" })); }
    // THE IDENTITY PART (single-message-identity PR 5), AFTER the old follow and apart from it: its own try, its own per-trip try, bounded. A failure of
    // its trip list, of one trip's backfill or of one push can never stop or shorten the old follow above, and a slow one only delays this part.
    if (deps.identity) {
      const identity = deps.identity;
      try {
        const memory = identity.memory ?? defaultMemory;
        const switchedOn = await tripsWithSwitchOn(deps.db);
        if (switchedOn.length > IDENTITY_TRIPS_PER_ROUND) log(structuredLog("warn", "identity.site_follow_capped", { effect: "trips past the per-round bound are not followed" }));
        for (const tripId of switchedOn.slice(0, IDENTITY_TRIPS_PER_ROUND)) {
          try {
            let read = reads.get(tripId) ?? null;
            if (!read && await featureEnabled(deps.db, tripId, IDENTITY_LINK_SWITCH, log).catch(() => false)) read = await deps.site.senders(tripId);
            await followIdentityForTrip(deps.db, tripId, read, {
              siteReader: identity.siteReader ?? null, mirror: identity.mirror ?? null, memory, log, ...(deps.now ? { now: deps.now } : {}),
            });
          } catch (error) { log(structuredLog("warn", "identity.site_follow_failed", { stage: "trip", safe_error_code: error instanceof Error ? error.name : "UNKNOWN" })); }
        }
      } catch (error) { log(structuredLog("warn", "identity.site_follow_failed", { stage: "list", safe_error_code: error instanceof Error ? error.name : "UNKNOWN" })); }
    }
  }
  // A round that did something says so (counts only: no trip, sender or name); a quiet round says nothing.
  if ((round.purged ?? 0) > 0 || round.changed > 0) {
    log(structuredLog("info", "whatsapp.presence_sweep", { purged: round.purged ?? 0, trips_followed: round.followed, rows_changed: round.changed }));
  }
  return round;
}

export interface SweepScheduler {
  setTimeout(fn: () => void, ms: number): { unref?: () => unknown };
  setInterval(fn: () => void, ms: number): { unref?: () => unknown };
  clearTimeout(handle: unknown): void;
  clearInterval(handle: unknown): void;
}

const realScheduler: SweepScheduler = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
  clearInterval: (handle) => clearInterval(handle as NodeJS.Timeout),
};

/**
 * Starts both chores and returns the function that stops them. Every timer is `unref`'d, so a relay that is shutting down is never held
 * open by it; a round that is still running when the next tick comes is not started twice.
 */
export function startWhatsAppPresenceSweep(
  deps: SweepDeps,
  options: { scheduler?: SweepScheduler; startDelayMs?: number; siteEveryMs?: number; purgeEveryMs?: number } = {},
): () => void {
  const scheduler = options.scheduler ?? realScheduler;
  const now = deps.now ?? Date.now;
  // Said once, loudly enough to find: with no trip site the sweep only purges, so a link the site's organizer ruled out is NOT suspended here.
  if (!deps.site) (deps.log ?? (() => {}))(structuredLog("warn", "whatsapp.site_follow_inactive", { effect: "no trip site is configured for this relay: only the 60-day purge runs; the site's \"not a member\" is not followed" }));
  const purgeEvery = options.purgeEveryMs ?? PURGE_EVERY_MS;
  let running = false;
  let stopped = false;
  let lastPurge = Number.NEGATIVE_INFINITY;
  const tick = (): void => {
    if (stopped || running) return;
    running = true;
    const at = now();
    const purge = at - lastPurge >= purgeEvery;
    if (purge) lastPurge = at;
    void sweepWhatsAppPresence(deps, { purge, site: true })
      .catch(() => undefined)
      .finally(() => { running = false; });
  };
  const first = scheduler.setTimeout(tick, options.startDelayMs ?? SWEEP_START_DELAY_MS);
  const repeat = scheduler.setInterval(tick, options.siteEveryMs ?? SITE_SYNC_EVERY_MS);
  first.unref?.();
  repeat.unref?.();
  return () => {
    stopped = true;
    scheduler.clearTimeout(first);
    scheduler.clearInterval(repeat);
  };
}
