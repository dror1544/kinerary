/**
 * THE BACKFILL (single-message-identity project, PR 4 of 8; spec section 6, "Migration of existing rows").
 *
 * With a trip's `single_identity` switch on, `trip_identities` must hold everything the old tables hold, and keep holding it. The shadow writers
 * (PR 3) copy what happens from the moment the switch is on; this copies what was already there, and repairs what the shadow missed (a write
 * that was dropped, a row the Python provisioner wrote, a decision taken while the switch was off). It is idempotent and safe to re-run: the
 * relay runs it again on every switch-on and hourly after (`backfill-sweep.ts`), and an operator runs it from `npm run identity-backfill`.
 *
 * THE STEPS, in the order the spec names them (each is counted separately in the report):
 *   1 telegramLinks   `trip_person_links` (telegram): verified_via copied; decided_by interview_chat -> organizer, group_chat_claim -> self.
 *   2 whatsappLinks   `trip_person_links` (whatsapp): the role is NOT copied (derived at read time). decided_by group_membership -> self,
 *                     organizer_confirmed -> organizer, dashboard_code -> self (the account holder linked their own sender; the role comes from the
 *                     account's membership at read time). A link with NO traveller (the owner's own "me" connection: an account, no username) is a
 *                     row with no username, `dashboard_code`, the account and no decision: nobody is guessed to be a roster person.
 *   3 presence        `whatsapp_chat_presence` merged onto the same key: state, ignored_by -> decided_by (a NULL ignored_by, from before the column,
 *                     is an organizer's, as the old restore rule reads it), first/last seen (older first, newer last), last_photo_at,
 *                     prompt_count / last_prompt_at / blocked_until COPIED exactly (the old path lowers them). A username is never nulled and a name is never overwritten.
 *   4 site            what the trip site's EXISTING internal GET routes say (never the phone): the Photo senders list (assignments, ignores, first/last
 *                     seen) and the participants' Telegram ids. Where the site names a traveller on the active roster and the control plane has no
 *                     row for that sender, the row is made with `verified_via = 'site_assignment'`, `decided_by = 'site'`.
 *   5 conflicts       the same traveller named for two senders, or the site and the control plane naming different travellers for one sender: NEVER
 *                     merged and never silently chosen. The contested sender is written `seen` and unassigned (a row that already holds the
 *                     traveller keeps it), and is counted in the report. Logs carry fixed words and counts only.
 *
 * ONE TRANSACTION, ONE LOCK. The run holds the trip's identity lock (`identityLockKey`, the one every writer takes) from its first read of the old
 * tables to its commit, so a live shadow writer waits (at most `lock_timeout`) instead of interleaving. It writes through the SAME writers as the
 * shadow (`setIdentity`, `ignoreSender`, `setAccountLink`, `clearLink`, `mergePresence`), so the conflict rule (organizer or site > self > system;
 * the later decision of one rank wins; an organizer's ignore is lifted only by an organizer) and the removal guard apply here exactly as they do
 * there; the writers run on THIS transaction's connection (`savepointPool`), where their own BEGIN / COMMIT become savepoints and the lock they
 * take again is the one already held. Each operation sits in its own savepoint, so one that fails is counted and skipped, never fatal. The
 * site is read BEFORE the transaction begins: a slow site never holds the lock.
 *
 * DECISION TIMES COME FROM THE SOURCE, never from the clock: a link's `created_at`, a presence row's last seen. A decision taken live since is
 * therefore always the later one and wins; a re-run writes the same values and so changes nothing. The one exception is a row made from the
 * SITE's assignment: dated by the site's own `assignedAt` where it beats an organizer's Release here (PR 6a, R2-1: strictly later, never equal, never
 * without a time), else stamped with the run's time, and only ever made where there is no row (or the Release/removal row the site's later decision
 * replaces). A WhatsApp name the site maps for a username that was REMOVED from the trip is refused unless the site decided after the removal, or the
 * removed account holds the name again (`removal.ts`, R2-2).
 *
 * REVIEW ROUND 1 (PR 6a, F1 and F2). A row the SITE made (`site_assignment`, decided by the site) FOLLOWS the site: where the site's list now names nobody, or
 * somebody its roster does not list (or one removed from the trip), the row is un-named (the site's Release, step 0b); where it names another valid
 * traveller the row is moved to them (the claim below; a move the one-traveller rule contests is un-named too, so a swap settles over two rounds). And a
 * number only the SITE knew, whose site name is refused by the removal rule, gets the nameless organizer-decided ignored row a removal leaves, dated at
 * the removal, so the mirror says nobody for it and the site does not fall back to its own list.
 *
 * DRY RUN is the same code ending in ROLLBACK, so its counts are exactly what `--execute` would do, one for one (a test pins it). With the switch
 * OFF neither a dry run nor an execute reads or writes the new table or takes its lock (`disabled`, counts zero): a preview that held the lock
 * would make the old path's `removeMember` wait on a trip that has not switched anything on.
 * RUN LENGTH: the lock is held for the whole run (that is what makes the dry run equal the execute and keeps the plan consistent). It is bounded
 * per statement and per lock wait (`IDENTITY_STATEMENT_TIMEOUT`, `IDENTITY_LOCK_TIMEOUT`), not as a whole; running in chunks with the lock released
 * between them would give that up, and is left as a follow-up (measured: 600 new rows in about 2 s).
 *
 * THE OLD RESOLVER AND THE NEW ONE DO NOT AGREE EVERYWHERE, and the backfill follows the NEW table's own rules (PR 2, PR 3), not the old
 * resolver's: an `ignored` sender is nobody here whatever links it holds (the old resolver honours an account link of an ignored sender), a `left`
 * sender is nobody here (the old one keeps the link, AC-14), and a group-made link of an ignored sender is dropped from the new row (the
 * old one keeps the link row, suspended, and revives it when the site restores the sender: the site sweep does that here too, by the site's own
 * assignment). `identity-backfill.test.ts` pins each as a known divergence.
 *
 * PRIVACY. The report and its one-line form carry counts only: never a sender key, a username, a name, a trip title. Nothing here logs a value.
 */
import type pg from "pg";
import { featureEnabled } from "../feature-switches.js";
import { IDENTITY_LINK_SWITCH } from "../relay/whatsapp/presence.js";
import { structuredLog } from "../redaction.js";
import { HttpTripPhotoGateway } from "../relay/trip-photo-gateway.js";
import { httpSenderSite, type SiteSender, type SiteSenderRead } from "../relay/whatsapp/identity-claim.js";
import { fetchTripRoster } from "../people.js";
import { SINGLE_IDENTITY_SWITCH, type DecidedBy } from "./resolve.js";
import { NO_REMOVALS, readRemovalFacts, removedAccountOf, siteNameStands, type RemovalFacts } from "./removal.js";
import {
  clearLink, identityLockKey, ignoreSender, mergePresence, setAccountLink, setIdentity, setTimeouts,
  type PresenceMerge, type WriteOptions, type WriteOutcome,
} from "./write.js";

