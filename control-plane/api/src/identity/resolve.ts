/**
 * THE ONE RESOLVER (single-message-identity project, PR 2 of 8; spec section 4, build order step 2).
 *
 * `resolveIdentity(db, tripId, channel, senderKey)` answers "which traveller is this sender on this trip, and when were they last seen"
 * from `control_plane.trip_identities` (migration 20261216100000), for Telegram, WhatsApp and the web chat alike. It is a PURE READ: it
 * writes nothing. The bot's inbound line and the web chat's resolver still do not read its answer (`shadowCompare`, by the dual-read wrapper in
 * `shadow.ts`, logs the difference and returns the OLD answer; PR 6b changes that). Since PR 6a three consumers read it, but only through
 * `identity/read.ts` and only with the trip's `single_identity_read` switch on (the photo saver, the site's photo credit, the People tile); with every
 * trip's `single_identity` / `single_identity_read` switches off behaviour is exactly as before.
 * The old resolvers (`resolveTripPerson`, `resolveWhatsAppPerson`) are untouched and still the authority; `shadowCompare` below is how the
 * two are checked against each other before any read is flipped. The rows it reads are written by `write.ts` (also PR 3), shadowing the old
 * write sites, only with the switch on. No backfill yet (PR 4), so a trip's existing links are `person_missing_in_new` until then.
 *
 * THE FOUR ANSWERS. The result is a tagged union, never a bare null, so the cases a caller must treat differently cannot be confused:
 *   `disabled`   the trip's `single_identity` switch is not on (or could not be read: `featureEnabled` fails OFF). The caller keeps the old path.
 *   `rejected`   the call itself was malformed (an unknown channel, a sender key whose shape does not belong to its channel, an empty trip).
 *                Decided in code BEFORE any query, so a hostile or mistaken key never reaches the database.
 *   `none`       no record of this sender, and (Telegram) no organizer record either. Fail safe: unknown is nobody.
 *   `found`      a record. `identity.username` is the roster username only when there IS a person to call by name; otherwise null,
 *                with `noPersonReason` saying why (undecided / ignored / left / removed / unprovenanced). The one exception is the owner's
 *                own "me" link (WhatsApp, an account and `dashboard_code`, no traveller): a person with `username` null AND
 *                `noPersonReason` null, whose role is the account's (PR 4; the old resolver answers it the same way).
 * A database error on the record read is NOT turned into `none`: it propagates, as it does in `resolveWhatsAppPerson`, because nobody
 * is resolved on a guess and a swallowed failure would read as "unknown sender". Only the switch read fails soft (to `disabled`).
 *
 * FAIL-SAFE RULES, carried over from the old resolvers and stated once:
 *   - ignored or left            no person (no username, no display name, no role). The row's times are still reported.
 *   - a removed member           no person. The roster lives on the trip site, so "removed" is known here two ways: the row's
 *                                `account_user_id` no longer holds an ACTIVE membership of the trip, or the caller supplies the
 *                                active roster (`options.roster`) and the username is not on it. (Removing a member also deletes
 *                                their rows, as it does for `trip_person_links` today; this is the second wall.)
 *   - a demoted / unlinked       Telegram only: a revoked organizer link for the sender with no live one reads as `participant`,
 *     organizer                  with `unlinked: true`, and `lineUsername` returns null (the bot puts no username line on its turn).
 *   - no provenance              a row that names a username with no known `verified_via` / `decided_by` is no person (the table's own
 *                                CHECK forbids it; this is the second wall, so "unknown ranks lowest" is not reachable by omission).
 *
 * ROLE IS DERIVED NOW, never stored (the table has no role column, on purpose):
 *   telegram    organizer            a LIVE `telegram_organizer_trip_links` row for the sender's digest whose user holds an ACTIVE `owner`
 *                                    membership (the second proof of `isMainTripOrganizer`; the stored person-link role is NOT read);
 *               secondary_organizer  a live `trip_secondary_organizers` record (organizer-trips.ts), with or without an identity row;
 *               participant          a person with neither.
 *   whatsapp    the row's account's ACTIVE membership: owner -> organizer, organizer -> secondary_organizer, otherwise (and with no
 *               account) participant, exactly as `resolveWhatsAppPerson`.
 *   web         the account's membership when the row has one, otherwise participant.
 * The Telegram role is the second proof of `isMainTripOrganizer`, NOT the stored `trip_person_links.role`, so it can differ from
 * `resolveTripPerson` in BOTH directions: lower (an organizer written only by the interview, with no live per-trip organizer link reads
 * `participant`) and higher (a stored `participant`, for instance a group claim, whose Telegram account also holds a live owner link
 * reads `organizer`, as `isMainTripOrganizer` already says it is). Both show up in `diffIdentity` as `role_differs`; neither is hidden.
 * A main organizer's role rides on a PERSON: an undecided or absent Telegram row answers no organizer, as the old resolver does.
 *
 * THE CONFLICT RULE (owner decision 2026-12-16: organizer > self-claim > inference; between two organizer decisions the later wins; an
 * ignore an organizer set is lifted only by an organizer). A resolver reading ONE row per (trip, channel, sender) has no two candidates
 * to arbitrate: the unique index already makes the row the single answer, and the WRITER (a later PR) is what chooses. So the rule is
 * exported here as pure functions the writer must use (`decisionRank`, `decisionSupersedes`, `mayLiftIgnore`), and the resolver applies
 * the part that IS a read: a decision whose `decided_by` is not one of the four known values has no rank and names no person.
 *
 * PRIVACY. The result never carries a sender key, a phone number, a `wa_`/`webu_`/`tid_` value or a chat id. `displayName` is the trip name
 * (or, for an undecided sender, the channel name the sender chose); a value that looks like a key or a phone number, or contains the key,
 * is withheld (null), because that name is typed by the sender. Nothing is logged here; `shadowLogLine` builds one line from fixed words.
 */
