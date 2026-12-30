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
 * PR 6a: the site now says WHEN it decided (`assignedAt`), so (R2-1) a site assignment made AFTER an organizer's Release here is a candidate (it beats the
 * Release), an older or timeless one is not; and (R2-2) a name that was removed from the trip is not a candidate unless the site decided after the removal
 * or the removed account holds the name again (`removal.ts`).
 *
 * Review round 1 (F1, F2): the same run is also started when the SITE changes a number it had named (`siteFollowWork`, `follow`: an Unassign or a move
 * of a row the site made, which the row now follows), and when the site names a removed member's username for a number this side has no decision about
 * (`tombstone`: the sender gets the nameless organizer-decided row a removal leaves, so the mirror says nobody for it).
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
import { NO_REMOVALS, readRemovalFacts, siteNameStands, type RemovalFacts } from "./removal.js";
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
 * The candidates: WhatsApp senders the site names for a traveller (and does not ignore) whose row here names nobody and was not decided by an organizer
 * (or was decided by one EARLIER than the site's own `assignedAt`: R2-1, a later decision on the site is the later organizer decision). A name that was
 * removed from the trip and has not been decided about since (`removal.ts`, R2-2) is not a candidate. Pure over its inputs. `rows` is what
 * `trip_identities` holds for those senders.
 */
export function siteAssignmentCandidates(
  read: SiteSenderRead,
  rows: ReadonlyArray<{ sender_key: string; participant_username: string | null; state: string; decided_by?: string | null; decided_at?: Date | string | null; account_user_id?: string | null }>,
  removal: RemovalFacts = NO_REMOVALS,
): Array<{ ref: string; username: string }> {
  if (read.kind !== "ok") return [];
  const have = new Map(rows.map((row) => [row.sender_key, row]));
  const out: Array<{ ref: string; username: string }> = [];
  for (const sender of read.senders) {
    if (sender.ignored || sender.username === null) continue;
    const row = have.get(sender.ref);
    const assignedAt = sender.assignedAt ?? null;
    if (!siteNameStands(sender.username, assignedAt, removal, row?.account_user_id ?? null)) continue;
    // A row that names someone is not a site-only assignment.
    if (row && row.participant_username !== null) continue;
    if (row) {
      const decidedAt = row.decided_at === null || row.decided_at === undefined ? NaN : new Date(row.decided_at).getTime();
      const siteLater = assignedAt !== null && Number.isFinite(decidedAt) && Date.parse(assignedAt) > decidedAt;
      // The removal's own row (ignored, organizer-decided, the removed account kept) is open to the same person coming back; any other ignored row is not touched.
      const returned = row.state === "ignored" && row.account_user_id != null && removal.removedAt.has(sender.username) && removal.holders.get(sender.username) === row.account_user_id;
      if (row.state === "ignored" && !returned && !siteLater) continue;
      // An organizer's Release outranks a site assignment that carries no time; a LATER one on the site does not.
      if (row.decided_by === "organizer" && !siteLater && !returned) continue;
    }
    out.push({ ref: sender.ref, username: sender.username });
  }
  return out;
}

/**
 * The other work the site can hand the backfill (PR 6a, boundary review F1 and F2), beyond the candidates above. Pure. Two kinds:
 *   `follow`     a row the SITE made (`site_assignment`, decided by the site) names a traveller and the site's list now says something else: nobody (an
 *                Unassign) or another traveller (a move). The row follows the site (`backfill.ts`, 0b).
 *   `tombstone`  the site names a traveller that was REMOVED from the trip (`removal.ts`) for a number this side has no decision about (no row, or a
 *                row that was only seen): the sender gets the nameless organizer-decided row a removal leaves, so the mirror says nobody for it and the
 *                photo route does not fall back to the site's own, older, list.
 * Neither is ever work for a sender the site ignores (that is `followSiteDecision`'s).
 */
export function siteFollowWork(
  read: SiteSenderRead,
  rows: ReadonlyArray<{ sender_key: string; participant_username: string | null; state: string; verified_via?: string | null; decided_by?: string | null; account_user_id?: string | null }>,
  removal: RemovalFacts = NO_REMOVALS,
): Array<{ ref: string; username: string | null; kind: "follow" | "tombstone" }> {
  if (read.kind !== "ok") return [];
  const have = new Map(rows.map((row) => [row.sender_key, row]));
  const out: Array<{ ref: string; username: string | null; kind: "follow" | "tombstone" }> = [];
  for (const sender of read.senders) {
    if (sender.ignored) continue;
    const row = have.get(sender.ref);
    if (row && row.participant_username !== null && row.verified_via === "site_assignment" && row.decided_by === "site" && row.state !== "ignored") {
      // The site names someone else (or nobody), or the SAME traveller after a removal the name does not survive: either way the row follows (backfill 0b).
      if (sender.username !== row.participant_username || !siteNameStands(sender.username, sender.assignedAt ?? null, removal, row.account_user_id ?? null)) out.push({ ref: sender.ref, username: sender.username, kind: "follow" });
      continue;
    }
    if (sender.username !== null && !siteNameStands(sender.username, sender.assignedAt ?? null, removal, row?.account_user_id ?? null)
      && (!row || (row.participant_username === null && (row.decided_by ?? null) === null && row.state !== "ignored" && (row.account_user_id ?? null) === null))) {
      out.push({ ref: sender.ref, username: sender.username, kind: "tombstone" });
    }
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
      const refs = read.senders.filter((s) => !s.ignored).map((s) => s.ref);
      if (refs.length > 0) {
        const existing = await db.query<{ sender_key: string; participant_username: string | null; state: string; verified_via: string | null; decided_by: string | null; decided_at: Date | null; account_user_id: string | null }>(
          "SELECT sender_key, participant_username, state, verified_via, decided_by, decided_at, account_user_id FROM control_plane.trip_identities WHERE trip_id = $1 AND channel = 'whatsapp' AND sender_key = ANY($2::text[])",
          [tripId, refs],
        );
        const removal = await readRemovalFacts(db, tripId, read.senders.map((s) => s.username).filter((name): name is string => name !== null));
        const work = [
          ...siteAssignmentCandidates(read, existing.rows, removal).map((c) => ({ ...c, kind: "assign" as const })),
          ...siteFollowWork(read, existing.rows, removal),
        ];
        if (work.length > 0) {
          // The site's own decision time is part of what was tried: the same number named for the same traveller AGAIN (released and re-assigned) is a new fact.
          // So is the KIND: a sender the site took a traveller from (`follow`) is, next round, one the site names someone new for (`assign`).
          const decidedAt = new Map(read.senders.map((s) => [s.ref, s.assignedAt ?? ""]));
          const signature = work.map((c) => `${c.kind}:${c.ref}>${c.username ?? ""}@${decidedAt.get(c.ref) ?? ""}`).sort().join("|");
          const tried = deps.memory.get(tripId);
          if (tried && tried.signature === signature && now() - tried.at < SITE_ASSIGNMENT_RETRY_MS) result.assignments = "known";
          else {
            deps.memory.delete(tripId);
            deps.memory.set(tripId, { signature, at: now() });
            while (deps.memory.size > MAX_REMEMBERED) deps.memory.delete(deps.memory.keys().next().value as string);
            const report = await (deps.backfill ?? backfillTripIdentities)(db, tripId, { dryRun: false, siteReader: deps.siteReader, now: new Date(now()), ...(deps.log ? { log: deps.log } : {}) });
            result.assignments = "ran";
            // A run that could not read the site's roster decided nothing about a name: it is tried again at the next round, not in an hour.
            if (report.kind === "done" && report.site.roster !== "ok") deps.memory.delete(tripId);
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