type Pool = Pick<pg.Pool, "query" | "connect">;

// ── The site, through the existing internal GET routes only ───────────────────────────────────────────────────────────────

/**
 * What the backfill reads from the trip site. Each read answers `null` (or a non-`ok` kind) for ANY failure, and a failure is never read as
 * "empty": the part of step 4 it feeds is skipped and the report says so. `roster` is the ACTIVE travellers (the site owns the roster);
 * `senders` is the WhatsApp Photo senders list (no phone); `telegramIds` is the participants' bound Telegram ids. No route is added for this
 * (spec PR 5 is the security-reviewed site change); see `httpSiteReader` for what the existing routes cannot say.
 */
export interface SiteReader {
  roster(tripId: string): Promise<ReadonlyArray<{ username: string; name: string }> | null>;
  senders(tripId: string): Promise<SiteSenderRead>;
  /** `"feature_off"`: the site answered, but both photo switches are off, so its list is empty whatever it knows (not "nobody is bound"). */
  telegramIds(tripId: string): Promise<ReadonlyArray<{ telegramId: string; username: string }> | "feature_off" | null>;
}

/**
 * The production reader, over the routes the relay already uses (`GET participants`, `GET whatsapp-senders`, `GET photo-settings`), all on the
 * exchange key. THE GAPS, named: (1) `whatsapp-senders` answers 409 `feature_off` unless the trip site has `whatsapp_identity_link` on, so a trip
 * without it gets no site WhatsApp step; (2) the Telegram ids come from `photo-settings.participants`, which is EMPTY while both photo switches are
 * off and does not say whether an id is a login id or a self-claim, so a trip without the photo switches gets no site Telegram step (the control
 * plane already holds the claims it made itself); the backfill does not call a route whose switch is off (the senders route on a trip with
 * `whatsapp_identity_link` off, the participants list while both photo switches are off) and its report says `feature_off`; (3) the senders list
 * carries `assignedAt` since PR 6a (when the sender's record on the site was last decided: an organizer on the Photo senders page, or this control plane's own PUT); a site from before that sends none, and a row made from
 * a list entry with no time is stamped with the run's time, as before.
 * Closing (1) and (2) needs a site route, which is PR 5's.
 */
export function httpSiteReader(deps: { runtimeOrigin: string; exchangeKey: string; log?: (line: string) => void; fetchImpl?: typeof fetch }): SiteReader {
  const site = httpSenderSite({ runtimeOrigin: deps.runtimeOrigin, runtimeExchangeKey: deps.exchangeKey, ...(deps.log ? { log: deps.log } : {}), ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) });
  const gateway = new HttpTripPhotoGateway({ runtimeOrigin: deps.runtimeOrigin, exchangeKey: deps.exchangeKey, ...(deps.log ? { log: deps.log } : {}), ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) });
  return {
    async roster(tripId) {
      const people = await fetchTripRoster({ runtimeOrigin: deps.runtimeOrigin, runtimeExchangeKey: deps.exchangeKey, ...(deps.log ? { emailAuthLog: deps.log } : {}) }, tripId);
      return people ? people.map((person) => ({ username: person.username, name: person.name })) : null;
    },
    senders: (tripId) => site.senders(tripId),
    async telegramIds(tripId) {
      const settings = await gateway.settings(tripId);
      if (!settings) return null;
      if (!settings.photosSwitch && !settings.momentsSwitch) return "feature_off";
      return settings.participants.map((person) => ({ telegramId: person.telegramId, username: person.username }));
    },
  };
}

// ── The report ───────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface StepCounts {
  /** Rows of the old source (or of the site's answer) this step looked at. */
  read: number;
  created: number;
  updated: number;
  unchanged: number;
  /** A sender (or a traveller) the sources disagree about: not merged, written undecided, listed. */
  conflicts: number;
  /** Not copied: a higher decision held, the writer refused the shape, the sender is ignored, or the site could not vouch for the name. */
  skipped: number;
  /** A link the old tables no longer hold, cleared from the new row (the old path deleted it while the shadow was off or lost). */
  cleared: number;
  /** An operation that raised (a timeout, a database error): rolled back to its savepoint, the run went on. */
  failed: number;
}
export const STEPS = ["telegramLinks", "whatsappLinks", "presence", "site"] as const;
export type Step = (typeof STEPS)[number];
const zero = (): StepCounts => ({ read: 0, created: 0, updated: 0, unchanged: 0, conflicts: 0, skipped: 0, cleared: 0, failed: 0 });

/** What each site read said; anything but `ok` means that part of step 4 was a no-op. */
export type SiteStatus = "ok" | "no_reader" | "unavailable" | "feature_off" | "unreachable";

export type BackfillReport =
  | { kind: "disabled"; dryRun: boolean }
  | { kind: "unknown_trip"; dryRun: boolean }
  | {
      kind: "done";
      dryRun: boolean;
      /** Whether `single_identity` is on for the trip as the run began (a dry run of an off trip is not run: `disabled`). */
      switchOn: boolean;
      steps: Record<Step, StepCounts>;
      site: { roster: SiteStatus; senders: SiteStatus; telegram: SiteStatus };
      /** Sum of the conflicts of every step. */
      conflicts: number;
    };

/** One line, fixed words and counts: for the log and for the operator's per-trip summary. No trip, sender, traveller or name. */
export function reportLine(report: BackfillReport): string {
  if (report.kind !== "done") return `identity backfill: ${report.kind}`;
  const parts = STEPS.map((step) => {
    const c = report.steps[step];
    return `${step} read=${c.read} created=${c.created} updated=${c.updated} unchanged=${c.unchanged} conflicts=${c.conflicts} skipped=${c.skipped} cleared=${c.cleared} failed=${c.failed}`;
  });
  return `identity backfill ${report.dryRun ? "dry-run" : "executed"}: ${parts.join("; ")}; site roster=${report.site.roster} senders=${report.site.senders} telegram=${report.site.telegram}`;
}

/** The structured log form of a finished run (counts only). */
export function reportLog(report: BackfillReport): string {
  if (report.kind !== "done") return structuredLog("info", "identity.backfill", { outcome: report.kind });
  const total = (key: keyof StepCounts) => STEPS.reduce((sum, step) => sum + report.steps[step][key], 0);
  return structuredLog(total("failed") > 0 ? "warn" : "info", "identity.backfill", {
    outcome: "done", dry_run: report.dryRun, read: total("read"), created: total("created"), updated: total("updated"), unchanged: total("unchanged"),
    conflicts: report.conflicts, skipped: total("skipped"), cleared: total("cleared"), failed: total("failed"),
    site_senders: report.site.senders, site_telegram: report.site.telegram,
  });
}