import type pg from "pg";
import { featureEnabled } from "../feature-switches.js";
import { digestTelegramId } from "../identity.js";
import { SECONDARY_ORGANIZER_ROLE, secondaryOrganizerName } from "../organizer-trips.js";
import { structuredLog } from "../redaction.js";

type Queryable = Pick<pg.Pool, "query">;

/** The per-trip switch (shared/feature-switches.js). Read through `featureEnabled`, as every identity switch is: off for anything unreadable. */
export const SINGLE_IDENTITY_SWITCH = "single_identity";

/** The site's own shape for a roster username (`PARTICIPANT_NAME_PATTERN` in server/server.js, `PARTICIPANT_USERNAME` in the gateway). A web identity row must carry one. */
export const SITE_USERNAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const IDENTITY_CHANNELS = ["telegram", "whatsapp", "web"] as const;
export type IdentityChannel = (typeof IDENTITY_CHANNELS)[number];

/** The shape of a sender key per channel: the same three patterns as the table's `trip_identities_sender_shape` CHECK (a test pins them). */
export const SENDER_KEY_SHAPES: Readonly<Record<IdentityChannel, RegExp>> = Object.freeze({
  telegram: /^[0-9]{1,20}$/,
  whatsapp: /^wa_[0-9a-f]{32}$/,
  web: /^webu_[0-9a-f]{32}$/,
});

export type IdentityRole = "organizer" | typeof SECONDARY_ORGANIZER_ROLE | "participant";
export type IdentityState = "seen" | "left" | "ignored";
export type DecidedBy = "organizer" | "self" | "system" | "site";
export type NoPersonReason = "undecided" | "ignored" | "left" | "removed" | "unprovenanced";

export interface ResolvedIdentity {
  /** `identity`: a `trip_identities` row. `organizer_record`: a Telegram sender with no row who is a live secondary organizer. */
  source: "identity" | "organizer_record";
  /** The roster username: set only when there is a person to call by name. */
  username: string | null;
  /** The trip name to call them; null for ignored / left / removed and for a name that looks like an id or a phone number. */
  displayName: string | null;
  /** Derived now (see the module comment); null when there is no person and no organizer fact. */
  role: IdentityRole | null;
  /** Telegram: a demoted organizer. The person stays named, but `lineUsername` is null for them. */
  unlinked: boolean;
  /** Why `username` is null (or, for a row naming nobody, why not); null when a person is resolved. */
  noPersonReason: NoPersonReason | null;
  state: IdentityState | null;
  firstSeenAt: string | null;
  lastSeenAt: string | null;
  lastPhotoAt: string | null;
  decidedBy: DecidedBy | null;
  verifiedVia: string | null;
}

