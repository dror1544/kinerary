/**
 * A TELEGRAM GROUP MEMBER SAYS WHO THEY ARE ON THE TRIP, WITH ONE TAP
 * (docs/specs/sprint-9/x-telegram-identity-link.md; the "Implementation resolutions (2026-12-06)" section there records G1 to G6).
 *
 * The relay's photos and the companion's names depend on knowing who a Telegram account IS on a trip. The interview records only the
 * organizer's, so in a real group almost everyone is "a guest" and "someone". This module asks the person, privately, once, and links
 * them on their own tap. It never links on a photo, a name or a handle (a guess only reorders the buttons), never offers an organizer,
 * and never grants a sign-in: a person link is attribution and addressing only (D9; migration 0051: "not a credential").
 *
 * WHERE IT SITS. `TelegramIdentityLink.handle(update)` is called by the poller BEFORE `dispatchUpdate` (decision of 2026-12-06, G5):
 * dispatch is documented as free of Telegram I/O, a typed answer has no dispatch branch, and the group trigger must see every message
 * of a bound group, not only the ones the gate reaches. It consumes only what is its own (an `idl:` tap, `/start ident_<token>`, a typed
 * name from a person with an open question); everything else returns `false` and is dispatched exactly as before. The group trigger
 * runs on its own promise and never delays the existing save or turn.
 *
 * A SITE ID WITHOUT A LINK. A traveller whose Telegram id the site already holds (the interview, the agent key) but who has no person link
 * here is ASKED like anyone else, and the traveller the site names for her id is offered and suggested; skipped only when a link for her
 * already exists on this trip. Her tap writes the control-plane link and leaves the site alone (it is "unchanged", never undone); a tap on
 * a DIFFERENT traveller than the one the site holds for her id is refused. Nothing is ever copied from the site without her tap.
 *
 * THE ONE WRITER. `claimTraveller` is the only code that writes a Telegram person link for a self-claim (D8). Order is load-bearing:
 * the site first (atomic set-if-empty, persisted into the config so a boot cannot undo it), the control plane second, and the site
 * write is UNDONE if the second fails. A crash between the two leaves a site id with no link (the People tile says "Couldn't check"); that
 * person is now simply asked again and her own tap completes it (see A SITE ID WITHOUT A LINK above); no organizer route clears an id
 * (the agent key's PATCH can only replace one), so an operator clears a wrong one on the site. Named as a residual, not hidden.
 *
 * WHAT NEVER LEAVES, AND WHAT IS NEVER LOGGED (AC-20): a Telegram id, a digest, a chat id, a prompt token. Log lines carry fixed event
 * names and counts only. Every English string here has a Hebrew draft beside it that is OWED A NATIVE REVIEW (flagged in the handover).
 */
import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import { isTripOrganizer, resolveChatRoute, resolveTripPerson, tripLanguage, type InlineKeyboard } from "../chat-router.js";
import { featureEnabled } from "../feature-switches.js";
import { telegramDisplayName } from "../identity.js";
import { IDENTITY_NOTICE_TYPE } from "../identity-link-notice.js";
import { identityShadow } from "../identity/shadow.js";
import { fetchTripRoster, type RosterPerson } from "../people.js";
import { structuredLog } from "../redaction.js";
import type { TelegramUpdate, TelegramMessage } from "./normalize.js";
import type { TelegramClient } from "./telegram-api.js";
import type { SiteIdentityWhy, SiteIdentityWrite, TripPhotoGateway } from "./trip-photo-gateway.js";

export { IDENTITY_NOTICE_TYPE, identityClaimNoticeText } from "../identity-link-notice.js";
export const IDENTITY_SWITCH = "telegram_identity_link";
/** How long a question is answerable once it is shown (spec: the tap's step 1). */
export const QUESTION_TTL_MS = 15 * 60_000;
/** How long the group's invitation (the start link) can be opened, and the least gap between two prompts for one person. */
export const INVITATION_TTL_MS = 24 * 60 * 60_000;
/** The group gets at most one invitation line in this long. */
export const GROUP_LINE_GAP_MS = 15 * 60_000;
/** "None of these" and a third typed miss keep a person quiet this long on this trip. */
export const DECLINE_QUIET_MS = 7 * 24 * 60 * 60_000;
export const MAX_BUTTONS = 24;
export const MAX_OFFERED = 200;
const MAX_TYPED_MISSES = 3;
const NEGATIVE_CACHE_MS = 10 * 60_000;
/** The anonymous-admin placeholder Telegram puts in `from` for a message an admin sent as the group. */
const ANONYMOUS_ADMIN_ID = "1087968824";

type Lang = "en" | "he";

// ── The words ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────
// English first; the Hebrew is a DRAFT and owed a native review (flagged in the handover). `{x}` slots are filled by split/join, so a
// name containing `$&` cannot rewrite the text.

const TEXT = {
  groupLine: {
    en: "To link your name on this trip, tap the button.",
    he: "כדי לקשר את השם שלך בטיול, אפשר ללחוץ על הכפתור.",
  },
  groupButton: { en: "Tell me who you are on this trip", he: "לבחור את השם שלי בטיול" },
  question: { en: "Hi {first}. Who are you on {trip}?", he: "היי {first}. איזה שם ברשימת {trip} הוא שלך?" },
  suggestion: { en: "Hi {first}. Are you {name}?", he: "היי {first}. {name} — זה השם שלך?" },
  thatsMe: { en: "That's me: {name}", he: "זה אני: {name}" },
  noneOfThese: { en: "Someone else, or none of these", he: "מישהו אחר, או אף אחד מאלה" },
  done: {
    en: "Done, you're {name}. Your photos and messages on this trip will carry your name.",
    he: "בוצע, השם שלך בטיול הוא {name}. התמונות וההודעות שלך בטיול יופיעו בשמך.",
  },
  askOrganizer: {
    en: "I can only link people on this trip's list. Ask the organizer to add you, then write here again.",
    he: "אפשר לקשר רק שמות מרשימת הטיול. כדאי לבקש מהמארגן להוסיף את השם, ואז לכתוב כאן שוב.",
  },
  notYours: { en: "This question is for someone else.", he: "השאלה הזאת מיועדת למישהו אחר." },
  expired: { en: "This question has expired. Write in the trip's group again in a while and I'll ask afresh.", he: "פג תוקף השאלה. אפשר לכתוב שוב בקבוצת הטיול בעוד זמן מה, ואשאל מחדש." },
  cantCheck: { en: "Can't check right now, try again in a minute.", he: "אי אפשר לבדוק כרגע, כדאי לנסות שוב בעוד דקה." },
  notAvailable: { en: "That choice isn't available.", he: "הבחירה הזאת אינה זמינה." },
  taken: { en: "That name was just taken. Here is the updated list.", he: "השם הזה נתפס זה עתה. הנה הרשימה המעודכנת." },
  noMatch: { en: "I couldn't match that to a name on the list. Pick one below, or tap \"none of these\".", he: "לא מצאתי התאמה לשם ברשימה. אפשר לבחור מהרשימה, או ללחוץ על \"אף אחד מאלה\"." },
  unavailable: { en: "This isn't available right now.", he: "זה אינו זמין כרגע." },
} as const;

function say(key: keyof typeof TEXT, lang: Lang, slots: Record<string, string> = {}): string {
  let out: string = TEXT[key][lang];
  for (const [name, value] of Object.entries(slots)) out = out.split(`{${name}}`).join(value);
  return out;
}

// ── Names, and the guess ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** NFKC, collapsed spaces, case folded: the one comparison every rule below shares. */
export function fold(value: string): string {
  return value.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}