// ── The old tables, as read ───────────────────────────────────────────────────────────────────────────────────────────────

interface LinkRow { channel: Channel; key: string; username: string | null; displayName: string | null; via: string; createdAt: Date; accountUserId: string | null }
interface PresenceRow {
  key: string; firstSeenAt: Date; lastSeenAt: Date; lastPhotoAt: Date | null; displayName: string | null; state: string;
  promptCount: number; lastPromptAt: Date | null; blockedUntil: string | null; ignoredBy: string | null;
}
interface ExistingRow {
  channel: Channel; key: string; username: string | null; via: string | null; decidedBy: string | null; decidedAt: Date | null; state: string; accountUserId: string | null;
}
type Channel = "telegram" | "whatsapp";

/** How a row of each channel came to be through a LINK (as opposed to a site assignment): only these can be "the old path deleted it". */
const LINK_VIAS: Readonly<Record<Channel, readonly string[]>> = {
  telegram: ["interview_chat", "group_chat_claim"],
  whatsapp: ["dashboard_code", "group_membership", "organizer_confirmed"],
};
const DECIDED_BY_VIA: Readonly<Record<string, DecidedBy>> = {
  interview_chat: "organizer", group_chat_claim: "self", group_membership: "self", organizer_confirmed: "organizer", dashboard_code: "self",
};
/** A row decided this recently is not cleared as "stale": its old link may have been written after this run read the old tables. */
export const STALE_GRACE_MS = 2 * 60_000;

// ── The plan: what the sources say, merged, before anything is written ───────────────────────────────────────────────────

type Op =
  | { step: Step; kind: "named"; channel: Channel; key: string; username: string; via: string; decidedBy: DecidedBy; at: Date; seenAt: Date; displayName: string | null; accountUserId: string | null; fallback?: Op }
  | { step: Step; kind: "account"; key: string; accountUserId: string; at: Date; displayName: string | null }
  | { step: Step; kind: "merge"; channel: Channel; key: string; merge: PresenceMerge }
  | { step: Step; kind: "ignore"; channel: Channel; key: string; decidedBy: "organizer" | "site"; at: Date; removedAccount?: string | null }
  | { step: Step; kind: "clear"; channel: Channel; key: string }
  | { step: Step; kind: "release"; channel: Channel; key: string; at: Date }
  /** The site un-named (or moved away from) a number it had named: the row it made follows, as the site's own Release (rank of the site, the later time wins). */
  | { step: Step; kind: "siteRelease"; channel: Channel; key: string; at: Date }
  | { step: Step; kind: "detach"; channel: Channel; key: string; username: string; via: string; decidedBy: DecidedBy; at: Date };

interface PlanInput {
  links: LinkRow[]; presence: PresenceRow[]; existing: ExistingRow[];
  roster: ReadonlyMap<string, string> | null;
  senders: SiteSender[] | null;
  telegramIds: ReadonlyArray<{ telegramId: string; username: string }> | null;
  /** Telegram senders the old tables show an organizer's Release of (a `blocked` identity prompt, blocked for ever), with when it was decided. */
  telegramReleases?: ReadonlyMap<string, Date>;
  /** The trip's removed usernames and who holds each name now (`removal.ts`); absent = none removed. */
  removal?: RemovalFacts;
  now: Date;
}
interface Plan { ops: Op[]; counts: Record<Step, StepCounts> }

const later = (...dates: Array<Date | null | undefined>): Date | null => {
  const real = dates.filter((d): d is Date => d instanceof Date);
  return real.length === 0 ? null : new Date(Math.max(...real.map((d) => d.getTime())));
};
const earlier = (...dates: Array<Date | null | undefined>): Date | null => {
  const real = dates.filter((d): d is Date => d instanceof Date);
  return real.length === 0 ? null : new Date(Math.min(...real.map((d) => d.getTime())));
};
const at = (value: string | null | undefined): Date | null => (value && !Number.isNaN(Date.parse(value)) ? new Date(value) : null);
const slot = (channel: Channel, key: string) => `${channel}\u0000${key}`;

/**
 * The merge, pure: what to write for each sender of each channel, and which senders are contested. Reads nothing and writes nothing, so every
 * rule above is testable on its own and the dry run and the real run cannot differ in what they intend.
 */