export type IdentityResult =
  | { kind: "disabled" }
  | { kind: "rejected"; reason: "trip" | "channel" | "sender_key" }
  | { kind: "none" }
  | { kind: "found"; identity: ResolvedIdentity };

export interface ResolveOptions {
  /**
   * The trip's ACTIVE roster usernames, when the caller has them (the site is the roster's owner; the control plane has no copy). When
   * given, a named username that is not on it resolves to nobody (`removed`). Omitted = the account-membership check alone.
   */
  roster?: ReadonlySet<string> | readonly string[] | null | undefined;
  log?: (line: string) => void;
}

const DECIDERS: readonly DecidedBy[] = ["organizer", "self", "system", "site"];
const MAX_TRIP_ID = 200;

// ── The conflict rule, as pure functions the writer will use ─────────────────────────────────────────────────────────

/**
 * Rank of a decision: organizer and site (the site's Photo senders page IS an organizer acting) 3, self-claim 2, inference 1.
 * Anything else, including null and a value the code has never heard of, is 0: unknown ranks lowest, never highest.
 */
export function decisionRank(decidedBy: unknown): 0 | 1 | 2 | 3 {
  return decidedBy === "organizer" || decidedBy === "site" ? 3 : decidedBy === "self" ? 2 : decidedBy === "system" ? 1 : 0;
}

export interface Decision { decidedBy: unknown; decidedAt: Date | string | number | null | undefined }

const millis = (value: Decision["decidedAt"]): number | null => {
  if (value === null || value === undefined) return null;
  const at = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(at) ? at : null;
};

/**
 * Does `incoming` replace `existing`? Higher rank wins; the same rank, the strictly LATER decision wins (so a replayed write with equal
 * values changes nothing); an incoming decision with no rank never wins (it cannot be placed in the order), and neither does one with
 * no readable time against an existing one of the same rank. With nothing existing, any ranked decision wins.
 */
export function decisionSupersedes(incoming: Decision, existing: Decision | null | undefined): boolean {
  const rank = decisionRank(incoming.decidedBy);
  if (rank === 0) return false;
  if (!existing) return true;
  const held = decisionRank(existing.decidedBy);
  if (rank !== held) return rank > held;
  const at = millis(incoming.decidedAt);
  const heldAt = millis(existing.decidedAt);
  if (at === null) return false;
  if (heldAt === null) return true;
  return at > heldAt;
}

/** An `ignored` an organizer (or the site, acting for one) set is lifted only by an organizer; any other ignore by any ranked decision. */
export function mayLiftIgnore(ignoredDecidedBy: unknown, liftingDecidedBy: unknown): boolean {
  const lifting = decisionRank(liftingDecidedBy);
  if (lifting === 0) return false;
  return decisionRank(ignoredDecidedBy) === 3 ? lifting === 3 : true;
}

// ── Display names ────────────────────────────────────────────────────────────────────────────────────────────────────

const KEY_LOOKING = /(?:wa|webu|tid)_[0-9a-f]{32}/i;
/** Seven or more digits, with the separators a phone number has between them. */
const PHONE_LOOKING = /(?:\+?\d[\s().-]*){7,}/;

/**
 * A name safe to return, or null. The sender typed the channel name of an undecided sender, so it is withheld when it IS or CONTAINS the
 * sender's key, looks like an opaque id of this system, or looks like a phone number. Everything else is returned trimmed.
 */
export function safeDisplayName(value: unknown, senderKey: string): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim();
  if (name.length === 0 || name.length > 80) return null;
  if (senderKey && name.includes(senderKey)) return null;
  if (KEY_LOOKING.test(name) || PHONE_LOOKING.test(name)) return null;
  return name;
}