const squash = (value: string) => fold(value).replace(/[\s._\-']+/g, "");
const firstToken = (value: string) => fold(value).split(" ")[0] ?? "";

export interface Traveller { username: string; name: string; nameEn: string | null }

/**
 * The suggestion (D3): the Telegram first and last name, or the @handle, matched to the roster, by the same family of rule as the
 * WhatsApp photo-sender suggestion and no looser. Staged: the first stage that matches anyone decides, and it suggests only when EXACTLY
 * ONE traveller matches (two matches or none give no suggestion). A suggestion reorders the buttons; it never writes anything.
 */
export function guessTraveller(from: { first_name?: string; last_name?: string; username?: string }, candidates: Traveller[]): string | null {
  const first = typeof from.first_name === "string" ? fold(from.first_name) : "";
  const last = typeof from.last_name === "string" ? fold(from.last_name) : "";
  const handle = typeof from.username === "string" ? squash(from.username) : "";
  const stages: Array<() => string[]> = [];
  if (first && last) stages.push(() => candidates.filter((c) => fold(c.name) === `${first} ${last}` || (c.nameEn !== null && fold(c.nameEn) === `${first} ${last}`)).map((c) => c.username));
  if (first) stages.push(() => candidates.filter((c) => firstToken(c.name) === first || (c.nameEn !== null && firstToken(c.nameEn) === first)).map((c) => c.username));
  if (handle.length >= 3) stages.push(() => candidates.filter((c) => c.nameEn !== null && squash(c.nameEn) === handle).map((c) => c.username));
  for (const stage of stages) {
    const found = [...new Set(stage())];
    if (found.length > 0) return found.length === 1 ? found[0]! : null;
  }
  return null;
}

/** The traveller a typed answer names: the folded text equals exactly one offered traveller's name or English name. */
export function matchTyped(text: string, candidates: Traveller[]): string | null {
  const wanted = fold(text);
  if (!wanted) return null;
  const found = candidates.filter((c) => fold(c.name) === wanted || (c.nameEn !== null && fold(c.nameEn) === wanted));
  return found.length === 1 ? found[0]!.username : null;
}

const nameFor = (person: Pick<Traveller, "name" | "nameEn">, lang: Lang) => (lang === "en" ? person.nameEn || person.name : person.name);

// ── Ports ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface IdentitySite {
  /** The trip's travellers (people.ts `fetchTripRoster`), or null for any failure. */
  roster(tripId: string): Promise<RosterPerson[] | null>;
  /**
   * Which traveller (username) the site holds each Telegram id for, or null when that cannot be read. Empty with both photo switches off
   * means "the site did not say", never "nobody": it can only ever NAME a traveller, never rule one out. Never logged.
   */
  telegramHolders(tripId: string): Promise<Map<string, string> | null>;
  setTelegramId(tripId: string, username: string, telegramId: string): Promise<SiteIdentityWrite>;
  clearTelegramId(tripId: string, username: string, telegramId: string): Promise<SiteIdentityWrite & { cleared?: boolean }>;
  creditPhotos(tripId: string, username: string, photoIds: string[]): Promise<number>;
}

/** The production site port: the people.ts roster read and the photo gateway's three writes, all through the runtime gateway. */
export function httpIdentitySite(deps: { runtimeOrigin: string; runtimeExchangeKey: string; gateway: TripPhotoGateway; log?: (line: string) => void }): IdentitySite {
  const gw = deps.gateway;
  const unavailable: SiteIdentityWrite = { kind: "unavailable" };
  return {
    roster: (tripId) => fetchTripRoster({ runtimeOrigin: deps.runtimeOrigin, runtimeExchangeKey: deps.runtimeExchangeKey, ...(deps.log ? { emailAuthLog: deps.log } : {}) }, tripId),
    async telegramHolders(tripId) {
      const settings = await gw.settings(tripId).catch(() => null);
      return settings ? new Map(settings.participants.map((p) => [p.telegramId, p.username] as const)) : null;
    },
    setTelegramId: (tripId, username, telegramId) => gw.setTelegramId?.(tripId, username, telegramId) ?? Promise.resolve(unavailable),
    clearTelegramId: (tripId, username, telegramId) => gw.clearTelegramId?.(tripId, username, telegramId) ?? Promise.resolve(unavailable),
    async creditPhotos(tripId, username, photoIds) {
      const result = await (gw.creditPhotos?.(tripId, username, photoIds) ?? Promise.resolve({ kind: "none" as const })).catch(() => ({ kind: "none" as const }));
      return result.kind === "ok" ? result.credited : 0;
    },
  };
}

export interface IdentityLinkDeps {
  db: pg.Pool;
  telegram: TelegramClient;
  site: IdentitySite;
  /** The bot's own @username (without the @), for the group invitation's start link. */
  botUsername: () => string | undefined;
  /** The guest photos this sender sent that the relay still remembers (trip-moments.ts); absent: nothing is re-credited. */
  recentGuestPhotos?: (tripId: string, telegramUserId: string) => string[];
  /** Told a claim just changed who the site knows, so the relay's cached site settings for the trip are dropped. */
  dropTripConfig?: (tripId: string) => void;
  /** Tests only: the switch, the clock. */
  switchOn?: (tripId: string) => Promise<boolean>;
  now?: () => number;
  log?: (line: string) => void;
}

// ── The one writer ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

export type ClaimResult =
  /** `already`: this exact claim (this trip, this account, this traveller) was made before or by a concurrent call; this call wrote and undid nothing. */
  | { ok: true; linkId: string; already?: true }
  /** The traveller or the Telegram account is already linked (here or on the site), or the site refused: nothing was written. */
  | { ok: false; reason: "taken" }
  /** The site already holds this Telegram id for a DIFFERENT traveller than the one chosen: nothing was written, nothing is overwritten. */
  | { ok: false; reason: "site_holds_other" }
  /** The site refused for a reason that is not "taken" (it will not write an organizer, say): nothing is written, the person is not told it was taken. */
  | { ok: false; reason: "refused"; why?: SiteIdentityWhy }
  /** The trip's site has not got the switch yet (it reads it at boot): nothing is written; the question stays open. */
  | { ok: false; reason: "site_not_ready" }
  | { ok: false; reason: "site_unavailable"; why?: SiteIdentityWhy }
  | { ok: false; reason: "site_unreachable" }
  | { ok: false; reason: "failed" };

const opaque = (prefix: string) => `${prefix}_${randomBytes(16).toString("hex")}`;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const isUniqueViolation = (error: unknown) => (error as { code?: string } | null)?.code === "23505";

/**
 * Writes "this Telegram account is this traveller on this trip" in BOTH stores, in the order that fails safe (D8). The only code that
 * does it for a self-claim. The caller has already checked the person is in the group now, the traveller is a `member` with no id, and
 * the tap was the subject's own. This function does not decide who may claim; it makes the two writes agree or neither stand.
 */
export async function claimTraveller(
  db: pg.Pool,
  deps: Pick<IdentityLinkDeps, "site" | "log">,
  input: {
    tripId: string; username: string; displayName: string; telegramUserId: string; promptId?: string; now?: Date;
    /** What the caller's own read of who holds this account's id named BEFORE this call began (the tap step reads it to offer the name). */
    siteHolder?: string | null;
  },
): Promise<ClaimResult> {
  const log = deps.log ?? (() => {});
  const at = input.now ?? new Date();
  // IDEMPOTENT per (trip, account, traveller). The same account tapping the same name twice, at once or later, ends with one link and
  // both stores agreeing; it must never be reported as "taken", and the second call must never undo what the first wrote (F3).
  const clashes = (q: Pick<pg.PoolClient, "query">) => q.query<{ id: string; participant_username: string; telegram_user_id: string; verified_via: string; role: string }>(
    `SELECT id, participant_username, telegram_user_id, verified_via, role FROM control_plane.trip_person_links
      WHERE trip_id = $1 AND platform = 'telegram' AND (participant_username = $2 OR telegram_user_id = $3)`,
    [input.tripId, input.username, input.telegramUserId],
  );
  const identical = (rows: Array<{ id: string; participant_username: string; telegram_user_id: string; verified_via: string; role: string }>) =>
    rows.find((row) => row.participant_username === input.username && row.telegram_user_id === input.telegramUserId && row.verified_via === "group_chat_claim" && row.role === "participant");
  // A cheap answer before the site is touched: an identical link is success; any other link on this traveller or this account is "taken".
  // The same fact for the new identity record, after the old path has decided (single_identity; background, never changes the answer).
  const mirror = () => identityShadow(db, { log }).set(input.tripId, "telegram", input.telegramUserId, {
    username: input.username, decidedBy: "self", verifiedVia: "group_chat_claim", at, displayName: input.displayName,
    // Explicitly none: a Telegram link never carries an account (the role comes from the organizer links), and an omitted value would KEEP one a
    // stale row carries (a role derived from it).
    accountUserId: null,
  });
  const before = await clashes(db);
  const sameBefore = identical(before.rows);
  if (sameBefore) { mirror(); return { ok: true, linkId: sameBefore.id, already: true }; }
  if (before.rows.length > 0) return { ok: false, reason: "taken" };

  // Who the site holds this account's id for, when it can say. The same traveller (an id set by the interview or the agent key, which the
  // site's PUT answers "already linked") is the site half already done; a DIFFERENT traveller is a refusal, never an overwrite.
  const holders = await deps.site.telegramHolders(input.tripId).catch(() => null);
  const holder = holders?.get(input.telegramUserId) ?? null;
  const carried = input.siteHolder ?? null;
  if ((holder !== null && holder !== input.username) || (carried !== null && carried !== input.username)) return { ok: false, reason: "site_holds_other" };
  // Held for this very traveller BEFORE this call began, by the caller's earlier read or by this one: the id is not ours to clear, whatever
  // the site answers and whichever read later fails.
  const siteHalfIsHers = holder === input.username || carried === input.username;
  let written = await deps.site.setTelegramId(input.tripId, input.username, input.telegramUserId);
  if (siteHalfIsHers && written.kind === "ok") written = { kind: "ok", unchanged: true }; // a gateway that cannot say "unchanged"
  if (siteHalfIsHers && written.kind === "taken") {
    // The site's `taken` is the answer for a login id (`already_linked`, hers) AND for an id that now belongs to another traveller
    // (`telegram_id_taken`); the gateway client does not tell them apart. Hers only if a fresh read still names this traveller. A
    // read that cannot be made, or one that names someone else, writes no link.
    const again = (await deps.site.telegramHolders(input.tripId).catch(() => null))?.get(input.telegramUserId) ?? null;
    if (again === input.username) written = { kind: "ok", unchanged: true };
    else return { ok: false, reason: again === null ? "taken" : "site_holds_other" };
  }
  if (written.kind === "taken") return { ok: false, reason: "taken" };
  if (written.kind === "refused") return { ok: false, reason: "refused", ...(written.why ? { why: written.why } : {}) };
  if (written.kind === "feature_off") return { ok: false, reason: "site_not_ready" };
  if (written.kind === "unavailable") return { ok: false, reason: "site_unavailable", ...(written.why ? { why: written.why } : {}) };
  if (written.kind === "unreachable") {
    // The write may have landed before the connection failed. Undo best effort; the clear is a no-op if it did not. Not when this same
    // claim has meanwhile been made by another call (a double tap): that call's id is not ours to clear.
    // Only when the site could be asked who holds ids and it did not name her: with no read at all, a landed write cannot be told from an
    // id that was there before, and a clear that cannot be justified is worse than a site id with no link (she is simply asked again).
    if (holders !== null && !siteHalfIsHers && !identical((await clashes(db)).rows)) await deps.site.clearTelegramId(input.tripId, input.username, input.telegramUserId).catch(() => undefined);
    return { ok: false, reason: "site_unreachable" };
  }

  // The undo runs ONLY when this call wrote the id: a site that answered "unchanged" already held it for someone's earlier request, and
  // clearing it would wipe the winner's id (F3).
  const undo = async (why: string) => {
    if (written.kind === "ok" && written.unchanged) return;
    const cleared = await deps.site.clearTelegramId(input.tripId, input.username, input.telegramUserId).catch(() => ({ kind: "unreachable" as const, reason: "THROWN" }));
    if (cleared.kind !== "ok") log(structuredLog("error", "relay.identity_link.undo_failed", { why }));
  };
  const client = await db.connect();
  const linkId = opaque("tpl");
  try {
    await client.query("BEGIN");
    // One claim at a time per trip: the rule is checked here as well as by the unique indexes, so a database without the traveller index
    // (the migration skips it when old duplicates exist) is still correct.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`telegram-identity-claim:${input.tripId}`]);
    const again = await clashes(client);
    const sameAgain = identical(again.rows);
    if (sameAgain) {
      // A concurrent call of the same account for the same traveller got here first: the claim stands, and it is theirs to keep.
      await client.query("ROLLBACK");
      mirror();
      return { ok: true, linkId: sameAgain.id, already: true };
    }
    if (again.rows.length > 0) {
      await client.query("ROLLBACK");
      await undo("conflict");
      return { ok: false, reason: "taken" };
    }
    await client.query(
      `INSERT INTO control_plane.trip_person_links
         (id, trip_id, telegram_user_id, participant_username, display_name, role, verified_via, platform)
       VALUES ($1, $2, $3, $4, $5, 'participant', 'group_chat_claim', 'telegram')`,
      [linkId, input.tripId, input.telegramUserId, input.username, input.displayName],
    );
    if (input.promptId) {
      await client.query(
        "UPDATE control_plane.telegram_identity_prompts SET state = 'used', decided_at = $2, claimed_username = $3 WHERE id = $1",
        [input.promptId, at, input.username],
      );
    }
    await client.query("COMMIT");
    mirror();
    return { ok: true, linkId };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    await undo(isUniqueViolation(error) ? "unique" : "error");
    if (isUniqueViolation(error)) return { ok: false, reason: "taken" };
    log(structuredLog("error", "relay.identity_link.claim_failed", { safe_error_code: error instanceof Error ? error.name : "UNKNOWN" }));
    return { ok: false, reason: "failed" };
  } finally {
    client.release();
  }
}

// ── The organizer's side: the list, Release, and the lazy clean-up ──────────────────────────────────────────────────────────

export interface SelfLink {
  id: string;
  /** The traveller's username on the trip site (the key the People panel's rows already carry). */
  username: string;
  name: string | null;
  telegramFirstName: string | null;
  telegramUsername: string | null;
  linkedAt: string;
}

/** The self-made links of a trip: traveller, the person's Telegram first name and @handle, the date. Never an id, a digest or a chat id. */
export async function listSelfLinks(db: pg.Pool, tripId: string): Promise<SelfLink[]> {
  const { rows } = await db.query<{ id: string; participant_username: string; display_name: string | null; created_at: Date; telegram_first_name: string | null; telegram_username: string | null }>(
    `SELECT l.id, l.participant_username, l.display_name, l.created_at, p.telegram_first_name, p.telegram_username
       FROM control_plane.trip_person_links l
       LEFT JOIN LATERAL (
         SELECT telegram_first_name, telegram_username FROM control_plane.telegram_identity_prompts p
          WHERE p.trip_id = l.trip_id AND p.telegram_user_id = l.telegram_user_id AND p.state = 'used'
          ORDER BY p.decided_at DESC NULLS LAST LIMIT 1) p ON true
      WHERE l.trip_id = $1 AND l.platform = 'telegram' AND l.verified_via = 'group_chat_claim' AND l.role = 'participant' AND l.participant_username IS NOT NULL
      ORDER BY l.created_at, l.id`,
    [tripId],
  );
  return rows.map((row) => ({
    id: row.id, username: row.participant_username, name: row.display_name,
    telegramFirstName: row.telegram_first_name, telegramUsername: row.telegram_username, linkedAt: row.created_at.toISOString(),
  }));
}

export type ReleaseResult = { ok: true } | { ok: false; reason: "NOT_FOUND" | "SITE_UNREACHABLE" };

/**
 * Ends one self-made link (D6): the site's id is cleared ONLY if it still equals the id the link held, then the person link is deleted,
 * the traveller is claimable again, and that Telegram account is BLOCKED from prompts on this trip (otherwise its next message would
 * ask it again). Nothing is sent to the released person. The site is cleared first so a site that is down changes nothing: the
 * organizer sees the failure and tries again; a clear is a no-op the second time.
 */
export async function releaseSelfLink(
  db: pg.Pool,
  deps: Pick<IdentityLinkDeps, "site" | "log">,
  input: { tripId: string; linkId: string; now?: Date },
): Promise<ReleaseResult> {
  const at = input.now ?? new Date();
  const found = await db.query<{ telegram_user_id: string; participant_username: string }>(
    `SELECT telegram_user_id, participant_username FROM control_plane.trip_person_links
      WHERE id = $1 AND trip_id = $2 AND platform = 'telegram' AND verified_via = 'group_chat_claim' AND role = 'participant' AND participant_username IS NOT NULL`,
    [input.linkId, input.tripId],
  );
  const link = found.rows[0];
  if (!link) return { ok: false, reason: "NOT_FOUND" };
  const cleared = await deps.site.clearTelegramId(input.tripId, link.participant_username, link.telegram_user_id).catch(() => ({ kind: "unreachable" as const, reason: "THROWN" }));
  // Released only when the site says the claim is cleared or was not held (`ok`), or has no such route (404: an older site never held one).
  // A refusal, an outage, a redirect, anything else: NOT released, and nothing here changes, so the organizer is told and can try again
  // (the site's DELETE clears a claim for any traveller, an organizer included, so a refusal is not an expected answer).
  if (cleared.kind !== "ok" && cleared.kind !== "unavailable") return { ok: false, reason: "SITE_UNREACHABLE" };
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const removed = await client.query(
      "DELETE FROM control_plane.trip_person_links WHERE id = $1 AND trip_id = $2 AND platform = 'telegram' AND verified_via = 'group_chat_claim' AND role = 'participant'",
      [input.linkId, input.tripId],
    );
    if ((removed.rowCount ?? 0) === 0) { await client.query("ROLLBACK"); return { ok: false, reason: "NOT_FOUND" }; }
    await client.query(
      "UPDATE control_plane.telegram_identity_prompts SET state = 'blocked', blocked_until = 'infinity', decided_at = $3 WHERE trip_id = $1 AND telegram_user_id = $2 AND state = 'open'",
      [input.tripId, link.telegram_user_id, at],
    );
    await client.query(
      `INSERT INTO control_plane.telegram_identity_prompts (id, trip_id, telegram_user_id, token_digest, state, expires_at, decided_at, blocked_until)
       VALUES ($1, $2, $3, $4, 'blocked', $5, $5, 'infinity')`,
      [opaque("tip"), input.tripId, link.telegram_user_id, sha256(randomBytes(16).toString("hex")), at],
    );
    await client.query("COMMIT");
    // An organizer's Release, for the new identity record: unassigned, and the organizer's decision stands (a later claim of their own does not undo it).
    identityShadow(db, deps.log ? { log: deps.log } : {}).set(input.tripId, "telegram", link.telegram_user_id, { username: null, decidedBy: "organizer", at });
    return { ok: true };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * AC-19, the half the control plane can see (G2): a self-made link whose traveller is no longer on the site's roster (removed there) is
 * deleted the next time the roster is read, so a link never outlives its traveller. Only on a roster that answered and is not empty.
 */
export async function reconcileSelfLinks(db: pg.Pool, tripId: string, roster: RosterPerson[] | null, now: Date = new Date()): Promise<number> {
  // The same lazy path forgets prompts nobody can use again (cheap: one indexed delete), whether or not the roster answered.
  await purgeStalePrompts(db, tripId, now).catch(() => 0);
  if (!roster || roster.length === 0) return 0;
  const result = await db.query(
    `DELETE FROM control_plane.trip_person_links
      WHERE trip_id = $1 AND platform = 'telegram' AND verified_via = 'group_chat_claim' AND role = 'participant' AND NOT (participant_username = ANY($2::text[]))`,
    [tripId, roster.map((person) => person.username)],
  );
  identityShadow(db).reconcile(tripId, "telegram", ["group_chat_claim"], roster.map((person) => person.username));
  return result.rowCount ?? 0;
}

/** How long an expired or declined prompt row is kept before the lazy clean-up forgets it. Used and blocked rows are never purged here. */
export const PROMPT_KEEP_MS = 30 * 24 * 60 * 60_000;

/**
 * Deletes this trip's prompts that can never matter again: `expired` (asked, never answered) and `declined` ("none of these", or three
 * typed misses) once they are older than 30 days AND their quiet period is over. A `used` prompt is the record the organizer's list reads
 * the person's name and handle from, and a `blocked` one is the Release that keeps an account from being asked again: neither is touched.
 */
export async function purgeStalePrompts(db: pg.Pool, tripId: string, now: Date = new Date()): Promise<number> {
  const result = await db.query(
    `DELETE FROM control_plane.telegram_identity_prompts
      WHERE trip_id = $1 AND state IN ('expired', 'declined') AND created_at < $2 AND (blocked_until IS NULL OR blocked_until < $3)`,
    [tripId, new Date(now.getTime() - PROMPT_KEEP_MS), now],
  );
  return result.rowCount ?? 0;
}

/**
 * The travellers who may be offered (D7, "Who may be offered"): members only, with no Telegram id on the site or in the control plane.
 * `siteHolder` is the traveller the site holds THIS asker's id for: that one is offered although the site has an id on it, because the id
 * is hers (still a member, and still not one that has a link here).
 */
export async function eligibleTravellers(db: pg.Pool, tripId: string, roster: RosterPerson[], siteHolder: string | null = null): Promise<Traveller[]> {
  const linked = await db.query<{ participant_username: string }>(
    "SELECT participant_username FROM control_plane.trip_person_links WHERE trip_id = $1 AND platform = 'telegram' AND participant_username IS NOT NULL",
    [tripId],
  );
  const taken = new Set(linked.rows.map((row) => row.participant_username));
  return roster
    .filter((person) => person.role === "member" && (!person.telegramLinked || person.username === siteHolder) && !taken.has(person.username))
    .map((person) => ({ username: person.username, name: person.name, nameEn: person.nameEn ?? null }));
}

/** Organizers' own private chats for a trip: the owners' (via their Telegram link) and the secondary organizers'. Raw chat ids, never sent on. */
export async function organizerChats(db: pg.Pool, tripId: string): Promise<string[]> {
  const { rows } = await db.query<{ chat_id: string }>(
    `SELECT DISTINCT b.chat_id FROM control_plane.telegram_chat_bindings b
      WHERE b.trip_id = $1 AND b.closed_at IS NULL AND b.platform = 'telegram' AND b.chat_id ~ '^[0-9]{1,20}$'
        AND ('sha256:' || encode(sha256(convert_to(b.chat_id, 'UTF8')), 'hex')) IN (
              SELECT o.telegram_subject_digest FROM control_plane.telegram_organizer_links o
                JOIN control_plane.trip_memberships m ON m.user_id = o.user_id AND m.trip_id = $1 AND m.role IN ('owner', 'organizer') AND m.status = 'active'
              UNION
              SELECT so.telegram_subject_digest FROM control_plane.trip_secondary_organizers so WHERE so.trip_id = $1 AND so.revoked_at IS NULL)`,
    [tripId],
  );
  return rows.map((row) => row.chat_id);
}

// ── The flow ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

interface PromptRow {
  id: string;
  trip_id: string;
  telegram_user_id: string;
  state: string;
  offered: string[];
  suggested: string | null;
  private_chat: boolean;
  telegram_first_name: string | null;
  telegram_username: string | null;
  asked_at: Date | null;
  created_at: Date;
  expires_at: Date;
  attempts: number;
}
const PROMPT_COLUMNS = "id, trip_id, telegram_user_id, state, offered, suggested, private_chat, telegram_first_name, telegram_username, asked_at, created_at, expires_at, attempts";

const START_PAYLOAD = /^ident_([a-f0-9]{16})$/;
const TAP = /^idl:([a-f0-9]{16}):([0-9]{1,3}|x)$/;
const CONTENT_FIELDS = ["text", "caption", "photo", "document", "voice", "audio", "video"] as const;

export class TelegramIdentityLink {
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  /** Per trip and person: "nothing to offer or not our business" for a while, so a chatty person costs no roster read per message. */
  private readonly quiet = new Map<string, number>();
  private readonly pending = new Set<Promise<void>>();
  /** How many times each early return has happened in this process: the only thing a log line says about it (no ids). */
  private readonly counts = new Map<string, number>();

  constructor(private readonly deps: IdentityLinkDeps) {
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => {});
  }

  /**
   * One log line for an early return, carrying a fixed reason and the running count for that reason; never an id. A busy group sends one
   * message after another, so a reason is said at its first occurrence and then when the count reaches a power of two (1, 2, 4, 8, ...):
   * a silent path always leaves a trace, and the trace never grows faster than a reader can use it.
   */
  private counted(event: string, reason: string, why?: string): void {
    // A `why` (a fixed word, like the reason) is part of what is counted: each answer the site gives is said at its own first occurrence.
    const key = `${event}:${reason}:${why ?? ""}`;
    const count = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, count);
    if ((count & (count - 1)) !== 0) return;
    this.log(structuredLog("info", event, { reason, ...(why ? { why } : {}), count }));
  }

  /** A tap that got no useful answer: one counted line with a fixed reason (and, for the site's refusals, a fixed `why`); never an id. */
  private tapRefused(reason: string, why?: string): void { this.counted("relay.identity_link.tap_refused", reason, why); }

  /**
   * The traveller the site holds this sender's id for, when it says (null: it does not, or it names someone who is not on the roster),
   * and the travellers who may be offered because of it.
   */
  private async eligibleFor(tripId: string, userId: string, roster: RosterPerson[]): Promise<{ eligible: Traveller[]; holder: string | null }> {
    const named = (await this.deps.site.telegramHolders(tripId).catch(() => null))?.get(userId) ?? null;
    const holder = named !== null && roster.some((person) => person.username === named) ? named : null;
    return { eligible: await eligibleTravellers(this.deps.db, tripId, roster, holder), holder };
  }

  /** Waits for the group triggers started so far (tests; the poller never waits). */
  async settled(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  private async on(tripId: string): Promise<boolean> {
    try { return await (this.deps.switchOn ?? ((id) => featureEnabled(this.deps.db, id, IDENTITY_SWITCH, this.log)))(tripId); } catch { return false; }
  }

  /**
   * Consumes an update that is the identity link's own and returns true; returns false for everything else, which is then dispatched as
   * before. A group message only STARTS the trigger (on its own promise) and returns false at once. Never throws.
   */
  async handle(update: TelegramUpdate): Promise<boolean> {
    try {
      // First of all, before anything can return: proof that an update reached the identity link, and of what kind. When a group message
      // leaves no other line, this one says whether it ever arrived (a message with no sender counts too).
      const seenType = update.message?.chat?.type;
      this.counted("relay.identity_link.update_seen", update.callback_query ? "callback"
        : seenType === "group" || seenType === "supergroup" ? "group_message"
        : seenType === "private" ? "private_message" : "other");
      const callback = update.callback_query;
      if (callback?.data !== undefined) {
        if (!callback.data.startsWith("idl:")) return false;
        this.spawn("tap", () => this.onTap(callback));
        return true;
      }
      const message = update.message;
      if (!message?.chat || message.from?.id === undefined) return false;
      const chatType = message.chat.type;
      if (chatType === "private") {
        const text = message.text ?? "";
        const start = /^\/start(?:@\w+)?\s+(\S+)\s*$/.exec(text);
        const payload = start?.[1] ? START_PAYLOAD.exec(start[1]) : null;
        if (payload) { this.spawn("start", () => this.onStart(message, payload[1]!)); return true; }
        if (start || text.startsWith("/")) return false;
        // Whether a typed message is ours is decided here, on cheap database reads; what it then asks of Telegram and the trip site runs
        // on its own promise, like every other part of this feature (a slow site never holds the poll loop, which every chat shares).
        const prompt = await this.typedPrompt(message);
        if (!prompt) return false;
        this.spawn("typed", () => this.answerTyped(message, prompt));
        return true;
      }
      if (chatType === "group" || chatType === "supergroup") this.spawn("observe", () => this.observe(message));
      return false;
    } catch (error) {
      this.log(structuredLog("error", "relay.identity_link.failed", { safe_error_code: error instanceof Error ? error.name : "UNKNOWN" }));
      // A tap or a start of ours that blew up is still ours: it is not forwarded to anyone else.
      return update.callback_query?.data?.startsWith("idl:") === true;
    }
  }

  /** Runs one piece of work on its own promise: never awaited by the poll loop, never throws, tracked so tests can wait for it. */
  private spawn(what: string, work: () => Promise<void>): void {
    const running: Promise<void> = work().catch((error) => {
      this.log(structuredLog("warn", "relay.identity_link.work_failed", { what, safe_error_code: error instanceof Error ? error.name : "UNKNOWN" }));
    }).finally(() => { this.pending.delete(running); });
    this.pending.add(running);
  }

  // ── The trigger ────────────────────────────────────────────────────────────────────────────────────────────────────────────

  private humanSender(message: TelegramMessage): { id: string; first_name?: string; last_name?: string; username?: string } | null {
    const from = message.from;
    if (!from || from.id === undefined || from.is_bot === true) return null;
    const id = String(from.id);
    if (!/^[0-9]{1,20}$/.test(id) || id === ANONYMOUS_ADMIN_ID || from.username === "GroupAnonymousBot") return null;
    const raw = message as Record<string, unknown>;
    // A channel post, a message sent as a chat, a forward (any of its fields): not the sender speaking for themselves.
    for (const field of ["sender_chat", "forward_date", "forward_origin", "forward_from", "forward_from_chat", "is_automatic_forward", "via_bot"]) if (raw[field] !== undefined) return null;
    if (!CONTENT_FIELDS.some((field) => raw[field] !== undefined)) return null;
    return { id, ...(from.first_name !== undefined ? { first_name: from.first_name } : {}), ...(from.last_name !== undefined ? { last_name: from.last_name } : {}), ...(from.username !== undefined ? { username: from.username } : {}) };
  }

  private async observe(message: TelegramMessage): Promise<void> {
    const sender = this.humanSender(message);
    const chatId = message.chat?.id === undefined ? "" : String(message.chat.id);
    // Every early return below leaves one counted line with a fixed reason (never an id), so a group that gets no prompt can be told why.
    if (!sender) return this.counted("relay.identity_link.skipped", "not_a_human_sender");
    if (!/^-[0-9]{1,20}$/.test(chatId)) return this.counted("relay.identity_link.skipped", "not_a_bound_group");
    const route = await resolveChatRoute(this.deps.db, chatId);
    if (route.kind !== "companion" || route.platform !== "telegram") return this.counted("relay.identity_link.skipped", "not_a_bound_group");
    const tripId = route.tripId;
    // AC-1: the switch first. Off, unknown or unreadable: nothing below happens (no Telegram call, no gateway call).
    if (!(await this.on(tripId))) return this.counted("relay.identity_link.skipped", "switch_off");
    const key = `${tripId}\u0000${sender.id}`;
    if ((this.quiet.get(key) ?? 0) > this.now()) return this.counted("relay.identity_link.skipped", "quiet");
    if (this.quiet.size > 5000) for (const [stale, until] of this.quiet) if (until <= this.now()) this.quiet.delete(stale);
    const db = this.deps.db;
    // Already someone: a person link on this trip, any role (the organizer, a secondary organizer, an earlier claim).
    if ((await resolveTripPerson(db, tripId, sender.id)) || (await isTripOrganizer(db, tripId, sender.id))) {
      this.quiet.set(key, this.now() + NEGATIVE_CACHE_MS);
      this.counted("relay.identity_link.skipped", "already_linked");
      return;
    }
    const nowDate = new Date(this.now());
    // Blocked (a Release, "none of these"), or asked inside the last 24 hours (AC-2: a second message sends nothing more).
    const recent = await db.query(
      `SELECT 1 FROM control_plane.telegram_identity_prompts
        WHERE trip_id = $1 AND telegram_user_id = $2 AND (blocked_until > $3 OR created_at > $4) LIMIT 1`,
      [tripId, sender.id, nowDate, new Date(this.now() - INVITATION_TTL_MS)],
    );
    if ((recent.rowCount ?? 0) > 0) return this.counted("relay.identity_link.skipped", "recently_asked_or_blocked");
    // An open prompt older than the invitation's life is over: closed here so the person can be asked again (one open prompt per person).
    await db.query(
      "UPDATE control_plane.telegram_identity_prompts SET state = 'expired' WHERE trip_id = $1 AND telegram_user_id = $2 AND state = 'open' AND created_at <= $3",
      [tripId, sender.id, new Date(this.now() - INVITATION_TTL_MS)],
    );
    const groupRecent = await db.query(
      "SELECT 1 FROM control_plane.telegram_identity_prompts WHERE trip_id = $1 AND group_line_at > $2 LIMIT 1",
      [tripId, new Date(this.now() - GROUP_LINE_GAP_MS)],
    );
    const groupLineAllowed = (groupRecent.rowCount ?? 0) === 0;

    const roster = await this.deps.site.roster(tripId);
    // AC-14: no roster, or a roster without `nameEn` on every row (an older site or gateway), and the feature does nothing, silently.
    if (!roster || roster.length === 0 || !roster.every((person) => person.nameEn !== undefined)) { this.quiet.set(key, this.now() + NEGATIVE_CACHE_MS); this.counted("relay.identity_link.skipped", "site_not_ready"); return; }
    await reconcileSelfLinks(db, tripId, roster).catch(() => 0);
    // The site may hold this person's id with no link here (the interview, the agent key): that is a reason to ASK, not to skip. Only an id
    // the site holds for someone who cannot be offered (an organizer, who is never offered, or a traveller another account is linked to)
    // has no valid answer, so asking would only repeat a question nobody can answer.
    const { eligible, holder } = await this.eligibleFor(tripId, sender.id, roster);
    if (holder !== null && !eligible.some((person) => person.username === holder)) { this.quiet.set(key, this.now() + NEGATIVE_CACHE_MS); this.counted("relay.identity_link.skipped", "site_id_not_claimable"); return; }
    if (eligible.length === 0) { this.quiet.set(key, this.now() + NEGATIVE_CACHE_MS); this.counted("relay.identity_link.skipped", "nobody_to_offer"); return; }

    const name = telegramDisplayName({ first_name: sender.first_name, username: sender.username });
    const token = randomBytes(8).toString("hex");
    const promptId = opaque("tip");
    try {
      await db.query(
        `INSERT INTO control_plane.telegram_identity_prompts
           (id, trip_id, telegram_user_id, token_digest, state, telegram_first_name, telegram_username, created_at, expires_at)
         VALUES ($1, $2, $3, $4, 'open', $5, $6, $7, $8)`,
        [promptId, tripId, sender.id, sha256(token), name?.firstName ?? null, name?.username ?? null, nowDate, new Date(this.now() + INVITATION_TTL_MS)],
      );
    } catch (error) {
      if (isUniqueViolation(error)) return; // a concurrent message of the same person made it
      throw error;
    }
    const lang = await tripLanguage(db, tripId);
    // 1. A private chat that already exists: ask there. Telegram refuses (403) for a person who never opened one, and `ok` says so.
    const asked = await this.askPrivately({ promptId, tripId, token, userId: sender.id, from: sender, eligible, lang, holder });
    if (asked) return;
    // 2. The usual case: one invitation line in the group, as a reply to their own message, naming no one.
    const bot = this.deps.botUsername();
    if (!groupLineAllowed || !bot || !/^[A-Za-z0-9_]{3,32}$/.test(bot) || message.message_id === undefined) {
      await db.query("DELETE FROM control_plane.telegram_identity_prompts WHERE id = $1", [promptId]);
      return this.counted("relay.identity_link.skipped", !groupLineAllowed ? "group_line_gap" : "no_bot_username");
    }
    const sent = await this.deps.telegram.sendMessage({
      chatId,
      text: say("groupLine", lang),
      replyTo: String(message.message_id),
      replyMarkup: { inline_keyboard: [[{ text: say("groupButton", lang), url: `https://t.me/${bot}?start=ident_${token}` }]] },
    });
    if (!sent.ok) { await db.query("DELETE FROM control_plane.telegram_identity_prompts WHERE id = $1", [promptId]); return this.counted("relay.identity_link.skipped", "group_line_failed"); }
    await db.query("UPDATE control_plane.telegram_identity_prompts SET group_line_at = $2 WHERE id = $1", [promptId, new Date(this.now())]);
    this.log(structuredLog("info", "relay.identity_link.invited", { via: "group_line" }));
  }

  // ── Showing the question ───────────────────────────────────────────────────────────────────────────────────────────────────

  /** Builds and sends the question to the person's private chat. False when Telegram would not deliver it (they never opened one). */
  private async askPrivately(input: {
    promptId: string; tripId: string; token: string; userId: string;
    from: { first_name?: string; last_name?: string; username?: string }; eligible: Traveller[]; lang: Lang;
    /** The traveller the site holds this person's id for: the suggestion, ahead of any guess from a name. */
    holder?: string | null;
  }): Promise<boolean> {
    const { eligible, lang } = input;
    const suggested = input.holder && eligible.some((person) => person.username === input.holder) ? input.holder : guessTraveller(input.from, eligible);
    const ordered = [...eligible].sort((a, b) => nameFor(a, lang).localeCompare(nameFor(b, lang), lang));
    if (suggested) ordered.sort((a, b) => Number(b.username === suggested) - Number(a.username === suggested));
    const offered = ordered.slice(0, MAX_OFFERED);
    const shown = offered.slice(0, MAX_BUTTONS);
    const title = (await this.tripTitle(input.tripId)) ?? (lang === "he" ? "הטיול" : "this trip");
    const first = telegramDisplayName({ first_name: input.from.first_name, username: input.from.username })?.firstName ?? (lang === "he" ? "שלום" : "there");
    const suggestedPerson = suggested ? offered.find((person) => person.username === suggested) : undefined;
    const rows: InlineKeyboard["inline_keyboard"] = shown.map((person, index) => [{
      text: (suggestedPerson && person.username === suggestedPerson.username ? say("thatsMe", lang, { name: nameFor(person, lang) }) : nameFor(person, lang)).slice(0, 60),
      callback_data: `idl:${input.token}:${index}`,
    }]);
    rows.push([{ text: say("noneOfThese", lang), callback_data: `idl:${input.token}:x` }]);
    const text = suggestedPerson
      ? say("suggestion", lang, { first, name: nameFor(suggestedPerson, lang) })
      : say("question", lang, { first, trip: title });
    const sent = await this.deps.telegram.sendMessage({ chatId: input.userId, text, replyMarkup: { inline_keyboard: rows } });
    if (!sent.ok) return false;
    await this.deps.db.query(
      `UPDATE control_plane.telegram_identity_prompts
          SET offered = $2::jsonb, suggested = $3, private_chat = true, asked_at = $4, expires_at = $5 WHERE id = $1`,
      [input.promptId, JSON.stringify(offered.map((person) => person.username)), suggestedPerson?.username ?? null, new Date(this.now()), new Date(this.now() + QUESTION_TTL_MS)],
    );
    return true;
  }

  /** The trip's own title as the dashboard names it (the title, else its destination), or null. */
  private async tripTitle(tripId: string): Promise<string | null> {
    const { rows } = await this.deps.db.query<{ title: string | null }>("SELECT coalesce(nullif(title, ''), nullif(destination_label, '')) AS title FROM control_plane.trips WHERE id = $1", [tripId]);
    return rows[0]?.title?.trim().slice(0, 120) || null;
  }

  private async prompt(where: string, params: unknown[]): Promise<PromptRow | null> {
    const { rows } = await this.deps.db.query<PromptRow>(`SELECT ${PROMPT_COLUMNS} FROM control_plane.telegram_identity_prompts WHERE ${where} LIMIT 1`, params);
    return rows[0] ?? null;
  }

  private async sendPrivate(userId: string, text: string, replyMarkup?: InlineKeyboard): Promise<void> {
    await this.deps.telegram.sendMessage({ chatId: userId, text, ...(replyMarkup ? { replyMarkup } : {}) }).catch(() => undefined);
  }

  /** Is the person in the trip's group right now? `in`, `out` (every group says so) or `unknown` (anything else): only `in` lets a claim on. */
  private async inGroup(tripId: string, userId: string): Promise<"in" | "out" | "unknown"> {
    const ask = this.deps.telegram.getChatMemberState;
    if (!ask) return "unknown";
    const groups = await this.deps.db.query<{ chat_id: string }>(
      "SELECT chat_id FROM control_plane.telegram_chat_bindings WHERE trip_id = $1 AND platform = 'telegram' AND chat_id ~ '^-[0-9]+$' AND closed_at IS NULL ORDER BY created_at, id",
      [tripId],
    );
    if (groups.rows.length === 0) return "unknown";
    let unknown = false;
    for (const group of groups.rows) {
      const state = await ask.call(this.deps.telegram, group.chat_id, userId);
      if (state === "in") return "in";
      if (state === "unknown") unknown = true;
    }
    return unknown ? "unknown" : "out";
  }

  // ── /start ident_<token> ─────────────────────────────────────────────────────────────────────────────────────────────────────

  private async onStart(message: TelegramMessage, token: string): Promise<void> {
    const userId = String(message.from!.id);
    const chatId = String(message.chat!.id);
    if (userId !== chatId) return; // private chats only; never answered anywhere else
    const prompt = await this.prompt("token_digest = $1", [sha256(token)]);
    const lang0: Lang = prompt ? await tripLanguage(this.deps.db, prompt.trip_id) : "en";
    if (!prompt || !["open", "expired"].includes(prompt.state) || prompt.created_at.getTime() + INVITATION_TTL_MS < this.now()) return void await this.sendPrivate(userId, say("expired", lang0));
    if (prompt.telegram_user_id !== userId) return void await this.sendPrivate(userId, say("notYours", lang0));
    if (!(await this.on(prompt.trip_id))) return void await this.sendPrivate(userId, say("unavailable", lang0));
    const here = await this.inGroup(prompt.trip_id, userId);
    // A start link opened by someone who is not in the group (any more) gets the same line as "none of these"; Telegram trouble gets the retry line.
    if (here === "out") return void await this.sendPrivate(userId, say("askOrganizer", lang0));
    if (here === "unknown") return void await this.sendPrivate(userId, say("cantCheck", lang0));
    const roster = await this.deps.site.roster(prompt.trip_id);
    if (!roster || !roster.every((person) => person.nameEn !== undefined)) return void await this.sendPrivate(userId, say("cantCheck", lang0));
    await reconcileSelfLinks(this.deps.db, prompt.trip_id, roster).catch(() => 0);
    const { eligible, holder } = await this.eligibleFor(prompt.trip_id, userId, roster);
    if (eligible.length === 0) return void await this.sendPrivate(userId, say("askOrganizer", lang0));
    // The question is (re)shown: a fresh 15 minutes, and the row is open again if the question had lapsed.
    await this.deps.db.query("UPDATE control_plane.telegram_identity_prompts SET state = 'open' WHERE id = $1 AND state = 'expired'", [prompt.id]).catch(() => undefined);
    const shown = await this.askPrivately({ promptId: prompt.id, tripId: prompt.trip_id, token, userId, from: message.from ?? {}, eligible, lang: lang0, holder });
    if (!shown) this.log(structuredLog("warn", "relay.identity_link.question_not_delivered", {}));
  }

  // ── The tap ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  private async onTap(callback: NonNullable<TelegramUpdate["callback_query"]>): Promise<void> {
    // First of all: proof that a tap on the identity prompt reached the handler, before any exit below can leave nothing behind.
    this.counted("relay.identity_link.tap_seen", "idl_tap");
    const ack = async (text: string) => { await this.deps.telegram.answerCallbackQuery({ callbackQueryId: callback.id, text }).catch(() => undefined); };
    const parsed = TAP.exec(callback.data ?? "");
    const fromId = callback.from?.id === undefined ? "" : String(callback.from.id);
    if (!parsed || !/^[0-9]{1,20}$/.test(fromId)) { this.tapRefused("bad_callback"); return void await ack(say("notAvailable", "en")); }
    const prompt = await this.prompt("token_digest = $1", [sha256(parsed[1]!)]);
    if (!prompt) { this.tapRefused("no_prompt"); return void await ack(say("expired", "en")); }
    const lang = await tripLanguage(this.deps.db, prompt.trip_id);
    // 1. The subject's own tap, on an open, shown, unexpired question.
    if (prompt.telegram_user_id !== fromId) { this.tapRefused("not_the_asker"); return void await ack(say("notYours", lang)); }
    if (prompt.state !== "open" || !prompt.asked_at || prompt.expires_at.getTime() < this.now()) {
      this.tapRefused("not_open_or_expired");
      if (prompt.state === "open") await this.deps.db.query("UPDATE control_plane.telegram_identity_prompts SET state = 'expired' WHERE id = $1 AND state = 'open'", [prompt.id]).catch(() => undefined);
      return void await ack(say("expired", lang));
    }
    if (!(await this.on(prompt.trip_id))) { this.tapRefused("switch_off"); return void await ack(say("unavailable", lang)); }
    // "None of these": nothing is created, nobody is told, the person is quiet for a week.
    if (parsed[2] === "x") return void await this.decline(prompt, fromId, lang, ack);
    const index = Number(parsed[2]);
    const username = prompt.offered[index];
    // A button index outside what was OFFERED (and shown) is refused, whatever the tap says.
    if (!Number.isInteger(index) || index >= MAX_BUTTONS || typeof username !== "string") { this.tapRefused("bad_index"); return void await ack(say("notAvailable", lang)); }
    await this.claimFromPrompt(prompt, username, fromId, lang, ack);
  }

  private async decline(prompt: PromptRow, userId: string, lang: Lang, ack: (text: string) => Promise<void>): Promise<void> {
    await this.deps.db.query(
      "UPDATE control_plane.telegram_identity_prompts SET state = 'declined', decided_at = $2, blocked_until = $3 WHERE id = $1",
      [prompt.id, new Date(this.now()), new Date(this.now() + DECLINE_QUIET_MS)],
    );
    await ack(say("askOrganizer", lang));
    await this.sendPrivate(userId, say("askOrganizer", lang));
  }

  /** Steps 2 to 7 of the tap, shared by a button and a typed name: the group, the roster, the two writes, the notice, the photos. */
  private async claimFromPrompt(prompt: PromptRow, username: string, userId: string, lang: Lang, ack: (text: string) => Promise<void>, typed = false): Promise<void> {
    const tripId = prompt.trip_id;
    // 2. A live check that the person is in THIS trip's group now.
    const here = await this.inGroup(tripId, userId);
    if (here === "out") { this.tapRefused("left_group"); return void await this.decline(prompt, userId, lang, ack); }
    if (here === "unknown") { this.tapRefused("group_unknown"); return void await ack(say("cantCheck", lang)); }
    // 3. The roster again: the chosen traveller still exists, is a member, and still has no Telegram id.
    const roster = await this.deps.site.roster(tripId);
    if (!roster || !roster.every((person) => person.nameEn !== undefined)) { this.tapRefused("roster_unreadable"); return void await ack(say("cantCheck", lang)); }
    await reconcileSelfLinks(this.deps.db, tripId, roster).catch(() => 0);
    const { eligible, holder } = await this.eligibleFor(tripId, userId, roster);
    const traveller = eligible.find((person) => person.username === username);
    if (!traveller) { this.tapRefused("not_eligible"); return void await this.refreshAfterTaken(prompt, userId, lang, roster, ack); }
    // 4 and 5. The site first, then the control plane; the site write is undone if the second fails.
    const claimed = await claimTraveller(this.deps.db, { site: this.deps.site, log: this.log }, {
      tripId, username, displayName: nameFor(traveller, lang), telegramUserId: userId, promptId: prompt.id, now: new Date(this.now()), siteHolder: holder,
    });
    if (!claimed.ok) {
      if (claimed.reason === "taken") { this.tapRefused("claim_taken"); return void await this.refreshAfterTaken(prompt, userId, lang, roster, ack, username); }
      // Only a real "taken" shows the list again. A site that has not got the switch yet, an older site, or a refusal of this traveller
      // each get their own fixed line and leave the question open: a name that was never taken is never reported as taken.
      if (claimed.reason === "refused") { this.tapRefused("claim_refused", claimed.why); return void await ack(say("notAvailable", lang)); }
      // The site holds this person's id for another traveller: refused, said so, counted; the question stays open for the right name.
      if (claimed.reason === "site_holds_other") {
        this.counted("relay.identity_link.claim_refused", "site_holds_other_traveller");
        await ack(say("notAvailable", lang));
        // A typed name has no tap to answer: the same line goes to the person's private chat instead of nowhere.
        if (typed) await this.sendPrivate(userId, say("notAvailable", lang));
        return;
      }
      // Every other failure: the site's switch, an older site, or one that could not be reached or a claim that could not be written.
      if (claimed.reason === "site_unavailable") this.tapRefused("claim_site_unavailable", claimed.why);
      else if (claimed.reason === "site_not_ready") this.tapRefused("claim_site_not_ready");
      else this.tapRefused("claim_other");
      return void await ack(say(claimed.reason === "site_unavailable" || claimed.reason === "site_not_ready" ? "unavailable" : "cantCheck", lang));
    }
    // 6. The organizers are told once each; the person is told who they are; nothing is posted in the group.
    this.quiet.set(`${tripId}\u0000${userId}`, this.now() + NEGATIVE_CACHE_MS);
    await ack(say("done", lang, { name: nameFor(traveller, lang) }));
    await this.sendPrivate(userId, say("done", lang, { name: nameFor(traveller, lang) }));
    // The same account's repeat of a claim already made (a double tap): they are told again, and nothing else is done a second time.
    if (claimed.already) return;
    await this.noticeOrganizers(prompt, traveller, lang).catch((error) => this.log(structuredLog("warn", "relay.identity_link.notice_failed", { safe_error_code: error instanceof Error ? error.name : "UNKNOWN" })));
    // 7. The relay's cached site settings are dropped, and the photos it still remembers are credited (best effort; the claim stands).
    this.deps.dropTripConfig?.(tripId);
    try {
      const ids = this.deps.recentGuestPhotos?.(tripId, userId) ?? [];
      const credited = ids.length > 0 ? await this.deps.site.creditPhotos(tripId, username, ids) : 0;
      this.log(structuredLog("info", "relay.identity_link.claimed", { photos_credited: credited }));
    } catch {
      this.log(structuredLog("warn", "relay.identity_link.credit_failed", {}));
    }
  }

  /** A name that was just taken, or no longer eligible: the person is shown the refreshed list (or told to ask the organizer if it is empty). */
  private async refreshAfterTaken(prompt: PromptRow, userId: string, lang: Lang, roster: RosterPerson[], ack: (text: string) => Promise<void>, refused?: string): Promise<void> {
    const found = await this.eligibleFor(prompt.trip_id, userId, roster);
    const holder = found.holder;
    // The name the claim was just refused for is taken, whatever the control plane's links say yet: the site answers `taken` a moment BEFORE
    // the winner's link is committed here, so a list read from the links alone could offer it again (a race AC-9 used to win only by timing).
    // EXCEPT the asker's own traveller (the one the site holds HER id for): that name is hers, a `taken` for it means the claim's re-read of the
    // site failed, not that someone else has it, and it stays on her list as it always did.
    const eligible = refused === undefined || refused === holder ? found.eligible : found.eligible.filter((traveller) => traveller.username !== refused);
    await ack(say("taken", lang));
    if (eligible.length === 0) return void await this.sendPrivate(userId, say("askOrganizer", lang));
    // A fresh question on the same token: the prompt row keeps its life, its offered list changes.
    const name = { first_name: prompt.telegram_first_name ?? undefined, ...(prompt.telegram_username ? { username: prompt.telegram_username } : {}) };
    await this.reshow(prompt, userId, eligible, name, lang, holder);
  }

  private async reshow(prompt: PromptRow, userId: string, eligible: Traveller[], from: { first_name?: string; username?: string }, lang: Lang, holder: string | null = null): Promise<void> {
    // The token is not stored raw: a re-shown question needs a token the buttons can carry, so the digest is replaced with a new one.
    const token = randomBytes(8).toString("hex");
    await this.deps.db.query("UPDATE control_plane.telegram_identity_prompts SET token_digest = $2 WHERE id = $1", [prompt.id, sha256(token)]);
    await this.askPrivately({ promptId: prompt.id, tripId: prompt.trip_id, token, userId, from, eligible, lang, holder });
  }

  private async noticeOrganizers(prompt: PromptRow, traveller: Traveller, lang: Lang): Promise<void> {
    const chats = await organizerChats(this.deps.db, prompt.trip_id);
    const payload = {
      first_name: prompt.telegram_first_name, username: prompt.telegram_username, traveller: nameFor(traveller, lang), language: lang,
      trip_title: await this.tripTitle(prompt.trip_id),
    };
    for (const chat of chats) {
      await this.deps.db.query(
        `INSERT INTO control_plane.notification_outbox
           (id, trip_id, kind, recipient, payload, signup_request_id, notification_type, adapter, state)
         VALUES ($1, $2, $3, $4, $5::jsonb, NULL, $3, 'control-plane', 'pending')`,
        [opaque("notif"), prompt.trip_id, IDENTITY_NOTICE_TYPE, chat, JSON.stringify(payload)],
      );
    }
  }

  // ── A typed name ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * A person with an open question types a traveller's name instead of tapping (a button is a shortcut, not syntax). Only in a private
   * chat that is NOT already routed to a trip or an interview (decision G5: a typed word must never be taken from a companion DM), and
   * only from the chat's own person. `typedPrompt` decides whether the message is this exchange's; `answerTyped` does the rest.
   */
  private async typedPrompt(message: TelegramMessage): Promise<PromptRow | null> {
    const userId = String(message.from!.id);
    if (String(message.chat!.id) !== userId || typeof message.text !== "string" || !message.text.trim()) return null;
    // The switch is part of this one read, and it is the FIRST thing that can say no: with the switch off for a trip its prompt is not
    // returned, so the route lookup and everything after it never run. The read itself is on a partial index over open prompts only, which
    // is empty while the feature is off everywhere, so a private text costs one trivial lookup and nothing else.
    const prompt = await this.prompt(
      `telegram_user_id = $1 AND state = 'open' AND asked_at IS NOT NULL AND expires_at > $2
         AND control_plane.feature_enabled(trip_id, '${IDENTITY_SWITCH}') IS TRUE ORDER BY asked_at DESC`,
      [userId, new Date(this.now())],
    );
    if (!prompt) return null;
    if ((await resolveChatRoute(this.deps.db, userId)).kind !== "unbound") return null;
    return prompt;
  }

  private async answerTyped(message: TelegramMessage, prompt: PromptRow): Promise<void> {
    const userId = String(message.from!.id);
    const lang = await tripLanguage(this.deps.db, prompt.trip_id);
    const ack = async (text: string) => { await this.sendPrivate(userId, text); };
    const roster = await this.deps.site.roster(prompt.trip_id);
    if (!roster || !roster.every((person) => person.nameEn !== undefined)) { await ack(say("cantCheck", lang)); return; }
    const { eligible, holder } = await this.eligibleFor(prompt.trip_id, userId, roster);
    const offered = prompt.offered.slice(0, MAX_OFFERED).map((username) => eligible.find((person) => person.username === username)).filter((person): person is Traveller => Boolean(person));
    const matched = matchTyped(message.text ?? "", offered);
    if (matched) {
      // `ack` for the tap's own answer is the private message here; the done line is sent by the shared path.
      await this.claimFromPrompt(prompt, matched, userId, lang, async () => undefined, true);
      return;
    }
    const attempts = prompt.attempts + 1;
    if (attempts >= MAX_TYPED_MISSES) {
      await this.deps.db.query("UPDATE control_plane.telegram_identity_prompts SET attempts = $2 WHERE id = $1", [prompt.id, attempts]);
      await this.decline(prompt, userId, lang, async () => undefined);
      return;
    }
    await this.deps.db.query("UPDATE control_plane.telegram_identity_prompts SET attempts = $2 WHERE id = $1", [prompt.id, attempts]);
    await ack(say("noMatch", lang));
    if (eligible.length > 0) {
      const name = { first_name: prompt.telegram_first_name ?? undefined, ...(prompt.telegram_username ? { username: prompt.telegram_username } : {}) };
      await this.reshow({ ...prompt, attempts }, userId, eligible, name, lang, holder);
    }
  }
}
