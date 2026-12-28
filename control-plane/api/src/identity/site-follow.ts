/**
 * WHAT THE FIVE-MINUTE SITE SWEEP DOES FOR THE NEW IDENTITY RECORD (single-message-identity project, PR 5 of 8; spec section 5 and PR 5's row in
 * section 13). Two things, both only for a trip whose `single_identity` switch is on, both best effort and quiet.
 *
 * 1. A SITE-ONLY ASSIGNMENT BECOMES AN IDENTITY ROW. Until now an organizer's assignment on the site's Photo senders page changed an existing row
 *    (`followSiteDecision`) or waited for the hourly backfill. The sweep has just read the senders list; a sender the site names for an active
 *    traveller and that has no row (or an undecided one) here is a site-only assignment, and the row is made now: by running the PR 4 BACKFILL for
 *    the trip, not by a second implementation of its site step. The backfill's own plan decides everything: the site's name counts only if the site's
 *    roster lists the traveller (a removed member does not come back, and `trip_removed_usernames` holds for one who only had a password), one traveller
 *    is never given to two senders (both are left undecided and counted), a difference between the site and a link here is never merged, the writers'
 *    conflict rule applies, and the row carries `verified_via = 'site_assignment'`, `decided_by = 'site'`. A run that changes nothing writes nothing.
 *    THE RUN IS BOUNDED: it is started only when a candidate exists, and a candidate set the sweep has already tried is not tried again for an hour
 *    (a contested sender stays undecided by design and would otherwise start a run every five minutes).
 * 2. THE SITE'S MIRROR IS REPAIRED: the trip's whole set is pushed (`mirror.ts`), so a push that failed, a site that restarted or a row cleared
 *    without a writer is put right within one interval.
 *
 * SWITCH OFF: neither starts; the switch is read first, so the only cost for a trip that has it off is that read (the trip list the sweep already
 * builds). Nothing here logs a trip, a sender, a name or a count of people: the backfill's own counts-only line, and the mirror's fixed words.
 */
import type pg from "pg";
import { featureEnabled } from "../feature-switches.js";
import type { SiteSenderRead } from "../relay/whatsapp/identity-claim.js";
import { backfillTripIdentities, reportLine, STEPS, type BackfillReport, type SiteReader } from "./backfill.js";
import { pushIdentityMirror, type MirrorSite } from "./mirror.js";
import { SINGLE_IDENTITY_SWITCH } from "./resolve.js";
import { structuredLog } from "../redaction.js";

/** A candidate set the sweep has tried is not tried again for this long. */
export const SITE_ASSIGNMENT_RETRY_MS = 60 * 60_000;
const MAX_REMEMBERED = 1000;

/** What the sweep remembers between rounds: per trip, the candidate set it last tried and when. Held by the caller, so a test owns it. */
export type SiteFollowMemory = Map<string, { signature: string; at: number }>;

export interface SiteFollowDeps {
  siteReader?: SiteReader | null;
  mirror?: MirrorSite | null;
  memory: SiteFollowMemory;
  log?: (line: string) => void;
  now?: () => number;
  /** The backfill itself (a test substitutes it). */
  backfill?: typeof backfillTripIdentities;
}

export type SiteFollowResult = { assignments: "disabled" | "none" | "known" | "ran"; mirror: "disabled" | "skipped" | "pushed" | "failed" };

const changed = (report: BackfillReport): boolean =>
  report.kind === "done" && STEPS.some((step) => report.steps[step].created + report.steps[step].updated + report.steps[step].cleared + report.steps[step].conflicts > 0);

/**
 * The candidates: WhatsApp senders the site names for a traveller (and does not ignore) whose row here names nobody and was not decided by an organizer. Pure over its two inputs.
 * `rows` is what `trip_identities` holds for those senders.
 */
export function siteAssignmentCandidates(
  read: SiteSenderRead,
  rows: ReadonlyArray<{ sender_key: string; participant_username: string | null; state: string; decided_by?: string | null }>,
): Array<{ ref: string; username: string }> {
  if (read.kind !== "ok") return [];
  const have = new Map(rows.map((row) => [row.sender_key, row]));
  const out: Array<{ ref: string; username: string }> = [];
  for (const sender of read.senders) {
    if (sender.ignored || sender.username === null) continue;
    const row = have.get(sender.ref);
    // A row that names someone, an ignored one, and one an ORGANIZER decided (a Release outranks a site assignment that carries no time) are not site-only assignments.
    if (row && (row.participant_username !== null || row.state === "ignored" || row.decided_by === "organizer")) continue;
    out.push({ ref: sender.ref, username: sender.username });
  }
  return out;
}

/** One trip, one round: both parts, for a trip whose switch is on. Never throws. */
export async function followIdentityForTrip(db: pg.Pool, tripId: string, read: SiteSenderRead | null, deps: SiteFollowDeps): Promise<SiteFollowResult> {
  const say = (line: string) => { try { deps.log?.(line); } catch { /* the log is not the sweep's to repair */ } };
  const now = deps.now ?? Date.now;
  const result: SiteFollowResult = { assignments: "disabled", mirror: "disabled" };
  try {
    if (!(await featureEnabled(db, tripId, SINGLE_IDENTITY_SWITCH, deps.log))) { deps.memory.delete(tripId); return result; }
    result.assignments = "none";
    if (read && read.kind === "ok" && deps.siteReader) {
      const refs = read.senders.filter((s) => !s.ignored && s.username !== null).map((s) => s.ref);
      if (refs.length > 0) {
        const existing = await db.query<{ sender_key: string; participant_username: string | null; state: string; decided_by: string | null }>(
          "SELECT sender_key, participant_username, state, decided_by FROM control_plane.trip_identities WHERE trip_id = $1 AND channel = 'whatsapp' AND sender_key = ANY($2::text[])",
          [tripId, refs],
        );
        const candidates = siteAssignmentCandidates(read, existing.rows);
        if (candidates.length > 0) {
          const signature = candidates.map((c) => `${c.ref}>${c.username}`).sort().join("|");
          const tried = deps.memory.get(tripId);
          if (tried && tried.signature === signature && now() - tried.at < SITE_ASSIGNMENT_RETRY_MS) result.assignments = "known";
          else {
            deps.memory.delete(tripId);
            deps.memory.set(tripId, { signature, at: now() });
            while (deps.memory.size > MAX_REMEMBERED) deps.memory.delete(deps.memory.keys().next().value as string);
            const report = await (deps.backfill ?? backfillTripIdentities)(db, tripId, { dryRun: false, siteReader: deps.siteReader, now: new Date(now()), ...(deps.log ? { log: deps.log } : {}) });
            result.assignments = "ran";
            if (changed(report)) say(`site assignments: ${reportLine(report)}`);
          }
        }
      }
    }
  } catch (error) {
    // The 5-minute chore is not the person's action: one fixed line, the next round tries again (the retry memory is cleared so it does).
    deps.memory.delete(tripId);
    say(structuredLog("warn", "identity.site_assignment_failed", { safe_error_code: errorCode(error) }));
  }
  if (deps.mirror) {
    const outcome = await pushIdentityMirror(db, tripId, deps.mirror, deps.log ? { log: deps.log } : {});
    result.mirror = outcome.kind === "pushed" ? "pushed" : outcome.kind === "disabled" ? "disabled" : outcome.kind === "too_many" ? "skipped" : "failed";
  }
  return result;
}

const errorCode = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
  return error instanceof Error && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : "UNKNOWN";
};
