/**
 * A WHATSAPP SENDER IS A TRAVELLER: THE ONE WRITER, THE ORGANIZER'S "WHO IS WHO" LIST, AND RELEASE
 * (docs/specs/sprint-9/x-whatsapp-identity-link.md, Behaviours 3 to 5; migration 20261206140000).
 *
 * THE RULE THE WHOLE FEATURE KEEPS (D1). A link is written only after the sender's OWN numbered reply from their own account, or an
 * ORGANIZER's confirmation. A name that matches, a photo, a message: none of them writes one. A name only chooses what to SUGGEST.
 *
 * ONE WRITER (`claimWhatsAppTraveller`), for the sender's own reply, an organizer's confirm and "Confirm all" alike. It follows the order
 * `claimTraveller` (relay/telegram-identity.ts) established and the boundary review of that one hardened: the site first (the same function
 * the organizer's Photo senders page runs), the control plane second in one transaction, and the site write UNDONE if the second fails,
 * but only when THIS call wrote it (a site that said `unchanged` already held an earlier organizer's assignment, and clearing it would
 * undo a decision a person made). The claim is idempotent per (trip, sender, traveller).
 *
 * WHY THIS IS NOT YET THE TELEGRAM WRITER (spec D7, recorded as a decision in the handover). `claimTraveller` is hardwired to Telegram: its
 * platform, its `group_chat_claim`, its prompts table and `setTelegramId`. Making it platform-neutral would rewrite a boundary-reviewed
 * writer inside a WhatsApp PR. This module is the second writer behind the same shape; extracting the shared core is a follow-up that
 * can be done with both suites green. It does reuse `fold`, `matchTyped` and `Traveller` from there.
 *
 * WHAT NEVER LEAVES (AC-16, AC-23): a `wa_` id, a digest, a number, a chat id. A row on the organizer's list is an opaque `wip_` id; a
 * link on the Release list is an opaque `tpl_` id. The display name WhatsApp gave is shown as text and never acted on.
 */
import { randomBytes } from "node:crypto";
import type pg from "pg";
import { WHATSAPP_IDENTITY_NOTICE_TYPE } from "../../identity-link-notice.js";
import { identityShadow } from "../../identity/shadow.js";
import { fetchTripRoster, type RosterPerson } from "../../people.js";
import { structuredLog } from "../../redaction.js";
import { fold, matchTyped, organizerChats, type Traveller } from "../telegram-identity.js";
import { presenceRowId } from "./presence.js";

export { fold, matchTyped, type Traveller };
export const GROUP_MEMBERSHIP = "group_membership";
export const ORGANIZER_CONFIRMED = "organizer_confirmed";
export type ClaimVia = typeof GROUP_MEMBERSHIP | typeof ORGANIZER_CONFIRMED;
const IDENTITY_VIAS = [GROUP_MEMBERSHIP, ORGANIZER_CONFIRMED];

const SENDER_ID = /^wa_[0-9a-f]{32}$/;
const ROW_ID = /^wip_[0-9a-f]{32}$/;
const LINK_ID = /^tpl_[0-9a-f]{32}$/;
const opaque = (prefix: string) => `${prefix}_${randomBytes(16).toString("hex")}`;
const isUniqueViolation = (error: unknown) => (error as { code?: string } | null)?.code === "23505";

// ── The site, through the runtime gateway ───────────────────────────────────────────────────────────────────────────────────────

export interface SiteSender {
  ref: string;
  name: string | null;
  firstSeen: string | null;
  lastSeen: string | null;
  lastPhotoAt: string | null;
  photoCount: number;
  username: string | null;
  ignored: boolean;
  /**
   * When an organizer last decided this sender on the site (assigned, released, or marked "not a member"), an ISO instant. Null: nobody decided about
   * it, or the site is from before it served the field (single-message-identity PR 6a, R2-1). Absent on a value built by a test: read as null.
   * A later decision beats an older record of ours, and an older one does not (`identity/site-follow.ts`, `identity/backfill.ts`); with no time the
   * old rule stands (the organizer's Release here is the later decision).
   */
  assignedAt?: string | null;
}

/** What the site said to an assign or an unassign of a WhatsApp sender. Never carries a number or an id. */
export type SiteSenderWrite =
  /** `unchanged`: the site already held exactly this assignment, so THIS call wrote nothing and must undo nothing. */
  | { kind: "ok"; unchanged?: true; recredited: number }
  /** The traveller already has a number, or the sender already names another traveller: nobody is written. */
  | { kind: "taken" }
  /** The trip's site has the routes but the switch is not on there (it reads it at boot). */
  | { kind: "feature_off" }
  /** The site's organizer marked this sender "not a member" (409 `sender_ignored`): a claim never overrides that. */
  | { kind: "ignored" }
  | { kind: "refused" }
  /** An older site or gateway has no such route (404): the feature shows presence only there (AC-22). */
  | { kind: "unavailable" }
  /** A network failure, a timeout, a 5xx: the write may or may not have happened. */
  | { kind: "unreachable"; reason: string };

export type SiteSenderRead = { kind: "ok"; senders: SiteSender[] } | { kind: "unavailable" } | { kind: "feature_off" } | { kind: "unreachable" };

export interface SenderSite {
  roster(tripId: string): Promise<RosterPerson[] | null>;
  senders(tripId: string): Promise<SiteSenderRead>;
  assign(tripId: string, ref: string, username: string): Promise<SiteSenderWrite>;
  unassign(tripId: string, ref: string, username: string): Promise<SiteSenderWrite & { cleared?: boolean; returned?: number }>;
}

const SITE_TIMEOUT_MS = 8_000;
const ANSWER_MAX_BYTES = 512 * 1024;