export function planBackfill(input: PlanInput): Plan {
  const counts: Record<Step, StepCounts> = { telegramLinks: zero(), whatsappLinks: zero(), presence: zero(), site: zero() };
  const ops: Op[] = [];
  const { roster, now } = input;
  const removal = input.removal ?? NO_REMOVALS;

  const link = new Map<string, LinkRow>();
  for (const row of input.links) {
    counts[row.channel === "telegram" ? "telegramLinks" : "whatsappLinks"].read += 1;
    link.set(slot(row.channel, row.key), row);
  }
  const presence = new Map<string, PresenceRow>();
  for (const row of input.presence) { counts.presence.read += 1; presence.set(row.key, row); }
  const site = new Map<string, SiteSender>();
  for (const row of input.senders ?? []) { counts.site.read += 1; site.set(row.ref, row); }
  const tgSite = new Map<string, string>();
  for (const row of input.telegramIds ?? []) { counts.site.read += 1; tgSite.set(row.telegramId, row.username); }
  const existing = new Map<string, ExistingRow>();
  for (const row of input.existing) existing.set(slot(row.channel, row.key), row);

  // A name the site gives counts only if the SITE's own active roster lists the traveller: a removed member must not come back through the site's
  // stale assignment, and with no roster (unreadable) nothing the site says is trusted.
  const rosterName = (username: string | null): string | null | undefined => (username !== null && roster?.has(username) ? roster.get(username) ?? null : undefined);

  // What the site says about a sender WHO is, if its own roster vouches for the name (the same test step 1 applies).
  const vouchedSite = (channel: Channel, key: string): string | null => {
    const name = channel === "whatsapp" ? site.get(key)?.username ?? null : tgSite.get(key) ?? null;
    return name !== null && rosterName(name) !== undefined ? name : null;
  };

  // 0. Stale rows: a row the old path no longer has a link for (the old path deleted it while the shadow was off or lost), or whose old link names
  //    NOBODY (an owner's "me" link replaced the traveller's link). Cleared FIRST, so a traveller who moved to another sender is free. Where the old
  //    side shows an organizer's RELEASE of the sender (WhatsApp: blocked for ever in the presence row; Telegram: a `blocked` identity prompt), the
  //    Release is written instead (unassigned, the organizer's decision), so a later self claim is superseded by rank, as a live Release leaves it.
  //    A row the site itself still names the same traveller for is not stale (the site is the truth for it). Then `existing` is updated to what
  //    these writes leave, so every later step (the site step included) sees ONE state: a re-run changes nothing.
  const cleared = new Set<string>();
  for (const row of [...existing.values()]) {
    if (!LINK_VIAS[row.channel].includes(row.via ?? "")) continue;
    if (row.username === null && row.accountUserId === null) continue;
    if (row.decidedAt && now.getTime() - row.decidedAt.getTime() < STALE_GRACE_MS) continue;
    const L = link.get(slot(row.channel, row.key));
    const step: Step = row.channel === "telegram" ? "telegramLinks" : "whatsappLinks";
    const meLinkOverNamedRow = L !== undefined && L.username === null && L.accountUserId !== null && row.channel === "whatsapp" && row.username !== null;
    if (L && !meLinkOverNamedRow) continue;
    if (!L && row.username !== null && vouchedSite(row.channel, row.key) === row.username) {
      // The site still names this traveller for the sender: the NAME stands (not stale, not upgraded to site rank). An ACCOUNT the old side no
      // longer has (an owner's "me" link the dashboard Removed while the switch was off) does not: it derives a role the old path does not give.
      // The account alone is dropped, through the same writer, with the row's own decision and rank.
      if (row.accountUserId !== null && row.via !== null && row.decidedBy !== null && row.decidedAt !== null) {
        ops.push({ step, kind: "detach", channel: row.channel, key: row.key, username: row.username, via: row.via, decidedBy: row.decidedBy as DecidedBy, at: row.decidedAt });
        existing.set(slot(row.channel, row.key), { ...row, accountUserId: null });
      }
      continue;
    }
    // An organizer's Release is `blocked for ever` on the old side; but "Not a member" (the ignore) and a removal write the same block, so a
    // presence row that says IGNORED is the ignore's and is never turned into a Release: the row is cleared here and step 3 writes the ignore.
    const presenceIgnored = row.channel === "whatsapp" && presence.get(row.key)?.state === "ignored";
    const releasedAt = L || presenceIgnored ? undefined
      : row.channel === "whatsapp" ? (presence.get(row.key)?.blockedUntil === "infinity" ? new Date(now.getTime() - 1) : undefined)
      : input.telegramReleases?.get(row.key);
    cleared.add(slot(row.channel, row.key));
    if (releasedAt) {
      // (The WhatsApp Release carries no time of its own; it is dated a millisecond before the run's `now`, which is LATER than any decision the site
      // dated before this run. A site assignment that is still there therefore does NOT beat it: the site step counts the sender as a conflict and
      // leaves the Release standing, whatever `assignedAt` says. A real, live Release is dated by its own writer and does lose to a later site decision.)
      ops.push({ step, kind: "release", channel: row.channel, key: row.key, at: releasedAt });
      existing.set(slot(row.channel, row.key), { ...row, username: null, via: null, decidedBy: "organizer", decidedAt: releasedAt, accountUserId: null });
    } else {
      ops.push({ step, kind: "clear", channel: row.channel, key: row.key });
      existing.set(slot(row.channel, row.key), { ...row, username: null, via: null, decidedBy: null, decidedAt: null, accountUserId: null });
    }
  }

  // 0b. THE SITE'S OWN ROW FOLLOWS THE SITE (PR 6a, boundary review F1). A row the SITE made (`site_assignment`, decided by the site) says what the
  //     site's Photo senders page said when it was copied. An organizer there who Unassigns the number, or gives it to somebody else, has decided again;
  //     the row used to stay as it was for ever (nothing un-named it), and with the read switch on the photo saver sends that name, so the site never
  //     consulted its own list again. The site's CURRENT list is the truth for a row the site made: where it names nobody, or somebody its own roster
  //     does not list (or one that was removed from the trip), the row is un-named here (the site's Release, dated now: the later decision wins); where
  //     it names another valid traveller the row is moved to them by the claim below. An unreadable roster takes nothing back (a guess, not a decision).
  //     A row that is not the site's (a link, an organizer's confirmation here, a person's own claim) is never touched by what the site says.
  //     `existing` is updated to what the release leaves, so the traveller is free for a later claim of the same run.
  const siteOwned = (row: ExistingRow): boolean =>
    row.channel === "whatsapp" && row.via === "site_assignment" && row.decidedBy === "site" && row.username !== null && row.state !== "ignored" && !cleared.has(slot(row.channel, row.key));
  const releaseSiteRow = (row: ExistingRow): void => {
    const when = new Date(Math.max(now.getTime(), (row.decidedAt?.getTime() ?? 0) + 1));
    ops.push({ step: "site", kind: "siteRelease", channel: row.channel, key: row.key, at: when });
    existing.set(slot(row.channel, row.key), { ...row, username: null, via: null, decidedBy: "site", decidedAt: when });
  };
  /**
   * A row the SITE decided and nobody has decided over since: the site's own copy (`siteOwned`) or what its release of one leaves (nameless, decided by
   * the site, no provenance, not ignored). The site's CURRENT word is the truth for it, whatever a link here says (a link is dated when it was made, which
   * is older than the release: it can never outrank the site's newer decision, and used to be the only claim made for the number).
   */
  const siteMade = (row: ExistingRow | undefined): row is ExistingRow =>
    row !== undefined && row.channel === "whatsapp" && row.decidedBy === "site" && row.state !== "ignored" && !cleared.has(slot(row.channel, row.key))
    && (row.via === "site_assignment" ? row.username !== null : row.via === null && row.username === null);
  for (const row of [...existing.values()]) {
    if (!siteOwned(row)) continue;
    const S = site.get(row.key);
    if (!S || S.ignored) continue;
    // The site still names the row's traveller. A row the PREVIOUS release copied AFTER that traveller was removed (a name handed to somebody else since)
    // is the same row as any other the site made: the name has to stand (R2-2) for the site's word to be its owner's. It is checked here as well as at
    // the claim because a row that already names the traveller is never claimed again.
    if (S.username === row.username) { if (!siteNameStands(S.username!, at(S.assignedAt), removal, row.accountUserId)) releaseSiteRow(row); continue; }
    if (S.username === null) { releaseSiteRow(row); continue; }
    if (roster === null) continue;
    if (!(rosterName(S.username) !== undefined && siteNameStands(S.username, at(S.assignedAt), removal, row.accountUserId))) releaseSiteRow(row);
  }

  // 1. Who each sender is claimed to be, from the control plane's link and from the site.
  interface Claim { channel: Channel; key: string; username: string; via: string; decidedBy: DecidedBy; at: Date; seenAt: Date; displayName: string | null; accountUserId: string | null; step: Step; fromSite: boolean }
  const claims = new Map<string, Claim>();
  const contested = new Set<string>();
  const contest = (channel: Channel, key: string, step: Step) => {
    if (!contested.has(slot(channel, key))) { contested.add(slot(channel, key)); counts[step].conflicts += 1; }
  };
  const ignoredBy = new Map<string, { by: "organizer" | "site"; at: Date; removedAccount?: string | null }>();
  const meLinks: LinkRow[] = [];

  const senderKeys: Record<Channel, Set<string>> = { telegram: new Set(), whatsapp: new Set() };
  for (const row of link.values()) senderKeys[row.channel].add(row.key);
  for (const key of presence.keys()) senderKeys.whatsapp.add(key);
  for (const key of site.keys()) senderKeys.whatsapp.add(key);
  for (const key of tgSite.keys()) senderKeys.telegram.add(key);

  for (const channel of ["telegram", "whatsapp"] as const) {
    for (const key of senderKeys[channel]) {
      const L = link.get(slot(channel, key));
      const linkStep: Step = channel === "telegram" ? "telegramLinks" : "whatsappLinks";
      const P = channel === "whatsapp" ? presence.get(key) : undefined;
      const S = channel === "whatsapp" ? site.get(key) : undefined;
      const E = existing.get(slot(channel, key));

      // Ignored (here or on the site) beats any link: the new table's rule, a known difference from the old resolver (see the module comment).
      if (channel === "whatsapp") {
        const when = later(P?.lastSeenAt, at(S?.lastSeen), at(S?.firstSeen), L?.createdAt);
        // The old path SUSPENDS a linked sender the site moved or unassigned by marking its presence ignored by the site (N2), while the site itself does
        // not ignore it. For a row the site made, that suspension is not a decision to hide the number: the site's own list names a traveller for it, and
        // that (the later word) is claimed below, the same as when no link stood. Without this a moved linked number stayed nameless for good (B3).
        const suspendedByFollow = P?.state === "ignored" && P.ignoredBy === "site" && S !== undefined && !S.ignored && S.username !== null && siteMade(E);
        if (P?.state === "ignored" && !suspendedByFollow) ignoredBy.set(key, { by: P.ignoredBy === "site" ? "site" : "organizer", at: new Date((when ?? now).getTime() + 1) });
        else if (S?.ignored) ignoredBy.set(key, { by: "site", at: new Date((when ?? now).getTime() + 1) });
        if (ignoredBy.has(key)) { if (L) counts[linkStep].skipped += 1; continue; }
      }

      const siteUsername = channel === "whatsapp" ? S?.username ?? null : tgSite.get(key) ?? null;
      const siteName = rosterName(siteUsername);
      if (siteUsername !== null && siteName === undefined) counts.site.skipped += 1; // the site names someone its roster cannot vouch for
      let siteOk = siteUsername !== null && siteName !== undefined ? siteUsername : null;
      // R2-2: a WhatsApp number the site still maps to a username that was REMOVED and has since been handed to somebody else is not that somebody's
      // number. The site's mapping stands only if it was made AFTER the removal (`assignedAt`, served since 6a; no time = not later), or the name's
      // holder is the account whose rows the removal made nameless (the same person, invited back). Telegram is not guarded here: its site mapping is
      // the CURRENT holder's own id, read from the roster row, not a number that outlives the person.
      const siteAssignedAt = channel === "whatsapp" ? at(S?.assignedAt) : null;
      if (siteOk !== null && channel === "whatsapp" && !siteNameStands(siteOk, siteAssignedAt, removal, E?.accountUserId ?? null)) {
        counts.site.skipped += 1;
        // F2: a number only the SITE knew (no link, no decided row here) leaves nothing behind for the photo route to answer from, and the site falls back to
        // its own list, which still names the removed member's username for whoever holds it now. The sender gets the same nameless organizer-decided ignored
        // row a removal leaves (dated at the removal, so a later decision on the site still lifts it), and the mirror carries it.
        if (!L && (E === undefined || (E.username === null && E.decidedBy === null && E.state !== "ignored" && E.accountUserId === null))) {
          // The removed account is kept ONLY when it can be said to own this number (`removedAccountOf`: the one removed account of the name, and the site
          // mapped the number after it joined), so that person coming back lifts it like any removal's row. A guess at whose number it is would hand the
          // number to whoever comes back first (boundary review round 2, B1).
          ignoredBy.set(key, { by: "organizer", at: removal.removedAt.get(siteOk) ?? now, removedAccount: removedAccountOf(siteOk, siteAssignedAt, removal) });
        }
        siteOk = null;
      }

      // B3: a row the SITE made, or that its release left nameless, follows the site's current valid name even when a link names a traveller here: the
      // link is dated when it was made, the site's decision is the later one (see `siteMade`). A link of a person's own (a dashboard code) is on a row the
      // site did not make, and is not touched.
      const siteSettles = L !== undefined && L.username !== null && siteOk !== null && siteMade(E) && E.username !== siteOk;
      if (L && !siteSettles) {
        if (L.username === null) {
          // The owner's own "me" link (an account, no traveller): never given a traveller by a guess, and never in conflict with a site name.
          if (channel === "whatsapp" && L.accountUserId !== null) meLinks.push(L); else counts[linkStep].skipped += 1;
          continue;
        }
        if (siteOk !== null && siteOk !== L.username) {
          // The row the site made already names what the site says: the link disagrees with the site, and the site is the later word (settled, not contested).
          if (siteMade(E) && E.username === siteOk) counts.site.unchanged += 1; else contest(channel, key, "site");
          continue;
        }
        claims.set(slot(channel, key), {
          channel, key, username: L.username, via: L.via, decidedBy: DECIDED_BY_VIA[L.via] ?? "system", at: L.createdAt, seenAt: L.createdAt,
          displayName: L.displayName, accountUserId: L.accountUserId, step: linkStep, fromSite: false,
        });
      } else if (siteOk !== null) {
        // The control plane has no link for this sender. A row that already names someone else is a disagreement; one that names the same
        // traveller already holds what the site says (and a site agreeing must not upgrade a self-claim's provenance).
        let claimAt = now;
        if (E && E.state !== "ignored" && E.username !== null) {
          if (E.username === siteOk) { counts.site.unchanged += 1; continue; }
          // The site MOVED an assignment it made itself (0b): the row follows. Any other row that names someone else is a disagreement, never merged.
          if (!(channel === "whatsapp" && E.via === "site_assignment" && E.decidedBy === "site")) { contest(channel, key, "site"); continue; }
          claimAt = new Date(Math.max(now.getTime(), (E.decidedAt?.getTime() ?? 0) + 1));
        }
        // An organizer's decision that left the sender with NO traveller (a Release, or an ignore) outranks a site assignment that carries no time:
        // the existing GET gives none, so the claim below would be stamped `now` and beat the organizer's older decision. It is a conflict, counted
        // and never merged; only a LATER organizer decision (or the site's own live follow, which has a time) changes the sender.
        // R2-1: the site now says WHEN it decided (`assignedAt`). A decision strictly later than the organizer's here is the later organizer decision
        // and wins (it is dated by the site's own time, so a re-run writes the same value); an older one, or one with no time, does not. The same
        // person returning after a removal (the row is the removal's, and its account now holds the name) is allowed too, dated by the run.
        // The site's own release left the row nameless (decided by the site): its next word is dated after that, whatever second the site stamps.
        if (E && E.state !== "ignored" && E.username === null && E.decidedBy === "site" && E.decidedAt) claimAt = new Date(Math.max(now.getTime(), E.decidedAt.getTime() + 1));
        if (E && E.username === null && E.decidedBy === "organizer") {
          const laterOnSite = siteAssignedAt !== null && E.decidedAt !== null && siteAssignedAt.getTime() > E.decidedAt.getTime();
          const returned = E.accountUserId !== null && removal.removedAt.has(siteOk) && removal.holders.get(siteOk) === E.accountUserId && E.decidedAt !== null && now.getTime() > E.decidedAt.getTime();
          if (laterOnSite) claimAt = siteAssignedAt!; else if (!returned) { contest(channel, key, "site"); continue; }
        }
        claims.set(slot(channel, key), {
          channel, key, username: siteOk, via: "site_assignment", decidedBy: "site", at: claimAt, seenAt: later(at(S?.lastSeen), at(S?.firstSeen)) ?? now,
          displayName: siteName ?? null, accountUserId: null,
          step: "site", fromSite: true,
        });
      }
    }
  }

  // 2. One traveller, one sender, per channel. A traveller claimed by two senders, or already held by a different sender's live row, is contested for
  //    every claimant: nobody is chosen.
  const byTraveller = new Map<string, Claim[]>();
  for (const claim of claims.values()) {
    const key = `${claim.channel}\u0000${claim.username}`;
    byTraveller.set(key, [...(byTraveller.get(key) ?? []), claim]);
  }
  const holders = new Map<string, string[]>();
  for (const row of existing.values()) {
    if (row.state === "ignored" || row.username === null || cleared.has(slot(row.channel, row.key))) continue;
    const key = `${row.channel}\u0000${row.username}`;
    holders.set(key, [...(holders.get(key) ?? []), row.key]);
  }
  for (const [traveller, claimants] of byTraveller) {
    const held = (holders.get(traveller) ?? []).filter((key) => !claimants.some((claim) => claim.key === key));
    if (claimants.length > 1 || held.length > 0) {
      for (const claim of claimants) { contest(claim.channel, claim.key, claim.fromSite ? "site" : claim.step); claims.delete(slot(claim.channel, claim.key)); }
    }
  }

  // 2b. A row the site made whose traveller the site MOVED, and whose new claim step 2 contested (the new traveller is held by another number, as in a
  //     swap done in one go): the old name is demonstrably not the site's any more, so it is taken back; the next round gives each number its new one.
  for (const row of [...existing.values()]) {
    if (!siteOwned(row) || claims.has(slot(row.channel, row.key))) continue;
    const S = site.get(row.key);
    if (roster !== null && S && !S.ignored && S.username !== null && S.username !== row.username) releaseSiteRow(row);
  }

  // 3. The operations, in the order they are applied: clears (above), then per sender its decision, then its presence.
  const merges: Op[] = [];
  const presenceOf = (channel: Channel, key: string, named: boolean): PresenceMerge | null => {
    const P = channel === "whatsapp" ? presence.get(key) : undefined;
    const S = channel === "whatsapp" ? site.get(key) : undefined;
    // A sender only a link (or the site's Telegram id) knows has no times of its own: the link's, or the run's.
    // (Only when nothing else says when the sender was seen: a presence row is the better record of that than the moment a link was made.)
    const known = P || S ? undefined : link.get(slot(channel, key))?.createdAt ?? (tgSite.has(key) && channel === "telegram" ? now : undefined);
    const first = earlier(P?.firstSeenAt, at(S?.firstSeen), at(S?.lastSeen), known);
    const last = later(P?.lastSeenAt, at(S?.lastSeen), at(S?.lastPhotoAt), at(S?.firstSeen), known);
    const photo = later(P?.lastPhotoAt, at(S?.lastPhotoAt));
    if (!first || !last) return null;
    return {
      firstSeenAt: first, lastSeenAt: last, lastPhotoAt: photo,
      displayName: named || ignoredBy.has(key) ? null : P?.displayName ?? null,
      left: P?.state === "left",
      promptCount: P?.promptCount ?? 0, lastPromptAt: P?.lastPromptAt ?? null, blockedUntil: P?.blockedUntil ?? null, promptsAuthoritative: P !== undefined,
    };
  };
  for (const claim of claims.values()) {
    ops.push({
      step: claim.step, kind: "named", channel: claim.channel, key: claim.key, username: claim.username, via: claim.via, decidedBy: claim.decidedBy,
      at: claim.at, seenAt: claim.seenAt, displayName: claim.displayName, accountUserId: claim.channel === "whatsapp" ? claim.accountUserId : null,
      fallback: { step: claim.step, kind: "merge", channel: claim.channel, key: claim.key, merge: presenceOf(claim.channel, claim.key, false) ?? { firstSeenAt: claim.at, lastSeenAt: claim.at } },
    });
  }
  for (const L of meLinks) ops.push({ step: "whatsappLinks", kind: "account", key: L.key, accountUserId: L.accountUserId!, at: L.createdAt, displayName: null });
  for (const channel of ["telegram", "whatsapp"] as const) {
    for (const key of senderKeys[channel]) {
      const named = claims.has(slot(channel, key)) || meLinks.some((L) => L.key === key) || (existing.get(slot(channel, key))?.username ?? null) !== null;
      const merge = presenceOf(channel, key, named);
      const ignored = ignoredBy.get(key);
      const hasPresenceSource = channel === "whatsapp" && presence.has(key);
      // The undecided or contested sender is made (or its times are widened); a linked one is widened only when presence or the site has more to say.
      const needed = merge && (hasPresenceSource || (channel === "whatsapp" && site.has(key)) || contested.has(slot(channel, key)) || ignored);
      if (merge && needed) merges.push({ step: hasPresenceSource ? "presence" : "site", kind: "merge", channel, key, merge });
      if (ignored) merges.push({ step: hasPresenceSource ? "presence" : "site", kind: "ignore", channel, key, decidedBy: ignored.by, at: ignored.at, ...(ignored.removedAccount ? { removedAccount: ignored.removedAccount } : {}) });
    }
  }
  ops.push(...merges);
  return { ops, counts };
}