// ── The resolver ─────────────────────────────────────────────────────────────────────────────────────────────────────

interface Row {
  participant_username: string | null;
  display_name: string | null;
  verified_via: string | null;
  decided_by: string | null;
  state: string;
  first_seen_at: Date;
  last_seen_at: Date;
  last_photo_at: Date | null;
  account_user_id: string | null;
  membership_role: string | null;
}

const iso = (value: Date | string | null | undefined): string | null => {
  if (value === null || value === undefined) return null;
  const at = value instanceof Date ? value : new Date(value);
  return Number.isFinite(at.getTime()) ? at.toISOString() : null;
};

const membershipRole = (role: string | null): IdentityRole =>
  role === "owner" ? "organizer" : role === "organizer" ? SECONDARY_ORGANIZER_ROLE : "participant";

interface TelegramFacts { mainOrganizer: boolean; revokedOnly: boolean; secondary: { displayName: string | null } | null }

async function telegramFacts(db: Queryable, tripId: string, senderKey: string): Promise<TelegramFacts> {
  const digest = digestTelegramId(senderKey);
  const { rows } = await db.query<{ main_organizer: boolean; revoked_only: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM control_plane.telegram_organizer_trip_links l
                      JOIN control_plane.trip_memberships m ON m.user_id = l.user_id AND m.trip_id = l.trip_id
                     WHERE l.trip_id = $1 AND l.telegram_subject_digest = $2 AND l.revoked_at IS NULL
                       AND m.role = 'owner' AND m.status = 'active') AS main_organizer,
            (EXISTS (SELECT 1 FROM control_plane.telegram_organizer_trip_links r
                      WHERE r.trip_id = $1 AND r.telegram_subject_digest = $2 AND r.revoked_at IS NOT NULL)
             AND NOT EXISTS (SELECT 1 FROM control_plane.telegram_organizer_trip_links l
                              WHERE l.trip_id = $1 AND l.telegram_subject_digest = $2 AND l.revoked_at IS NULL)) AS revoked_only`,
    [tripId, digest],
  );
  return {
    mainOrganizer: rows[0]?.main_organizer === true,
    revokedOnly: rows[0]?.revoked_only === true,
    secondary: await secondaryOrganizerName(db as pg.PoolClient, tripId, senderKey),
  };
}

export async function resolveIdentity(
  db: Queryable,
  tripId: string,
  channel: string,
  senderKey: string,
  options: ResolveOptions = {},
): Promise<IdentityResult> {
  // Shape first, before any query: a malformed call never reaches the database, and is not mistaken for an unknown sender.
  if (typeof tripId !== "string" || tripId.length === 0 || tripId.length > MAX_TRIP_ID) return { kind: "rejected", reason: "trip" };
  if (!(IDENTITY_CHANNELS as readonly string[]).includes(channel)) return { kind: "rejected", reason: "channel" };
  const kind = channel as IdentityChannel;
  if (typeof senderKey !== "string" || !SENDER_KEY_SHAPES[kind].test(senderKey)) return { kind: "rejected", reason: "sender_key" };

  if (!(await featureEnabled(db, tripId, SINGLE_IDENTITY_SWITCH, options.log))) return { kind: "disabled" };

  const { rows } = await db.query<Row>(
    `SELECT i.participant_username, i.display_name, i.verified_via, i.decided_by, i.state, i.first_seen_at, i.last_seen_at, i.last_photo_at,
            i.account_user_id,
            (SELECT m.role FROM control_plane.trip_memberships m
              WHERE m.trip_id = i.trip_id AND m.user_id = i.account_user_id AND m.status = 'active'
              ORDER BY (m.role = 'owner') DESC, (m.role = 'organizer') DESC LIMIT 1) AS membership_role
       FROM control_plane.trip_identities i
      WHERE i.trip_id = $1 AND i.channel = $2 AND i.sender_key = $3
      LIMIT 1`,
    [tripId, kind, senderKey],
  );
  const row = rows[0];
  const tg = kind === "telegram" ? await telegramFacts(db, tripId, senderKey) : null;

  if (!row) {
    // No record. A Telegram sender who is a live secondary organizer is still that (the old resolver answers it with no person row too).
    if (tg?.secondary) {
      return { kind: "found", identity: {
        source: "organizer_record", username: null, displayName: safeDisplayName(tg.secondary.displayName, senderKey), role: SECONDARY_ORGANIZER_ROLE,
        unlinked: false, noPersonReason: "undecided", state: null, firstSeenAt: null, lastSeenAt: null, lastPhotoAt: null, decidedBy: null, verifiedVia: null,
      } };
    }
    return { kind: "none" };
  }

  const state: IdentityState | null = row.state === "seen" || row.state === "left" || row.state === "ignored" ? row.state : null;
  const decidedBy = (DECIDERS as readonly string[]).includes(row.decided_by ?? "") ? (row.decided_by as DecidedBy) : null;
  const base = {
    source: "identity" as const,
    state,
    firstSeenAt: iso(row.first_seen_at),
    lastSeenAt: iso(row.last_seen_at),
    lastPhotoAt: iso(row.last_photo_at),
    decidedBy,
    verifiedVia: row.verified_via,
  };
  const nobody = (reason: NoPersonReason, role: IdentityRole | null = null, displayName: string | null = null): IdentityResult => ({
    kind: "found",
    identity: { ...base, username: null, displayName, role, unlinked: false, noPersonReason: reason },
  });

  // An unknown state is no person (the table's CHECK allows three; anything else is a row this code has never seen).
  if (state === null) return nobody("unprovenanced");
  if (state === "ignored") return nobody("ignored");
  if (state === "left") return nobody("left");

  const username = row.participant_username;
  if (username === null && kind === "whatsapp" && row.account_user_id !== null && row.verified_via === "dashboard_code") {
    // THE OWNER'S OWN "ME" LINK (PR 4): a dashboard code redeemed in a private chat, linked to an ACCOUNT, with no roster traveller to name. The old
    // resolver answers it as a person-less sender (username "", no name) whose role comes from the account's membership; so does this. Both an
    // account AND `dashboard_code` are required: a username-less row with neither is still just undecided. An account with no active membership
    // is removed, as for a named row. The row's stored name, if any, is NOT returned: nobody is guessed to be a roster person, and a sighting may
    // have written the sender's own push name onto it.
    if (row.membership_role === null) return nobody("removed");
    return {
      kind: "found",
      identity: { ...base, username: null, displayName: null, role: membershipRole(row.membership_role), unlinked: false, noPersonReason: null },
    };
  }
  if (username === null) {
    // Undecided: only the cleaned channel name, and an organizer fact a Telegram sender has on its own.
    // Only a secondary organizer: with no person the old resolver answers a main organizer with nothing either (their role rides on a person).
    const role = tg?.secondary ? SECONDARY_ORGANIZER_ROLE : null;
    return nobody("undecided", role, safeDisplayName(row.display_name, senderKey));
  }

  // A named traveller must say how and by whom it was decided, and by a decider this code ranks.
  if (row.verified_via === null || decisionRank(row.decided_by) === 0) return nobody("unprovenanced");
  // Removed: the account holds no active membership any more, or the caller's active roster does not list the username.
  if (row.account_user_id !== null && row.membership_role === null) return nobody("removed");
  const roster = options.roster;
  if (roster && !(roster instanceof Set ? roster.has(username) : (roster as readonly string[]).includes(username))) return nobody("removed");

  let role: IdentityRole;
  if (kind === "telegram") role = tg?.mainOrganizer ? "organizer" : tg?.secondary ? SECONDARY_ORGANIZER_ROLE : "participant";
  else role = membershipRole(row.membership_role);

  return {
    kind: "found",
    identity: {
      ...base,
      username,
      displayName: safeDisplayName(row.display_name, senderKey),
      role,
      // A demoted organizer: revoked organizer link, no live one. Only a person can be "unlinked"; the role above already reads as participant.
      unlinked: kind === "telegram" && tg?.revokedOnly === true,
      noPersonReason: null,
    },
  };
}

/** The username to put on the bot's inbound line, or null: a person with no demotion. (Same rule as companion-gate's `person?.unlinked ? null : ...`.) */
export function lineUsername(result: IdentityResult): string | null {
  return result.kind === "found" && !result.identity.unlinked ? result.identity.username : null;
}

// ── Shadow / diff helper for dual-read (spec section 7, step 3) ─────────────────────────────────────────────────────────

/** What `resolveTripPerson` / `resolveWhatsAppPerson` return for a person (their common fields); null for nobody. */
export interface OldResolverPerson {
  username?: string | null | undefined;
  displayName?: string | null | undefined;
  role?: string | null | undefined;
  unlinked?: boolean | undefined;
}

export type DiffKind =
  | "person_missing_in_new"
  | "person_missing_in_old"
  | "username_differs"
  | "role_differs"
  | "display_name_differs"
  | "unlinked_differs";

export type NewAnswerReason = NoPersonReason | "no_record" | "disabled" | "rejected";

export interface IdentityDiff {
  channel: string;
  /** `not_compared`: the switch is off or the call was malformed, so nothing was set against the old answer. */
  outcome: "match" | "differs" | "not_compared";
  /** Fixed words only; never a name, a username or an id. */
  kinds: DiffKind[];
  /** Why the new answer has no person, when it has none (also `disabled` / `rejected`). */
  newReason: NewAnswerReason | null;
}

const blank = (value: string | null | undefined): string | null => (typeof value === "string" && value.length > 0 ? value : null);

/**
 * Sets the old resolver's answer against the new one and returns the difference as kinds. PURE. An old answer is "a person" when it is
 * non-null (an old secondary organizer has the empty username `""`, which is normalised to none before comparing); the new one is a person
 * when it names a username or carries an organizer role.
 */
export function diffIdentity(channel: string, old: OldResolverPerson | null | undefined, result: IdentityResult): IdentityDiff {
  if (result.kind === "disabled") return { channel, outcome: "not_compared", kinds: [], newReason: "disabled" };
  if (result.kind === "rejected") return { channel, outcome: "not_compared", kinds: [], newReason: "rejected" };
  const id = result.kind === "found" ? result.identity : null;
  const newPresent = id !== null && (id.username !== null || id.role !== null);
  const oldPresent = old !== null && old !== undefined;
  const newReason: NewAnswerReason | null = newPresent ? null : id ? (id.noPersonReason ?? "undecided") : "no_record";
  const kinds: DiffKind[] = [];
  if (oldPresent && !newPresent) kinds.push("person_missing_in_new");
  else if (!oldPresent && newPresent) kinds.push("person_missing_in_old");
  else if (oldPresent && id) {
    if (blank(old.username) !== id.username) kinds.push("username_differs");
    if ((old.role ?? null) !== id.role) kinds.push("role_differs");
    if (blank(old.displayName) !== id.displayName) kinds.push("display_name_differs");
    if ((old.unlinked === true) !== id.unlinked) kinds.push("unlinked_differs");
  }
  return { channel, outcome: kinds.length === 0 ? "match" : "differs", kinds, newReason };
}

/**
 * Runs `resolveIdentity` for the same sender the old resolver was asked about and diffs the two. The OLD answer is passed in (the caller
 * already has it and keeps returning it): this helper never calls an old resolver and never changes which answer is used. A trip with the
 * switch off costs one switch read and answers `not_compared`.
 */
export async function shadowCompare(
  db: Queryable,
  tripId: string,
  channel: string,
  senderKey: string,
  old: OldResolverPerson | null | undefined,
  options: ResolveOptions = {},
): Promise<IdentityDiff> {
  return diffIdentity(channel, old, await resolveIdentity(db, tripId, channel, senderKey, options));
}

/** One log line for a difference: the channel, the kinds and the reason, all fixed words. No trip, key, username or name. `null` when there is nothing to say. */
export function shadowLogLine(diff: IdentityDiff): string | null {
  if (diff.outcome !== "differs") return null;
  return structuredLog("warn", "identity.shadow_diff", { channel: diff.channel, kinds: diff.kinds, reason: diff.newReason });
}