/** The production site port: the people.ts roster read and three gateway routes, all on the exchange key. */
export function httpSenderSite(deps: { runtimeOrigin: string; runtimeExchangeKey: string; log?: (line: string) => void; fetchImpl?: typeof fetch }): SenderSite {
  const doFetch = deps.fetchImpl ?? fetch;
  const call = async (method: "GET" | "PUT" | "DELETE", tripId: string, route: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> } | { unreachable: string }> => {
    try {
      const response = await doFetch(`${deps.runtimeOrigin}/internal/t/${encodeURIComponent(tripId)}/${route}`, {
        method, redirect: "manual", signal: AbortSignal.timeout(SITE_TIMEOUT_MS),
        headers: { "x-api-key": deps.runtimeExchangeKey, accept: "application/json", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      if (response.status >= 300 && response.status < 400) { await response.body?.cancel().catch(() => {}); return { status: 502, json: { error: "UPSTREAM_REDIRECT" } }; }
      const declared = Number(response.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > ANSWER_MAX_BYTES) { await response.body?.cancel().catch(() => {}); return { status: 502, json: {} }; }
      const text = (await response.text()).slice(0, ANSWER_MAX_BYTES);
      let json: unknown = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = null; }
      return { status: response.status, json: json && typeof json === "object" && !Array.isArray(json) ? json as Record<string, unknown> : {} };
    } catch (error) {
      return { unreachable: error instanceof Error && error.name === "TimeoutError" ? "TIMEOUT" : "NETWORK" };
    }
  };
  const write = (answer: Awaited<ReturnType<typeof call>>): SiteSenderWrite & { cleared?: boolean; returned?: number } => {
    if ("unreachable" in answer) return { kind: "unreachable", reason: answer.unreachable };
    const body = answer.json;
    if (answer.status === 200 && body.ok === true) {
      return {
        kind: "ok", recredited: typeof body.recredited === "number" ? body.recredited : 0,
        ...(body.unchanged === true ? { unchanged: true as const } : {}),
        ...(typeof body.cleared === "boolean" ? { cleared: body.cleared } : {}),
        ...(typeof body.returned === "number" ? { returned: body.returned } : {}),
      };
    }
    if (answer.status === 404) return { kind: "unavailable" };
    if (answer.status === 409 && (body.error === "already_linked" || body.error === "sender_taken")) return { kind: "taken" };
    if (answer.status === 409 && body.error === "feature_off") return { kind: "feature_off" };
    if (answer.status === 409 && body.error === "sender_ignored") return { kind: "ignored" };
    if (answer.status === 409 || answer.status === 403 || answer.status === 400) return { kind: "refused" };
    return { kind: "unreachable", reason: `HTTP_${answer.status}` };
  };
  return {
    roster: (tripId) => fetchTripRoster({ runtimeOrigin: deps.runtimeOrigin, runtimeExchangeKey: deps.runtimeExchangeKey, ...(deps.log ? { emailAuthLog: deps.log } : {}) }, tripId),
    async senders(tripId) {
      const answer = await call("GET", tripId, "whatsapp-senders");
      if ("unreachable" in answer) return { kind: "unreachable" };
      if (answer.status === 404) return { kind: "unavailable" };
      if (answer.status === 409 && answer.json.error === "feature_off") return { kind: "feature_off" };
      const rows = answer.status === 200 && Array.isArray(answer.json.senders) ? answer.json.senders : null;
      if (!rows) return { kind: "unreachable" };
      const senders: SiteSender[] = [];
      for (const row of rows as Array<Record<string, unknown>>) {
        // Re-checked here as the gateway checks it: this process trusts neither. A row that is not the closed shape is dropped, never half-read.
        if (typeof row?.ref !== "string" || !SENDER_ID.test(row.ref)) continue;
        const at = (value: unknown) => (typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : null);
        senders.push({
          ref: row.ref,
          name: typeof row.name === "string" && row.name.trim() ? row.name.trim().slice(0, 80) : null,
          firstSeen: at(row.firstSeen), lastSeen: at(row.lastSeen), lastPhotoAt: at(row.lastPhotoAt),
          photoCount: typeof row.photoCount === "number" && row.photoCount >= 0 ? Math.floor(row.photoCount) : 0,
          username: typeof row.username === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(row.username) ? row.username : null,
          ignored: row.ignored === true,
          assignedAt: at(row.assignedAt),
        });
      }
      return { kind: "ok", senders };
    },
    async assign(tripId, ref, username) { return write(await call("PUT", tripId, `whatsapp-senders/${ref}`, { username })); },
    async unassign(tripId, ref, username) { return write(await call("DELETE", tripId, `whatsapp-senders/${ref}`, { username })); },
  };
}

// ── Names, and the suggestion ───────────────────────────────────────────────────────────────────────────────────────────────

export type SuggestionBasis = "site_assignment" | "exact_name" | "first_name";
export interface Suggestion { username: string; basis: SuggestionBasis }

const firstToken = (value: string) => fold(value).split(" ")[0] ?? "";

/**
 * The suggestion for one sender (Direction from Dror, D1): AT MOST ONE, with the basis shown to the organizer, and NEVER applied.
 *   1. `site_assignment`: an organizer already assigned this sender on the site (a decision a person made, only copied here);
 *   2. `exact_name`: the display name equals EXACTLY ONE traveller's `name` or `name_en` (NFKC, trim, collapsed spaces, case folded);
 *   3. `first_name`: the display name's first word equals exactly one traveller's first word (weak: labelled "similar", pre-selects the
 *      picker, and is never part of "Confirm all").
 * Staged: the first stage that matches anyone decides, so two exact matches give NO suggestion rather than a weaker one.
 */
export function suggestTraveller(displayName: string | null, siteUsername: string | null, candidates: Traveller[]): Suggestion | null {
  if (siteUsername && candidates.some((c) => c.username === siteUsername)) return { username: siteUsername, basis: "site_assignment" };
  const wanted = displayName ? fold(displayName) : "";
  if (!wanted) return null;
  const exact = [...new Set(candidates.filter((c) => fold(c.name) === wanted || (c.nameEn !== null && fold(c.nameEn) === wanted)).map((c) => c.username))];
  if (exact.length > 0) return exact.length === 1 ? { username: exact[0]!, basis: "exact_name" } : null;
  const first = firstToken(wanted);
  if (!first) return null;
  const similar = [...new Set(candidates.filter((c) => firstToken(c.name) === first || (c.nameEn !== null && firstToken(c.nameEn) === first)).map((c) => c.username))];
  return similar.length === 1 ? { username: similar[0]!, basis: "first_name" } : null;
}

/**
 * What the site's photo-sender records say about WHO IS DECIDED (F1, F2): `held` are travellers an organizer assigned to some sender there
 * (one member, one number: offering them only leads to a refusal), `ignored` are senders an organizer marked "not a member". The site's
 * "not a member" WINS over everything here: such a sender is never prompted, never claims, and is hidden on the list.
 * `read` is the port's answer; anything but `ok` yields `null` (the caller decides how to fail).
 */
export function siteDecisions(read: SiteSenderRead): { held: Set<string>; ignored: Set<string> } | null {
  if (read.kind !== "ok") return null;
  return {
    held: new Set(read.senders.filter((s) => s.username && !s.ignored).map((s) => s.username!)),
    ignored: new Set(read.senders.filter((s) => s.ignored).map((s) => s.ref)),
  };
}

/**
 * THE SITE'S DECISION ABOUT A SENDER, COPIED HERE (R1, R2, R3 of the PR #841 re-review; N2, N3 of the PR #850 one). The site's organizer
 * decides on the Photo senders page; the control plane has no way to be told, so it reads (the list, the prompt, the sweep) and follows.
 * Three moves, all on a presence row (the third makes one for a linked sender that has none):
 *
 *   `markSiteIgnored`  the row becomes `ignored`, its name is erased, no prompt for ever, and `ignored_by = 'site'` (unless an organizer here had
 *                      already ignored it: that origin is kept). For a sender who is LINKED this is what SUSPENDS the link: `resolveWhatsAppPerson`
 *                      returns nobody for an identity link whose sender is `ignored`, so the companion, the gate and the photo saver treat the
 *                      sender as nobody. The link row is NOT deleted (it is the organizer's to Release) and the site's assignment is not touched.
 *   `suspendIfSiteDisagrees` (N2) the page's Unassign, or a move to ANOTHER traveller, is the same decision about a linked sender: the site no
 *                      longer says "this sender is this traveller". The link is suspended through the same state, and revives by the same rule below.
 *   `restoreFromSite`  the row becomes `seen` again, but ONLY when the site's own record says so:
 *                        - an UNLINKED sender, and the row was ignored BY THE SITE (`ignored_by = 'site'`): the site restoring follows through. A row an
 *                          organizer hid here (or one from before the column, NULL) stays hidden whatever the site says;
 *                        - a sender with an IDENTITY LINK (made here, no account), and the site now names the SAME traveller as the link: the link
 *                          is live again. A site restore to a DIFFERENT traveller (or to none) leaves it suspended, because the two stores would
 *                          disagree about who this is: the organizer Releases the link (which works on a suspended link) and links again.
 *
 * FOLLOWING THE SITE NEVER WRITES `blocked_until` (N3). `state = 'ignored'` alone keeps a sender from every prompt, claim and purge, so a block
 * that was there before (Release's permanent one, a 7-day "none of these") is left exactly as it was and is still there when the sender is
 * restored. It used to be overwritten with 'infinity' on the way in and with NULL on the way out, which lost it.
 */
export async function markSiteIgnored(db: Pick<pg.Pool, "query">, tripId: string, senderId: string): Promise<void> {
  await db.query(
    `UPDATE control_plane.whatsapp_chat_presence
        SET ignored_by = CASE WHEN state = 'ignored' THEN ignored_by ELSE 'site' END,
            state = 'ignored', display_name = NULL, last_prompt_at = NULL
      WHERE trip_id = $1 AND sender_id = $2`,
    [tripId, senderId],
  );
  // The same decision for the new identity record (single_identity; background, off with the switch). `db` is a pool at every caller.
  if ("connect" in db) identityShadow(db as pg.Pool).ignore(tripId, "whatsapp", senderId, "site");
}

const IDENTITY_LINK_OF_ROW = `l.trip_id = p.trip_id AND l.platform = 'whatsapp' AND l.telegram_user_id = p.sender_id AND l.verified_via = ANY($4::text[]) AND l.account_user_id IS NULL`;

export async function restoreFromSite(db: Pick<pg.Pool, "query">, tripId: string, senderId: string, siteUsername: string | null): Promise<boolean> {
  const result = await db.query(
    `UPDATE control_plane.whatsapp_chat_presence p
        SET state = 'seen', ignored_by = NULL
      WHERE p.trip_id = $1 AND p.sender_id = $2 AND p.state = 'ignored'
        AND CASE WHEN EXISTS (SELECT 1 FROM control_plane.trip_person_links l WHERE ${IDENTITY_LINK_OF_ROW})
                 THEN EXISTS (SELECT 1 FROM control_plane.trip_person_links l WHERE ${IDENTITY_LINK_OF_ROW} AND l.participant_username = $3::text)
                 ELSE p.ignored_by = 'site' END`,
    [tripId, senderId, siteUsername, IDENTITY_VIAS],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * N2. A sender with an identity link (made here, no account) whom the site's page now leaves with NO traveller, or with ANOTHER one, is
 * suspended like one the site ignored. Returns whether it suspended. A sender with no such link, or whose site traveller IS the link's, is
 * not touched; neither is one that is already `ignored`. Writes the row for a linked sender that has none (a link always made one, so this
 * is only the safe reading of a row lost to a manual clean-up); nothing is ever deleted.
 */
export async function suspendIfSiteDisagrees(db: Pick<pg.Pool, "query">, tripId: string, senderId: string, siteUsername: string | null, at: Date = new Date()): Promise<boolean> {
  const result = await db.query(
    `INSERT INTO control_plane.whatsapp_chat_presence (id, trip_id, sender_id, first_seen_at, last_seen_at, state, ignored_by)
     SELECT $1, $2, $3, $4, $4, 'ignored', 'site'
      WHERE EXISTS (SELECT 1 FROM control_plane.trip_person_links l
                     WHERE l.trip_id = $2 AND l.platform = 'whatsapp' AND l.telegram_user_id = $3 AND l.verified_via = ANY($6::text[])
                       AND l.account_user_id IS NULL AND l.participant_username IS DISTINCT FROM $5::text)
     ON CONFLICT (trip_id, sender_id) DO UPDATE SET ignored_by = 'site', state = 'ignored', display_name = NULL, last_prompt_at = NULL
        WHERE whatsapp_chat_presence.state <> 'ignored'`,
    [presenceRowId(), tripId, senderId, at, siteUsername, IDENTITY_VIAS],
  );
  return (result.rowCount ?? 0) > 0;
}

/** What the site says about one sender it does NOT hide, brought into this database: a suspension for a linked sender it moved or unassigned, else a restore. True when a row changed. */
export async function followSiteAssignment(db: Pick<pg.Pool, "query">, tripId: string, senderId: string, siteUsername: string | null): Promise<boolean> {
  return (await suspendIfSiteDisagrees(db, tripId, senderId, siteUsername)) || (await restoreFromSite(db, tripId, senderId, siteUsername));
}

/**
 * Brings the presence rows this database ALREADY HAS into line with what the site's senders say (the sweep, and the prompt's answer path):
 * ignored on the site, then ignored here; moved or unassigned on the site, then a linked sender is suspended here; restored on the site, then
 * restored here (by the rules above). Writes nothing for an unlinked sender with no row, nothing to the site, and never reads a number (the port
 * never carries one). A read that is not `ok` changes NOTHING, in either direction. Returns how many rows changed.
 */
export async function syncSiteDecisions(db: pg.Pool, read: SiteSenderRead, tripId: string): Promise<number> {
  if (read.kind !== "ok") return 0;
  let changed = 0;
  for (const sender of read.senders) {
    identityShadow(db).siteSender(tripId, sender);
    if (sender.ignored) {
      const result = await db.query(
        `UPDATE control_plane.whatsapp_chat_presence
            SET ignored_by = CASE WHEN state = 'ignored' THEN ignored_by ELSE 'site' END,
                state = 'ignored', display_name = NULL, last_prompt_at = NULL
          WHERE trip_id = $1 AND sender_id = $2 AND state <> 'ignored'`,
        [tripId, sender.ref],
      );
      changed += result.rowCount ?? 0;
    } else if (await followSiteAssignment(db, tripId, sender.ref, sender.username)) changed += 1;
  }
  return changed;
}

/** Who may be offered: roster minus anyone who already holds a WhatsApp link in the control plane. Organizers are filtered by the caller (D5). */
export async function unlinkedTravellers(db: pg.Pool, tripId: string, roster: RosterPerson[]): Promise<Array<Traveller & { role: "organizer" | "member" }>> {
  const linked = await db.query<{ participant_username: string }>(
    "SELECT participant_username FROM control_plane.trip_person_links WHERE trip_id = $1 AND platform = 'whatsapp' AND participant_username IS NOT NULL",
    [tripId],
  );
  const taken = new Set(linked.rows.map((row) => row.participant_username));
  return roster.filter((person) => !taken.has(person.username)).map((person) => ({ username: person.username, name: person.name, nameEn: person.nameEn ?? null, role: person.role }));
}

// ── The one writer ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface ClaimDeps {
  db: pg.Pool;
  site: SenderSite;
  log?: (line: string) => void;
}

export type ClaimResult =
  /** `already`: this exact claim was made before or by a concurrent call; this call wrote and undid nothing. `previousName`: the display name the presence row held (erased by this call), for the organizer's notice. */
  | { ok: true; linkId: string; travellerName: string; previousName: string | null; already?: true }
  | { ok: false; reason: "taken" | "refused" | "ignored" | "not_found" | "roster_unavailable" | "site_not_ready" | "site_unavailable" | "site_unreachable" | "failed" };

/**
 * Writes "this sender is this traveller on this trip" in BOTH stores, in the order that fails safe. The ONLY code that does it.
 * `selfClaim` is the sender's own reply: the traveller must be a `member` on a roster read NOW (the site's PUT serves self-claim and
 * organizer confirm alike and cannot tell them apart, so this is where "an organizer is never offered or accepted" is enforced, and it
 * fails closed: no roster, no claim). An organizer's confirmation may link any traveller on the roster: the link carries no account, so
 * the role derived from it is always `participant` (D5).
 */
export async function claimWhatsAppTraveller(
  deps: ClaimDeps,
  input: { tripId: string; senderId: string; username: string; via: ClaimVia; selfClaim: boolean; now?: Date },
): Promise<ClaimResult> {
  const { db, site } = deps;
  const log = deps.log ?? (() => {});
  const at = input.now ?? new Date();
  if (!SENDER_ID.test(input.senderId)) return { ok: false, reason: "refused" };

  const roster = await site.roster(input.tripId);
  if (!roster) return { ok: false, reason: "roster_unavailable" };
  const person = roster.find((candidate) => candidate.username === input.username);
  if (!person) return { ok: false, reason: "not_found" };
  if (input.selfClaim && person.role !== "member") return { ok: false, reason: "refused" };

  // The site's "not a member" wins (F1): a sender an organizer marked there is never claimed, by themselves or by a confirm. The control
  // plane's own "ignored" is checked for a self-claim too. A site that cannot be read fails closed; one without the routes (404) or with
  // the switch off reaches the assign below, which refuses it for its own reason.
  const decided = await site.senders(input.tripId);
  if (decided.kind === "unreachable") return { ok: false, reason: "site_unreachable" };
  if (decided.kind === "ok" && decided.senders.some((sender) => sender.ref === input.senderId && sender.ignored)) return { ok: false, reason: "ignored" };
  if (input.selfClaim) {
    const hidden = await db.query("SELECT 1 FROM control_plane.whatsapp_chat_presence WHERE trip_id = $1 AND sender_id = $2 AND state = 'ignored'", [input.tripId, input.senderId]);
    if ((hidden.rowCount ?? 0) > 0) return { ok: false, reason: "ignored" };
  }

  type Clash = { id: string; participant_username: string | null; telegram_user_id: string; account_user_id: string | null };
  const clashes = (q: Pick<pg.PoolClient, "query">) => q.query<Clash>(
    `SELECT id, participant_username, telegram_user_id, account_user_id FROM control_plane.trip_person_links
      WHERE trip_id = $1 AND platform = 'whatsapp' AND (participant_username = $2 OR telegram_user_id = $3)`,
    [input.tripId, input.username, input.senderId],
  );
  const identical = (rows: Clash[]) => rows.find((row) => row.participant_username === input.username && row.telegram_user_id === input.senderId);
  // The same fact for the new identity record, after the old path has decided (single_identity; background, never changes the answer).
  // `account`: the account the OLD link really carries. A link this call just made has none (NULL above: an omitted value would KEEP one a stale row
  // carries, and the role is derived from it); an `already` replay leaves the existing link as it is, so the row follows what THAT link holds (an
  // owner's own number keeps its account when the same traveller is confirmed again), never a blanket null.
  const mirror = (account: string | null) => identityShadow(db, { log }).set(input.tripId, "whatsapp", input.senderId, {
    username: input.username, decidedBy: input.selfClaim ? "self" : "organizer", verifiedVia: input.via, at, displayName: person.name,
    accountUserId: account,
  });
  const before = await clashes(db);
  const sameBefore = identical(before.rows);
  if (sameBefore) { mirror(sameBefore.account_user_id ?? null); return { ok: true, linkId: sameBefore.id, travellerName: person.name, previousName: null, already: true }; }
  if (before.rows.length > 0) return { ok: false, reason: "taken" };

  const written = await site.assign(input.tripId, input.senderId, input.username);
  if (written.kind === "taken") return { ok: false, reason: "taken" };
  if (written.kind === "refused") return { ok: false, reason: "refused" };
  // The site's organizer marked the sender between the read above and this write: the same refusal, with its own reason (it is not "taken").
  if (written.kind === "ignored") return { ok: false, reason: "ignored" };
  if (written.kind === "feature_off") return { ok: false, reason: "site_not_ready" };
  if (written.kind === "unavailable") return { ok: false, reason: "site_unavailable" };
  if (written.kind === "unreachable") {
    // The write may have landed before the connection failed. Undo best effort; the clear is a no-op if it did not. Not when this same
    // claim has meanwhile been made by another call (a double reply): that call's assignment is not ours to clear.
    if (!identical((await clashes(db)).rows)) await site.unassign(input.tripId, input.senderId, input.username).catch(() => undefined);
    return { ok: false, reason: "site_unreachable" };
  }
  // The undo runs ONLY when this call wrote the assignment: `unchanged` means an organizer's earlier decision (or an earlier request of
  // the same claim) already held it, and clearing it would wipe what a person did. It returns the photos it re-credited to the guest.
  // RESIDUAL, named not hidden: where the traveller keeps photo places private the site cleared the location of the re-credited photos,
  // and an undo cannot bring that back.
  const undo = async (why: string) => {
    if (written.kind === "ok" && written.unchanged) return;
    const cleared = await site.unassign(input.tripId, input.senderId, input.username).catch(() => ({ kind: "unreachable" as const, reason: "THROWN" }));
    if (cleared.kind !== "ok") log(structuredLog("error", "relay.whatsapp_identity.undo_failed", { why }));
  };

  const client = await db.connect();
  const linkId = opaque("tpl");
  try {
    await client.query("BEGIN");
    // One claim at a time per trip: the rule is checked here as well as by the unique indexes.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`whatsapp-identity-claim:${input.tripId}`]);
    const again = await clashes(client);
    const sameAgain = identical(again.rows);
    if (sameAgain) {
      await client.query("ROLLBACK");
      mirror(sameAgain.account_user_id ?? null);
      return { ok: true, linkId: sameAgain.id, travellerName: person.name, previousName: null, already: true };
    }
    if (again.rows.length > 0) {
      await client.query("ROLLBACK");
      await undo("conflict");
      return { ok: false, reason: "taken" };
    }
    const held = await client.query<{ display_name: string | null }>(
      "SELECT display_name FROM control_plane.whatsapp_chat_presence WHERE trip_id = $1 AND sender_id = $2 FOR UPDATE",
      [input.tripId, input.senderId],
    );
    await client.query(
      `INSERT INTO control_plane.trip_person_links
         (id, trip_id, telegram_user_id, participant_username, display_name, role, verified_via, platform, account_user_id)
       VALUES ($1, $2, $3, $4, $5, 'participant', $6, 'whatsapp', NULL)`,
      [linkId, input.tripId, input.senderId, input.username, person.name, input.via],
    );
    // The sender is decided: their name is erased, they read as seen, and nobody asks them again.
    await client.query(
      `INSERT INTO control_plane.whatsapp_chat_presence (id, trip_id, sender_id, first_seen_at, last_seen_at, state, display_name)
       VALUES ($1, $2, $3, $4, $4, 'seen', NULL)
       ON CONFLICT (trip_id, sender_id) DO UPDATE SET
         display_name = NULL, blocked_until = NULL, ignored_by = NULL,
         state = CASE WHEN whatsapp_chat_presence.state = 'ignored' THEN 'seen' ELSE whatsapp_chat_presence.state END`,
      [presenceRowId(), input.tripId, input.senderId, at],
    );
    await client.query("COMMIT");
    mirror(null);
    return { ok: true, linkId, travellerName: person.name, previousName: held.rows[0]?.display_name ?? null };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    await undo(isUniqueViolation(error) ? "unique" : "error");
    if (isUniqueViolation(error)) return { ok: false, reason: "taken" };
    log(structuredLog("error", "relay.whatsapp_identity.claim_failed", { safe_error_code: error instanceof Error ? error.name : "UNKNOWN" }));
    return { ok: false, reason: "failed" };
  } finally {
    client.release();
  }
}

/** The organizer is told, once, that a sender linked themselves (a self-claim only: an organizer's own confirmation sends nothing). */
export async function noticeOrganizersOfClaim(
  db: pg.Pool,
  input: { tripId: string; displayName: string | null; traveller: string; language: "en" | "he"; tripTitle: string | null },
): Promise<number> {
  const chats = await organizerChats(db, input.tripId);
  const payload = { display_name: input.displayName, traveller: input.traveller, language: input.language, trip_title: input.tripTitle };
  for (const chat of chats) {
    await db.query(
      `INSERT INTO control_plane.notification_outbox
         (id, trip_id, kind, recipient, payload, signup_request_id, notification_type, adapter, state)
       VALUES ($1, $2, $3, $4, $5::jsonb, NULL, $3, 'control-plane', 'pending')`,
      [opaque("notif"), input.tripId, WHATSAPP_IDENTITY_NOTICE_TYPE, chat, JSON.stringify(payload)],
    );
  }
  return chats.length;
}

// ── The organizer's "who is who" list ───────────────────────────────────────────────────────────────────────────────────────────

export interface PeopleRow {
  /** Opaque (`wip_…`): the only handle a route ever carries for a sender. */
  id: string;
  /** What WhatsApp showed, as text; never acted on. Null once decided, or when the sender chose a number. */
  displayName: string | null;
  firstSeen: string;
  lastSeen: string;
  lastPhoto: string | null;
  photoCount: number | null;
  state: "seen" | "left";
  suggestion: { username: string; name: string; nameEn: string | null; basis: SuggestionBasis } | null;
  /** More than one row carries this same suggestion (F3): shown, but never part of "Confirm all", and refused there by the server. */
  contested: boolean;
}
export interface WhatsAppPeopleList {
  rows: PeopleRow[];
  hidden: Array<{ id: string; lastSeen: string }>;
  /** The travellers who have no WhatsApp link: the picker. */
  travellers: Array<{ username: string; name: string; nameEn: string | null }>;
  /** The trip site was read (the site columns and the site-assignment suggestions are real) / the roster was read. */
  siteRead: boolean;
  rosterRead: boolean;
}

interface PresenceRow {
  id: string; sender_id: string; first_seen_at: Date; last_seen_at: Date; last_photo_at: Date | null; display_name: string | null; state: string;
}

/**
 * Reads the list. Opening it writes NOTHING to `trip_person_links` or to the site (AC-5); it does make presence rows for photo senders the
 * site knows and this database has not seen (the backfill: the only way "based on what they already sent" can be met), copying the
 * site's own first and last seen and the display name ONLY if the site still holds one. The site's phone number never reaches here.
 */
export async function listWhatsAppPeople(deps: ClaimDeps, tripId: string): Promise<WhatsAppPeopleList> {
  const { db, site } = deps;
  const [roster, siteRead] = await Promise.all([site.roster(tripId), site.senders(tripId)]);
  const siteSenders = siteRead.kind === "ok" ? siteRead.senders : [];
  const linkedRows = await db.query<{ telegram_user_id: string; participant_username: string | null }>(
    "SELECT telegram_user_id, participant_username FROM control_plane.trip_person_links WHERE trip_id = $1 AND platform = 'whatsapp'", [tripId],
  );
  const linkedSenders = new Set(linkedRows.rows.map((row) => row.telegram_user_id));
  for (const sender of siteSenders) {
    const seen = sender.lastSeen ?? sender.firstSeen;
    const first = sender.firstSeen ?? seen;
    if (!first || !seen) continue;
    const lastMs = Math.max(Date.parse(seen), sender.lastPhotoAt ? Date.parse(sender.lastPhotoAt) : 0);
    const last = new Date(lastMs);
    const keepName = !sender.ignored && !linkedSenders.has(sender.ref) ? sender.name : null;
    await db.query(
      `INSERT INTO control_plane.whatsapp_chat_presence (id, trip_id, sender_id, first_seen_at, last_seen_at, last_photo_at, display_name, state, ignored_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $8::text = 'ignored' THEN 'site' ELSE NULL END)
       ON CONFLICT (trip_id, sender_id) DO UPDATE SET
         ignored_by = CASE WHEN EXCLUDED.state = 'ignored' AND whatsapp_chat_presence.state <> 'ignored' THEN 'site' ELSE whatsapp_chat_presence.ignored_by END,
         state = CASE WHEN EXCLUDED.state = 'ignored' THEN 'ignored' ELSE whatsapp_chat_presence.state END,
         display_name = CASE WHEN EXCLUDED.state = 'ignored' THEN NULL ELSE whatsapp_chat_presence.display_name END,
         first_seen_at = LEAST(whatsapp_chat_presence.first_seen_at, EXCLUDED.first_seen_at),
         last_seen_at = GREATEST(whatsapp_chat_presence.last_seen_at, EXCLUDED.last_seen_at),
         last_photo_at = CASE WHEN EXCLUDED.last_photo_at IS NULL THEN whatsapp_chat_presence.last_photo_at
                              ELSE GREATEST(COALESCE(whatsapp_chat_presence.last_photo_at, EXCLUDED.last_photo_at), EXCLUDED.last_photo_at) END`,
      [presenceRowId(), tripId, sender.ref, new Date(Math.min(Date.parse(first), lastMs)), last, sender.lastPhotoAt ? new Date(sender.lastPhotoAt) : null,
        keepName, sender.ignored ? "ignored" : "seen"],
    );
    // R3, N2: a restore, a move or an Unassign on the site page follows through here (by the rules above), so no second step is needed.
    if (!sender.ignored) await followSiteAssignment(db, tripId, sender.ref, sender.username);
    identityShadow(db).siteSender(tripId, sender);
  }
  const presence = await db.query<PresenceRow>(
    `SELECT id, sender_id, first_seen_at, last_seen_at, last_photo_at, display_name, state
       FROM control_plane.whatsapp_chat_presence WHERE trip_id = $1 ORDER BY last_seen_at DESC, id LIMIT 500`, [tripId],
  );
  const bySite = new Map(siteSenders.map((sender) => [sender.ref, sender]));
  // A traveller the site already holds for ANOTHER sender cannot be assigned to this one (one member, one number): not offered here.
  const siteHeldBy = new Map<string, string>();
  for (const sender of siteSenders) if (sender.username) siteHeldBy.set(sender.username, sender.ref);
  const free = roster ? (await unlinkedTravellers(db, tripId, roster)) : [];
  const nameOf = new Map(free.map((person) => [person.username, person]));
  const rows: PeopleRow[] = [];
  const hidden: Array<{ id: string; lastSeen: string }> = [];
  for (const row of presence.rows) {
    if (linkedSenders.has(row.sender_id)) continue;
    if (row.state === "ignored") { hidden.push({ id: row.id, lastSeen: row.last_seen_at.toISOString() }); continue; }
    const site = bySite.get(row.sender_id);
    const candidates = free.filter((person) => !siteHeldBy.has(person.username) || siteHeldBy.get(person.username) === row.sender_id);
    const suggestion = roster ? suggestTraveller(row.display_name, site?.username ?? null, candidates) : null;
    rows.push({
      id: row.id,
      displayName: row.display_name,
      firstSeen: row.first_seen_at.toISOString(),
      lastSeen: row.last_seen_at.toISOString(),
      lastPhoto: row.last_photo_at ? row.last_photo_at.toISOString() : null,
      photoCount: site ? site.photoCount : null,
      state: row.state === "left" ? "left" : "seen",
      contested: false,
      suggestion: suggestion ? { username: suggestion.username, name: nameOf.get(suggestion.username)?.name ?? suggestion.username, nameEn: nameOf.get(suggestion.username)?.nameEn ?? null, basis: suggestion.basis } : null,
    });
  }
  // Two senders that both match the same traveller are indistinguishable to a name rule (someone may have renamed themselves to a
  // traveller's exact name): neither is bulk-confirmable, and one organizer click picks the right one.
  const carried = new Map<string, number>();
  for (const row of rows) if (row.suggestion) carried.set(row.suggestion.username, (carried.get(row.suggestion.username) ?? 0) + 1);
  for (const row of rows) if (row.suggestion && (carried.get(row.suggestion.username) ?? 0) > 1) row.contested = true;
  return {
    rows, hidden,
    travellers: free.map((person) => ({ username: person.username, name: person.name, nameEn: person.nameEn })),
    siteRead: siteRead.kind === "ok", rosterRead: roster !== null,
  };
}

export type ConfirmResult = { ok: true } | { ok: false; reason: "NOT_FOUND" | "TRAVELLER_UNAVAILABLE" | "TAKEN" | "SITE_UNREACHABLE" };

const confirmReason = (result: Extract<ClaimResult, { ok: false }>): Extract<ConfirmResult, { ok: false }>["reason"] => {
  if (result.reason === "taken") return "TAKEN";
  if (result.reason === "not_found" || result.reason === "refused" || result.reason === "ignored") return "TRAVELLER_UNAVAILABLE";
  return "SITE_UNREACHABLE";
};

async function senderOfRow(db: pg.Pool, tripId: string, rowId: string): Promise<string | null> {
  if (!ROW_ID.test(rowId)) return null;
  const found = await db.query<{ sender_id: string }>("SELECT sender_id FROM control_plane.whatsapp_chat_presence WHERE id = $1 AND trip_id = $2", [rowId, tripId]);
  return found.rows[0]?.sender_id ?? null;
}

/** An organizer confirms ONE row: any traveller on the roster, `organizer_confirmed`, no notice (they did it themselves). */
export async function confirmSender(deps: ClaimDeps, input: { tripId: string; rowId: string; username: string }): Promise<ConfirmResult> {
  const senderId = await senderOfRow(deps.db, input.tripId, input.rowId);
  if (!senderId) return { ok: false, reason: "NOT_FOUND" };
  const claimed = await claimWhatsAppTraveller(deps, { tripId: input.tripId, senderId, username: input.username, via: ORGANIZER_CONFIRMED, selfClaim: false });
  return claimed.ok ? { ok: true } : { ok: false, reason: confirmReason(claimed) };
}

export interface ConfirmManyResult { applied: string[]; refused: Array<{ rowId: string; reason: string }> }

/**
 * "Confirm all N" (AC-8): the request carries pairs, and the SERVER re-derives each suggestion from the roster and the site NOW and
 * refuses a pair whose suggestion is not exactly that traveller, whose basis is `first_name` (never in a bulk confirm), or whose
 * traveller is no longer free. A refused pair never blocks the others. A forged pair names nothing the server did not itself suggest.
 */
export async function confirmMany(deps: ClaimDeps, input: { tripId: string; pairs: Array<{ rowId: string; username: string }> }): Promise<ConfirmManyResult> {
  const out: ConfirmManyResult = { applied: [], refused: [] };
  const pairs = input.pairs.slice(0, 100);
  const list = await listWhatsAppPeople(deps, input.tripId);
  const byId = new Map(list.rows.map((row) => [row.id, row]));
  const seenRows = new Set<string>();
  for (const pair of pairs) {
    if (seenRows.has(pair.rowId)) { out.refused.push({ rowId: pair.rowId, reason: "DUPLICATE" }); continue; }
    seenRows.add(pair.rowId);
    const row = byId.get(pair.rowId);
    if (!row) { out.refused.push({ rowId: pair.rowId, reason: "NOT_FOUND" }); continue; }
    if (!row.suggestion || row.suggestion.username !== pair.username) { out.refused.push({ rowId: pair.rowId, reason: "SUGGESTION_CHANGED" }); continue; }
    if (row.contested) { out.refused.push({ rowId: pair.rowId, reason: "CONTESTED" }); continue; }
    if (row.suggestion.basis === "first_name") { out.refused.push({ rowId: pair.rowId, reason: "WEAK_MATCH" }); continue; }
    const result = await confirmSender(deps, { tripId: input.tripId, rowId: pair.rowId, username: pair.username });
    if (result.ok) out.applied.push(pair.rowId); else out.refused.push({ rowId: pair.rowId, reason: result.reason });
  }
  return out;
}

/** "Not a member" (a visitor, a driver): no prompt, no list row, name erased; reversible from "Hidden". A linked sender cannot be ignored. */
export async function setSenderIgnored(db: pg.Pool, input: { tripId: string; rowId: string; ignored: boolean }): Promise<"ok" | "NOT_FOUND" | "LINKED"> {
  const senderId = await senderOfRow(db, input.tripId, input.rowId);
  if (!senderId) return "NOT_FOUND";
  const linked = await db.query("SELECT 1 FROM control_plane.trip_person_links WHERE trip_id = $1 AND platform = 'whatsapp' AND telegram_user_id = $2", [input.tripId, senderId]);
  if ((linked.rowCount ?? 0) > 0) return "LINKED";
  await db.query(
    input.ignored
      // The control plane's own decision ('organizer'): the site never hears of it, so a later site restore must not undo it.
      ? "UPDATE control_plane.whatsapp_chat_presence SET state = 'ignored', display_name = NULL, blocked_until = 'infinity', ignored_by = 'organizer' WHERE id = $1 AND trip_id = $2"
      : "UPDATE control_plane.whatsapp_chat_presence SET state = 'seen', blocked_until = NULL, ignored_by = NULL WHERE id = $1 AND trip_id = $2 AND state = 'ignored'",
    [input.rowId, input.tripId],
  );
  // An organizer's decision, for the new identity record: hide the sender, or lift the hiding (no name: the sender is undecided again).
  const shadow = identityShadow(db);
  if (input.ignored) shadow.ignore(input.tripId, "whatsapp", senderId, "organizer");
  else shadow.set(input.tripId, "whatsapp", senderId, { username: null, decidedBy: "organizer", at: new Date() });
  return "ok";
}

// ── Release, and the lazy clean-up ───────────────────────────────────────────────────────────────────────────────────────────────

export interface IdentityLink {
  id: string; username: string; name: string | null; via: ClaimVia; linkedAt: string; lastSeen: string | null;
  /** The trip site's organizer marked this sender "not a member", or Unassigned it or moved it to another traveller: the link is kept (Release is the organizer's) but nobody is resolved through it. */
  suspended: boolean;
}

/**
 * The links this feature made that have NO private binding (one with a binding is ended by the connections page's own Remove, which
 * already deletes the link). A traveller, how it was made, when, when last seen: never an id, a digest, a number or a chat.
 */
export async function listIdentityLinks(db: pg.Pool, tripId: string): Promise<IdentityLink[]> {
  const { rows } = await db.query<{ id: string; participant_username: string; display_name: string | null; verified_via: string; created_at: Date; seen: Date | null; suspended: boolean | null }>(
    `SELECT l.id, l.participant_username, l.display_name, l.verified_via, l.created_at,
            GREATEST(p.last_seen_at, p.last_photo_at) AS seen, (p.state = 'ignored') AS suspended
       FROM control_plane.trip_person_links l
       LEFT JOIN control_plane.whatsapp_chat_presence p ON p.trip_id = l.trip_id AND p.sender_id = l.telegram_user_id
      WHERE l.trip_id = $1 AND l.platform = 'whatsapp' AND l.verified_via = ANY($2::text[]) AND l.account_user_id IS NULL
        AND l.role = 'participant' AND l.participant_username IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM control_plane.telegram_chat_bindings b WHERE b.trip_id = l.trip_id AND b.platform = 'whatsapp' AND b.closed_at IS NULL AND b.chat_id = l.telegram_user_id || '@p')
      ORDER BY l.created_at, l.id`,
    [tripId, IDENTITY_VIAS],
  );
  return rows.map((row) => ({
    id: row.id, username: row.participant_username, name: row.display_name, via: row.verified_via === ORGANIZER_CONFIRMED ? ORGANIZER_CONFIRMED : GROUP_MEMBERSHIP,
    linkedAt: row.created_at.toISOString(), lastSeen: row.seen ? row.seen.toISOString() : null, suspended: row.suspended === true,
  }));
}

/**
 * A sender this trip no longer links to a traveller is BLOCKED from every identity prompt for good (`blocked_until = 'infinity'`), or its next
 * message would ask again. One statement, one row per sender, written by `releaseIdentityLink` (an organizer's Release) and by `removeMember`
 * (the member's own links end with their membership); a row that does not exist yet is made `seen`.
 */
export async function blockWhatsAppSender(db: Pick<pg.PoolClient, "query">, tripId: string, senderId: string, at: Date = new Date()): Promise<void> {
  await db.query(
    `INSERT INTO control_plane.whatsapp_chat_presence (id, trip_id, sender_id, first_seen_at, last_seen_at, state, blocked_until)
     VALUES ($1, $2, $3, $4, $4, 'seen', 'infinity')
     ON CONFLICT (trip_id, sender_id) DO UPDATE SET blocked_until = 'infinity'`,
    [presenceRowId(), tripId, senderId, at],
  );
}

export type ReleaseResult = { ok: true } | { ok: false; reason: "NOT_FOUND" | "SITE_UNREACHABLE" };

/**
 * Ends one link this feature made (AC-15): the site's assignment is cleared ONLY if it still names this sender's traveller, the link is
 * deleted, the traveller is unlinked and offered again, and that sender is BLOCKED from prompts on this trip (or its next message would
 * ask again). Nothing is sent to the person. The site is cleared first, so a site that is down changes nothing here and the organizer
 * can try again; a clear is a no-op the second time. Participant-only by construction: the SELECT names `account_user_id IS NULL`.
 */
export async function releaseIdentityLink(deps: ClaimDeps, input: { tripId: string; linkId: string; now?: Date }): Promise<ReleaseResult> {
  const { db, site } = deps;
  if (!LINK_ID.test(input.linkId)) return { ok: false, reason: "NOT_FOUND" };
  const found = await db.query<{ telegram_user_id: string; participant_username: string }>(
    `SELECT l.telegram_user_id, l.participant_username FROM control_plane.trip_person_links l
      WHERE l.id = $1 AND l.trip_id = $2 AND l.platform = 'whatsapp' AND l.verified_via = ANY($3::text[]) AND l.account_user_id IS NULL
        AND l.role = 'participant' AND l.participant_username IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM control_plane.telegram_chat_bindings b WHERE b.trip_id = l.trip_id AND b.platform = 'whatsapp' AND b.closed_at IS NULL AND b.chat_id = l.telegram_user_id || '@p')`,
    [input.linkId, input.tripId, IDENTITY_VIAS],
  );
  const link = found.rows[0];
  if (!link) return { ok: false, reason: "NOT_FOUND" };
  const cleared = await site.unassign(input.tripId, link.telegram_user_id, link.participant_username).catch(() => ({ kind: "unreachable" as const, reason: "THROWN" }));
  // Released only when the site says it is cleared or was not held (`ok`), or has no such route (an older site never held one). Anything
  // else: NOT released, nothing here changes, and the organizer is told.
  if (cleared.kind !== "ok" && cleared.kind !== "unavailable") return { ok: false, reason: "SITE_UNREACHABLE" };
  const at = input.now ?? new Date();
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const removed = await client.query(
      `DELETE FROM control_plane.trip_person_links WHERE id = $1 AND trip_id = $2 AND platform = 'whatsapp' AND verified_via = ANY($3::text[]) AND account_user_id IS NULL AND role = 'participant'`,
      [input.linkId, input.tripId, IDENTITY_VIAS],
    );
    if ((removed.rowCount ?? 0) === 0) { await client.query("ROLLBACK"); return { ok: false, reason: "NOT_FOUND" }; }
    await blockWhatsAppSender(client, input.tripId, link.telegram_user_id, at);
    await client.query("COMMIT");
    // An organizer's Release, for the new identity record: unassigned, and the organizer's decision stands (a later claim of their own does not undo it).
    identityShadow(db, deps.log ? { log: deps.log } : {}).set(input.tripId, "whatsapp", link.telegram_user_id, { username: null, decidedBy: "organizer", at });
    return { ok: true };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * AC-18: a link this feature made whose traveller is no longer on the site's roster is deleted the next time the roster is read, so a link
 * never outlives its traveller. Only on a roster that ANSWERED and is not empty: a failed read deletes nothing.
 */
export async function reconcileIdentityLinks(db: pg.Pool, tripId: string, roster: RosterPerson[] | null): Promise<number> {
  if (!roster || roster.length === 0) return 0;
  const result = await db.query(
    `DELETE FROM control_plane.trip_person_links
      WHERE trip_id = $1 AND platform = 'whatsapp' AND verified_via = ANY($3::text[]) AND account_user_id IS NULL AND role = 'participant'
        AND participant_username IS NOT NULL AND NOT (participant_username = ANY($2::text[]))`,
    [tripId, roster.map((person) => person.username), IDENTITY_VIAS],
  );
  identityShadow(db).reconcile(tripId, "whatsapp", IDENTITY_VIAS, roster.map((person) => person.username));
  return result.rowCount ?? 0;
}