// ── The transaction facade: the writers' own transactions become savepoints of ours ────────────────────────────────────

/**
 * A pool-shaped view of ONE connection, so the writers (which open their own `BEGIN ... COMMIT` on `db.connect()` and take the trip lock) run
 * inside the transaction this backfill already holds: their BEGIN is a SAVEPOINT, their COMMIT releases it, their ROLLBACK rolls back to it.
 * The advisory lock is per session and re-entrant, so the lock they take is the one we hold. Nothing here commits: the caller does, or does not.
 */
export function savepointPool(client: Pick<pg.PoolClient, "query">): Pool {
  const stack: string[] = [];
  let next = 0;
  const query = ((text: unknown, params?: unknown) => {
    const sql = typeof text === "string" ? text.trim().toUpperCase() : "";
    if (sql === "BEGIN") { const name = `idn_sp_${++next}`; stack.push(name); return client.query(`SAVEPOINT ${name}`); }
    if (sql === "COMMIT") { const name = stack.pop(); return name ? client.query(`RELEASE SAVEPOINT ${name}`) : Promise.resolve({ rows: [], rowCount: 0 }); }
    if (sql === "ROLLBACK") {
      const name = stack.pop();
      return name ? client.query(`ROLLBACK TO SAVEPOINT ${name}`).then(() => client.query(`RELEASE SAVEPOINT ${name}`)) : Promise.resolve({ rows: [], rowCount: 0 });
    }
    return (client.query as (a: unknown, b?: unknown) => Promise<unknown>)(text, params);
  }) as unknown as pg.Pool["query"];
  const wrapped = { query, release: () => undefined } as unknown as pg.PoolClient;
  return { query, connect: async () => wrapped } as unknown as Pool;
}

// ── The run ───────────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface BackfillOptions {
  /** Default true: nothing is written. */
  dryRun?: boolean;
  /** Absent: step 4 is a no-op, said in the report (`no_reader`). */
  siteReader?: SiteReader | null | undefined;
  now?: Date;
  log?: (line: string) => void;
}

const status = (read: { kind: string } | null): SiteStatus =>
  read === null ? "unreachable" : read.kind === "ok" ? "ok" : read.kind === "unavailable" ? "unavailable" : read.kind === "feature_off" ? "feature_off" : "unreachable";

/**
 * Backfills `trip_identities` for one trip from the old tables and the site. Never throws for a site that cannot be read or an operation that
 * fails (counted, reported); a database failure of the transaction itself (the lock timeout, a lost connection) propagates, and nothing was written.
 */
export async function backfillTripIdentities(db: Pool, tripId: string, options: BackfillOptions = {}): Promise<BackfillReport> {
  const dryRun = options.dryRun !== false;
  const now = options.now ?? new Date();
  if (typeof tripId !== "string" || tripId.length === 0 || tripId.length > 200) return { kind: "unknown_trip", dryRun };

  // With the switch off nothing here touches the new table or takes the trip's identity lock, a dry run included: an operator's preview of an off
  // trip must never make the old path's `removeMember` (which takes that lock) wait. Switch it on first; the dry run is then the real run's rehearsal.
  if (((await db.query("SELECT 1 FROM control_plane.trips WHERE id = $1", [tripId])).rowCount ?? 0) === 0) return { kind: "unknown_trip", dryRun };
  const switchOn = await featureEnabled(db, tripId, SINGLE_IDENTITY_SWITCH, options.log);
  if (!switchOn) return { kind: "disabled", dryRun };

  // The site first, with no lock and no transaction held (a slow site must never hold the trip's identity lock).
  const reader = options.siteReader ?? null;
  const safely = async <T>(read: () => Promise<T>): Promise<T | null> => { try { return await read(); } catch { return null; } };
  const rosterRead = reader ? await safely(() => reader.roster(tripId)) : null;
  // The site is never asked for what its own switch has off (as the presence sweep never asks an off trip): the senders route answers 409 otherwise.
  const linkOn = reader ? await featureEnabled(db, tripId, IDENTITY_LINK_SWITCH, options.log).catch(() => false) : false;
  const sendersRead = reader
    ? (linkOn ? (await safely(() => reader.senders(tripId))) ?? ({ kind: "unreachable" } as SiteSenderRead) : ({ kind: "feature_off" } as SiteSenderRead))
    : null;
  const telegramAnswer = reader ? await safely(() => reader.telegramIds(tripId)) : null;
  const telegramRead = telegramAnswer === "feature_off" ? null : telegramAnswer;
  const siteStatus = {
    roster: reader ? (rosterRead ? "ok" : "unreachable") : "no_reader",
    senders: reader ? status(sendersRead) : "no_reader",
    telegram: reader ? (telegramAnswer === "feature_off" ? "feature_off" : telegramRead ? "ok" : "unreachable") : "no_reader",
  } as const satisfies Record<string, SiteStatus>;
  const roster = rosterRead ? new Map(rosterRead.map((person) => [person.username, person.name])) : null;
  // What the site says about WHO a sender is needs the roster to vouch for it (see `planBackfill`); its times and ignores do not.
  const senders = sendersRead && sendersRead.kind === "ok" ? sendersRead.senders : null;

  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await setTimeouts(client);
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [identityLockKey(tripId)]);
    const trip = await client.query("SELECT 1 FROM control_plane.trips WHERE id = $1", [tripId]);
    if ((trip.rowCount ?? 0) === 0) { await client.query("ROLLBACK"); return { kind: "unknown_trip", dryRun }; }

    const linkRows = await client.query<{ platform: string; sender: string; participant_username: string | null; display_name: string | null; verified_via: string; created_at: Date; account_user_id: string | null }>(
      `SELECT platform, telegram_user_id AS sender, participant_username, display_name, verified_via, created_at, account_user_id
         FROM control_plane.trip_person_links WHERE trip_id = $1 ORDER BY created_at, id`,
      [tripId],
    );
    const presenceRows = await client.query<{ sender_id: string; first_seen_at: Date; last_seen_at: Date; last_photo_at: Date | null; display_name: string | null; state: string; prompt_count: number; last_prompt_at: Date | null; blocked_until: string | null; ignored_by: string | null }>(
      `SELECT sender_id, first_seen_at, last_seen_at, last_photo_at, display_name, state, prompt_count, last_prompt_at, blocked_until::text AS blocked_until, ignored_by
         FROM control_plane.whatsapp_chat_presence WHERE trip_id = $1`,
      [tripId],
    );
    const existingRows = await client.query<{ channel: Channel; sender_key: string; participant_username: string | null; verified_via: string | null; decided_by: string | null; decided_at: Date | null; state: string; account_user_id: string | null }>(
      `SELECT channel, sender_key, participant_username, verified_via, decided_by, decided_at, state, account_user_id
         FROM control_plane.trip_identities WHERE trip_id = $1 AND channel IN ('telegram', 'whatsapp')`,
      [tripId],
    );

    // The removed names (and who holds each now) for the site's WhatsApp names: read under the lock, so a removal is either in it or waits for this run.
    // (The Telegram names too: a Telegram sender's row is the removal's as well, and the same person coming back is told from somebody else by the same facts.)
    const removal = await readRemovalFacts(client, tripId, [...(senders ?? []).map((sender) => sender.username), ...(telegramRead ?? []).map((person) => person.username)].filter((name): name is string => name !== null));

    // An organizer's Release of a Telegram sender is a `blocked` prompt (blocked for ever); its decision time is the Release's.
    const releaseRows = await client.query<{ telegram_user_id: string; decided_at: Date | null }>(
      `SELECT telegram_user_id, max(COALESCE(decided_at, created_at)) AS decided_at FROM control_plane.telegram_identity_prompts
        WHERE trip_id = $1 AND state = 'blocked' AND blocked_until = 'infinity' GROUP BY telegram_user_id`,
      [tripId],
    );
    const plan = planBackfill({
      now, roster, senders, removal,
      telegramReleases: new Map(releaseRows.rows.filter((row) => row.decided_at instanceof Date).map((row) => [row.telegram_user_id, row.decided_at as Date])),
      telegramIds: telegramRead,
      links: linkRows.rows.filter((row) => row.platform === "telegram" || row.platform === "whatsapp").map((row) => ({
        channel: row.platform as Channel, key: row.sender, username: row.participant_username, displayName: row.display_name,
        via: row.verified_via, createdAt: row.created_at, accountUserId: row.account_user_id,
      })),
      presence: presenceRows.rows.map((row) => ({
        key: row.sender_id, firstSeenAt: row.first_seen_at, lastSeenAt: row.last_seen_at, lastPhotoAt: row.last_photo_at, displayName: row.display_name,
        state: row.state, promptCount: row.prompt_count, lastPromptAt: row.last_prompt_at, blockedUntil: row.blocked_until, ignoredBy: row.ignored_by,
      })),
      existing: existingRows.rows.map((row) => ({
        channel: row.channel, key: row.sender_key, username: row.participant_username, via: row.verified_via, decidedBy: row.decided_by,
        decidedAt: row.decided_at, state: row.state, accountUserId: row.account_user_id,
      })),
    });

    const inner = savepointPool(client);
    // The switch was on at the start of the run; a dry run's writers do not re-check it (the cached read could flip mid-run and make the counts differ).
    const writeOptions: WriteOptions = { ...(options.log ? { log: options.log } : {}), ...(dryRun ? { switchOn: async () => true } : {}) };
    const counts = plan.counts;
    const tally = (step: Step, outcome: WriteOutcome, countsAsClear = false): void => {
      const c = counts[step];
      if (outcome.kind === "written") { if (countsAsClear) c.cleared += 1; else if (outcome.created) c.created += 1; else c.updated += 1; }
      else if (outcome.kind === "unchanged") c.unchanged += 1;
      else if (outcome.kind === "taken") c.conflicts += 1;
      else c.skipped += 1; // disabled, rejected, superseded
    };
    const run = async (op: Op): Promise<WriteOutcome> => {
      switch (op.kind) {
        case "named":
          return setIdentity(inner, tripId, op.channel, op.key, {
            username: op.username, decidedBy: op.decidedBy, verifiedVia: op.via, at: op.at, seenAt: op.seenAt, displayName: op.displayName,
            ...(op.channel === "whatsapp" ? { accountUserId: op.accountUserId } : {}),
          }, writeOptions);
        case "account": return setAccountLink(inner, tripId, op.key, { accountUserId: op.accountUserId, at: op.at, displayName: op.displayName }, writeOptions);
        case "merge": return mergePresence(inner, tripId, op.channel, op.key, op.merge, writeOptions);
        case "ignore": return ignoreSender(inner, tripId, op.channel, op.key, { decidedBy: op.decidedBy, at: op.at, ...(op.removedAccount ? { removedAccount: op.removedAccount } : {}) }, writeOptions);
        case "clear": return clearLink(inner, tripId, op.channel, op.key, writeOptions);
        // The row's own name, via, decision and time with NO account: the writer's equal-username branch then changes the account alone.
        case "detach": return setIdentity(inner, tripId, op.channel, op.key, { username: op.username, decidedBy: op.decidedBy, verifiedVia: op.via, at: op.at, accountUserId: null }, writeOptions);
        case "release": return setIdentity(inner, tripId, op.channel, op.key, { username: null, decidedBy: "organizer", at: op.at, ...(op.channel === "whatsapp" ? { accountUserId: null } : {}) }, writeOptions);
        case "siteRelease": return setIdentity(inner, tripId, op.channel, op.key, { username: null, decidedBy: "site", at: op.at }, writeOptions);
      }
    };
    for (const op of plan.ops) {
      await client.query("SAVEPOINT idn_op");
      try {
        let outcome = await run(op);
        // The traveller is held by another sender's live row after all (a race the plan could not see): a conflict, and this sender is made undecided.
        if (op.kind === "named" && outcome.kind === "taken" && op.fallback) {
          tally(op.step, outcome);
          outcome = await run(op.fallback);
          tally(op.fallback.step, outcome);
        } else tally(op.step, outcome, op.kind === "clear" || op.kind === "release" || op.kind === "siteRelease");
        await client.query("RELEASE SAVEPOINT idn_op");
      } catch (error) {
        await client.query("ROLLBACK TO SAVEPOINT idn_op").catch(() => undefined);
        await client.query("RELEASE SAVEPOINT idn_op").catch(() => undefined);
        counts[op.step].failed += 1;
        options.log?.(structuredLog("warn", "identity.backfill_op_failed", { op: op.kind, safe_error_code: errorCode(error) }));
      }
    }
    await client.query(dryRun ? "ROLLBACK" : "COMMIT");
    const total = STEPS.reduce((sum, step) => sum + counts[step].conflicts, 0);
    return { kind: "done", dryRun, switchOn, steps: counts, site: siteStatus, conflicts: total };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

const errorCode = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
  return error instanceof Error && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : "UNKNOWN";
};
