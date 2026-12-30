/**
 * THE WRITERS OF `control_plane.trip_identities` (single-message-identity project, PR 3 of 8; spec section 4 and 8, build order step 3).
 *
 * Every function here writes the new table and ONLY the new table. None of them is the authority for anything yet: the old resolvers
 * answer, the old tables are written exactly as before, and a later PR calls these from the existing write sites inside a best-effort
 * wrapper (`shadow.ts`) so a failure here can never change the old path. With a trip's `single_identity` switch off, EVERY writer below
 * answers `disabled` after one switch read and writes nothing (`clearForRemoval` is the one deliberate exception, see it).
 *
 * RESULTS ARE TAGGED, never a raw pg error: `disabled`, `rejected` (a malformed call, decided in code before any query, or a value the table's
 * own CHECK would refuse), `written`, `unchanged` (a replay with equal values, a row that does not exist and so cannot be ignored, a
 * throttled sighting), `superseded` (the conflict rule refused: a higher decision holds, or an organizer's ignore), `taken` (the one-live-
 * row-per-traveller index: another sender of this channel already is that traveller). Any OTHER database error propagates to the caller.
 *
 * THE CONFLICT RULE (owner decision 2026-12-16), applied with the pure functions `resolve.ts` exports (`decisionSupersedes`, `mayLiftIgnore`):
 * organizer and site beat self-claim beats system inference; between two decisions of one rank the strictly LATER `decided_at` wins; an ignore
 * an organizer (or the site, acting for one) set is lifted only by an organizer or the site; a decision with no rank never wins. Writers run
 * in one transaction under a per-trip advisory lock of their own (`trip-identity:<trip>`; NOT the lock `claimTraveller` takes, which guards the old tables), so two
 * writers of one fact serialise. `removeMember` takes the same lock before it clears a removed member's rows, and a writer refuses a username whose redeemed invite
 * was revoked and that no person has accepted since (no REDEEMED invite, no password credential; an `unused` or `expired` invite is an offer, not a person)
 * (`superseded` / `removed`). `removeMember` also records the removed usernames in `trip_removed_usernames` (PR 5), so a member who had only a trip PASSWORD
 * is refused the same way. It does NOT catch a mirror that carries an `accountUserId` instead of a username: a mirror queued before such a removal can still recreate that row.
 *
 * WHAT A RELEASE AND A LIFT LEAVE BEHIND (decisions, in the handover). An UNASSIGN (`username: null`) keeps its `decided_by` / `decided_at`: the
 * organizer's Release is a decision, and a person's own later claim (rank 2) does not undo it (the old path blocks that sender's prompts for
 * ever; only a later organizer decision re-assigns). Lifting an IGNORE with no name clears the decision altogether (the old path unblocks).
 *
 * PRIVACY. Nothing here logs; a sender key, a username or a name is never put in a result. `displayName` is stored trimmed (1..80), and only
 * for an undecided sender (a sighting) or a decided one (the trip name); an ignored sender keeps none.
 */
import { randomBytes } from "node:crypto";
import type pg from "pg";
import { featureEnabled } from "../feature-switches.js";
import {
  IDENTITY_CHANNELS, SENDER_KEY_SHAPES, SINGLE_IDENTITY_SWITCH, SITE_USERNAME, decisionRank, decisionSupersedes, mayLiftIgnore,
  type DecidedBy, type IdentityChannel,
} from "./resolve.js";

type Queryable = Pick<pg.Pool, "query">;
/** Writers that open a transaction need a pool. (`clearForRemoval` and the sighting upsert run on either, even a caller's client.) */
type Pool = Pick<pg.Pool, "query" | "connect">;

/** The Telegram half of the last seen has its own switch (owner decision 1, 2026-12-16), and needs `single_identity` as well. */
export const SINGLE_IDENTITY_TELEGRAM_SEEN_SWITCH = "single_identity_telegram_seen";
/** One database write per (sender, kind) per this long: the throttle `presence.ts` already keeps for WhatsApp, now for every channel. */
export const SIGHTING_THROTTLE_MS = 10 * 60_000;

export interface WriteOptions {
  log?: (line: string) => void;
  /** A cached switch read for a hot path (`shadow.ts`). Default: `featureEnabled`, one query per call, off for anything unreadable. */
  switchOn?: (tripId: string, name: string) => Promise<boolean>;
  /**
   * For a QUEUED task (`shadow.ts`) that undoes a decision (a clear, an account link): when it was queued. A row decided AFTER that moment is a newer
   * fact than the task knew of (a later claim, a backfill that ran while the task waited), and the task leaves it alone.
   */
  notDecidedAfter?: Date;
}

export type WriteOutcome =
  | { kind: "disabled" }
  | { kind: "rejected"; reason: "trip" | "channel" | "sender_key" | "username" | "decided_by" | "via" | "name" | "time" | "check" }
  | { kind: "written"; created: boolean }
  | { kind: "unchanged" }
  | { kind: "superseded"; reason: "rank" | "ignored" | "removed" }
  | { kind: "taken" };

const MAX_TRIP_ID = 200;
const DECIDERS: readonly string[] = ["organizer", "self", "system", "site"];
/** How a row came to be, per channel: the same lists as the table's `trip_identities_verified_via_check` (a test applies each to the real table). */
export const VERIFIED_VIA: Readonly<Record<IdentityChannel, readonly string[]>> = Object.freeze({
  telegram: ["interview_chat", "group_chat_claim", "site_assignment"],
  whatsapp: ["dashboard_code", "group_membership", "organizer_confirmed", "site_assignment"],
  web: ["site_login"],
});

export const identityRowId = () => `tid_${randomBytes(16).toString("hex")}`;
const sqlstate = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
};

type Rejected = Extract<WriteOutcome, { kind: "rejected" }>["reason"];
/** The shape of a call, before any query. */
function shapeError(tripId: unknown, channel: unknown, senderKey: unknown): Rejected | null {
  if (typeof tripId !== "string" || tripId.length === 0 || tripId.length > MAX_TRIP_ID) return "trip";
  if (typeof channel !== "string" || !(IDENTITY_CHANNELS as readonly string[]).includes(channel)) return "channel";
  if (typeof senderKey !== "string" || !SENDER_KEY_SHAPES[channel as IdentityChannel].test(senderKey)) return "sender_key";
  return null;
}
const validName = (value: unknown): string | null | undefined => {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return undefined;
  const name = value.trim();
  return name.length >= 1 && name.length <= 80 ? name : null;
};
const validAt = (at: unknown): at is Date => at instanceof Date && Number.isFinite(at.getTime());

/** `single_identity` for every writer; a Telegram SIGHTING (new data about a person) needs `single_identity_telegram_seen` as well. */
async function enabled(db: Queryable, tripId: string, channel: IdentityChannel, options: WriteOptions, sighting = false): Promise<boolean> {
  const ask = options.switchOn ?? ((trip: string, name: string) => featureEnabled(db, trip, name, options.log));
  if (!(await ask(tripId, SINGLE_IDENTITY_SWITCH))) return false;
  return !(sighting && channel === "telegram") || (await ask(tripId, SINGLE_IDENTITY_TELEGRAM_SEEN_SWITCH));
}

// ── Sighting ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Notes that a sender was seen: creates an UNDECIDED row (`seen`, no name, no decision) or advances `last_seen_at` of the one it has. A photo also
 * advances `last_photo_at`. A message that is not newer than the throttle changes nothing (per KIND, so a photo is not swallowed by the message
 * before it). Never writes a name on a decided or ignored row, never nulls a username, brings a `left` sender back to `seen`. The Telegram channel
 * records only with `single_identity_telegram_seen` on too. One statement, so it needs no lock.
 */
export async function recordSighting(
  db: Queryable,
  tripId: string,
  channel: string,
  senderKey: string,
  input: { at: Date; displayName?: string | null; photo?: boolean },
  options: WriteOptions = {},
): Promise<WriteOutcome> {
  const bad = shapeError(tripId, channel, senderKey);
  if (bad) return { kind: "rejected", reason: bad };
  if (!validAt(input?.at)) return { kind: "rejected", reason: "time" };
  const name = validName(input.displayName);
  if (name === undefined) return { kind: "rejected", reason: "name" };
  if (!(await enabled(db, tripId, channel as IdentityChannel, options, true))) return { kind: "disabled" };
  const at = input.at;
  const result = await db.query(
    `INSERT INTO control_plane.trip_identities AS t (id, trip_id, channel, sender_key, display_name, state, first_seen_at, last_seen_at, last_photo_at)
     VALUES ($1, $2, $3, $4, $5, 'seen', $6, $6, $7)
     ON CONFLICT (trip_id, channel, sender_key) DO UPDATE SET
       first_seen_at = LEAST(t.first_seen_at, EXCLUDED.first_seen_at),
       last_seen_at  = GREATEST(t.last_seen_at, EXCLUDED.last_seen_at),
       last_photo_at = CASE WHEN EXCLUDED.last_photo_at IS NULL THEN t.last_photo_at
                            ELSE GREATEST(COALESCE(t.last_photo_at, EXCLUDED.last_photo_at), EXCLUDED.last_photo_at) END,
       state         = CASE WHEN t.state = 'left' THEN 'seen' ELSE t.state END,
       display_name  = CASE WHEN t.state = 'ignored' OR t.participant_username IS NOT NULL OR t.account_user_id IS NOT NULL THEN t.display_name
                            ELSE COALESCE(EXCLUDED.display_name, t.display_name) END
     WHERE t.state = 'left'
        OR (EXCLUDED.last_photo_at IS NULL AND t.last_seen_at < EXCLUDED.last_seen_at - make_interval(secs => $8))
        OR (EXCLUDED.last_photo_at IS NOT NULL AND (t.last_photo_at IS NULL OR t.last_photo_at < EXCLUDED.last_photo_at - make_interval(secs => $8)))`,
    [identityRowId(), tripId, channel, senderKey, name, at, input.photo === true ? at : null, SIGHTING_THROTTLE_MS / 1000],
  ).catch((error: unknown) => {
    if (sqlstate(error) === "23514") return null;
    throw error;
  });
  if (result === null) return { kind: "rejected", reason: "check" };
  return (result.rowCount ?? 0) > 0 ? { kind: "written", created: false } : { kind: "unchanged" };
}

// ── Decisions ────────────────────────────────────────────────────────────────────────────────────────────────────────

interface Existing {
  id: string; participant_username: string | null; verified_via: string | null; decided_by: string | null; decided_at: Date | null; state: string;
  account_user_id: string | null;
}

/** The per-trip advisory lock every writer holds for its transaction, and `removeMember` takes before it clears a removed member's rows. */
export const identityLockKey = (tripId: string): string => `trip-identity:${tripId}`;

/**
 * A shadow or backfill transaction waits at most this long for the per-trip lock, and runs at most this long: the new path shares the old path's
 * connection pool, so one that waits for ever (a stuck holder) would starve the old path of connections. Transaction-local (`set_config(.., true)`),
 * so nothing leaks to the next user of the pooled connection. A timeout is an error the caller's fixed-word log reports; nothing is half-written.
 */
export const IDENTITY_LOCK_TIMEOUT = "5s";
export const IDENTITY_STATEMENT_TIMEOUT = "15s";
export async function setTimeouts(client: Pick<pg.PoolClient, "query">): Promise<void> {
  await client.query("SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)", [IDENTITY_LOCK_TIMEOUT, IDENTITY_STATEMENT_TIMEOUT]);
}

/** The unique indexes of the table, by name: a 23505 means different things for each (see `locked`). */
const SENDER_INDEX = "trip_identities_sender_idx";
const TRAVELLER_INDEX = "trip_identities_traveller_idx";
const constraintOf = (error: unknown): string | undefined => {
  const name = (error as { constraint?: unknown } | null)?.constraint;
  return typeof name === "string" ? name : undefined;
};

/**
 * Runs `fn` on the row for (trip, channel, sender), if any, in one transaction under the per-trip lock; maps the table's own refusals to tags.
 * A unique violation is told apart by the index that raised it: the TRAVELLER index is `taken` (another live row of the channel is already that
 * traveller); the SENDER index means a sighting (which takes no lock) made the row between our read and our insert, so the row is re-read ONCE and
 * the decision applied to it, never reported as `taken`. Any other unique violation propagates.
 */
async function locked(
  db: Pool, tripId: string, channel: string, senderKey: string,
  fn: (client: pg.PoolClient, row: Existing | null) => Promise<WriteOutcome>,
): Promise<WriteOutcome> {
  for (let attempt = 0; ; attempt += 1) {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await setTimeouts(client);
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [identityLockKey(tripId)]);
      const found = await client.query<Existing>(
        `SELECT id, participant_username, verified_via, decided_by, decided_at, state, account_user_id
           FROM control_plane.trip_identities WHERE trip_id = $1 AND channel = $2 AND sender_key = $3 FOR UPDATE`,
        [tripId, channel, senderKey],
      );
      const outcome = await fn(client, found.rows[0] ?? null);
      await client.query(outcome.kind === "written" ? "COMMIT" : "ROLLBACK");
      return outcome;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      if (sqlstate(error) === "23505") {
        if (constraintOf(error) === TRAVELLER_INDEX) return { kind: "taken" };
        if (constraintOf(error) === SENDER_INDEX && attempt === 0) continue;
        throw error;
      }
      // 23514: a CHECK the code above did not foresee.
      if (sqlstate(error) === "23514") return { kind: "rejected", reason: "check" };
      throw error;
    } finally {
      client.release();
    }
  }
}

/**
 * Was this username's person REMOVED from the trip? Either a redeemed invite of theirs was revoked, or `removeMember` recorded the name in
 * `trip_removed_usernames` (the only trace a member with just a trip PASSWORD leaves: their credential is deleted) AND nobody has really accepted
 * the name since: no REDEEMED invite and no password credential names it now (the person was added back and took the place). An invite that is
 * only `unused` (or `expired`) is an offer, not a person: it does not clear the removal, or the removed person's sender could come back the moment
 * an organizer re-invited the name. (The migrations run before this code does.)
 */
async function removedUsername(client: Pick<pg.PoolClient, "query">, tripId: string, username: string): Promise<boolean> {
  const { rows } = await client.query<{ removed: boolean }>(
    `SELECT ((EXISTS (SELECT 1 FROM control_plane.site_invites WHERE trip_id = $1 AND runtime_username = $2 AND state = 'revoked' AND redeemed_by IS NOT NULL)
              OR EXISTS (SELECT 1 FROM control_plane.trip_removed_usernames WHERE trip_id = $1 AND runtime_username = $2))
             AND NOT EXISTS (SELECT 1 FROM control_plane.site_invites WHERE trip_id = $1 AND runtime_username = $2 AND state = 'redeemed')
             AND NOT EXISTS (SELECT 1 FROM control_plane.web_password_credentials WHERE trip_id = $1 AND runtime_username = $2)) AS removed`,
    [tripId, username],
  );
  return rows[0]?.removed === true;
}

export interface SetInput {
  /** The roster username, or null to UNASSIGN (a Release; or, on an ignored sender, to lift the ignore). */
  username: string | null;
  decidedBy: DecidedBy;
  /** Required with a username, and valid for the channel (`VERIFIED_VIA`). Ignored without one. */
  verifiedVia?: string;
  at: Date;
  /** The trip name to call them (the roster's); stored only with a username. */
  displayName?: string | null;
  /** The control-plane account that redeemed a dashboard code (the row's role is derived from its membership). Kept when omitted. */
  accountUserId?: string | null;
  /** When the sender was last seen, for a row this call CREATES (default `at`): the backfill's, so a row made from old data does not claim a sighting at the time it was copied. */
  seenAt?: Date;
}

/**
 * The one claim / assign / unassign writer. Applies the conflict rule against the row's last decision (see the module comment), refuses a
 * username another live row of the channel holds (`taken`), and replays harmlessly (`unchanged`). Creates the row when there is none and a
 * username is given (an unassign of nothing is `unchanged`).
 */
export async function setIdentity(
  db: Pool, tripId: string, channel: string, senderKey: string, input: SetInput, options: WriteOptions = {},
): Promise<WriteOutcome> {
  const bad = shapeError(tripId, channel, senderKey);
  if (bad) return { kind: "rejected", reason: bad };
  const ch = channel as IdentityChannel;
  if (!DECIDERS.includes(input?.decidedBy as string)) return { kind: "rejected", reason: "decided_by" };
  if (!validAt(input.at)) return { kind: "rejected", reason: "time" };
  const username = input.username;
  if (username !== null && (typeof username !== "string" || username.length < 1 || username.length > 80)) return { kind: "rejected", reason: "username" };
  if (username !== null && !VERIFIED_VIA[ch].includes(input.verifiedVia as string)) return { kind: "rejected", reason: "via" };
  // A web row's name comes from a login, and the site's mirror takes only the site's own handle shape: anything else is refused here, not later by the site.
  if (ch === "web" && username !== null && !SITE_USERNAME.test(username)) return { kind: "rejected", reason: "username" };
  const name = username === null ? null : validName(input.displayName);
  if (name === undefined) return { kind: "rejected", reason: "name" };
  if (!(await enabled(db, tripId, ch, options))) return { kind: "disabled" };
  const incoming = { decidedBy: input.decidedBy, decidedAt: input.at };
  const account = input.accountUserId === undefined ? undefined : input.accountUserId;

  return locked(db, tripId, ch, senderKey, async (client, row) => {
    if (username !== null && (await removedUsername(client, tripId, username))) return { kind: "superseded", reason: "removed" };
    if (!row) {
      if (username === null) return { kind: "unchanged" };
      await client.query(
        `INSERT INTO control_plane.trip_identities
           (id, trip_id, channel, sender_key, participant_username, display_name, verified_via, decided_by, decided_at, state, first_seen_at, last_seen_at, account_user_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'seen', $11, $11, $10)`,
        [identityRowId(), tripId, ch, senderKey, username, name, input.verifiedVia, input.decidedBy, input.at, account ?? null, validAt(input.seenAt) ? input.seenAt : input.at],
      );
      return { kind: "written", created: true };
    }
    const held = row.decided_by === null ? null : { decidedBy: row.decided_by, decidedAt: row.decided_at };
    if (row.state === "ignored") {
      // Lifting: only an organizer or the site lifts one of theirs, and the lift must itself outrank or follow the ignore.
      // ONE EXCEPTION, the removal's own row (PR 6a, R2-2: no name, no provenance, an organizer's decision, the REMOVED ACCOUNT kept): the very same
      // account coming back and claiming the sender (a dashboard code redeemed from the old number, which names the account) is the person returning,
      // not somebody else's guess, so a claim of a person's own rank (self or above) that names that account and is LATER than the removal lifts it.
      // A claim that names no account (a Telegram group claim) or another account does not, and neither does any earlier or lower-ranked decision.
      const returning = row.participant_username === null && row.verified_via === null && row.decided_by === "organizer" && row.account_user_id !== null
        && account === row.account_user_id && decisionRank(input.decidedBy) >= 2 && row.decided_at !== null && input.at.getTime() > row.decided_at.getTime();
      if (!returning && (!mayLiftIgnore(row.decided_by, input.decidedBy) || !decisionSupersedes(incoming, held))) return { kind: "superseded", reason: "ignored" };
    } else if (row.participant_username === username) {
      // Equal values: a replay changes nothing, except a decision of a HIGHER rank taking over the provenance of the same person, and an EXPLICIT
      // account that differs from the row's (an old link made without the account that a stale row still holds: the role is derived from it, so a
      // kept stale owner account would answer organizer where the old path answers participant). The account alone changes: never the decision.
      if (username === null || decisionRank(input.decidedBy) <= decisionRank(row.decided_by)) {
        if (username !== null && account !== undefined && (row.account_user_id ?? null) !== account) {
          await client.query("UPDATE control_plane.trip_identities SET account_user_id = $2 WHERE id = $1", [row.id, account]);
          return { kind: "written", created: false };
        }
        return { kind: "unchanged" };
      }
    } else if (!decisionSupersedes(incoming, held)) {
      return { kind: "superseded", reason: "rank" };
    }
    // A pure lift of an ignore (no name) leaves the sender undecided, as the old path's unblock does; an unassign of a person keeps the decision.
    const clearDecision = row.state === "ignored" && username === null;
    await client.query(
      `UPDATE control_plane.trip_identities SET
         participant_username = $2, verified_via = $3, decided_by = $4, decided_at = $5, display_name = $6,
         state = CASE WHEN state = 'ignored' THEN 'seen' ELSE state END,
         account_user_id = CASE WHEN $7::boolean THEN $8 ELSE account_user_id END
       WHERE id = $1`,
      [row.id, username, username === null ? null : input.verifiedVia, clearDecision ? null : input.decidedBy, clearDecision ? null : input.at,
        name, account !== undefined, account ?? null],
    );
    return { kind: "written", created: false };
  });
}

/**
 * "Not a member": the sender becomes `ignored`, keeps no name, no traveller and no account (the account an ignored row keeps is a REMOVAL's: `clearForRemoval`), and records who decided it (so only an organizer or the site lifts
 * it, `setIdentity` with no username). A sender with no row gets an `ignored` row with no name. An ignore already in
 * place is kept, except that an ORGANIZER's takes over the origin of a site's (the old path's `ignored_by`).
 */
export async function ignoreSender(
  db: Pool, tripId: string, channel: string, senderKey: string,
  /** `removedAccount`: ONLY for the removal's own row made after the fact (`backfill.ts`: a number the site alone knew): the removed account, kept so the same person coming back lifts it. */
  input: { decidedBy: DecidedBy; at: Date; removedAccount?: string | null }, options: WriteOptions = {},
): Promise<WriteOutcome> {
  const bad = shapeError(tripId, channel, senderKey);
  if (bad) return { kind: "rejected", reason: bad };
  if (!DECIDERS.includes(input?.decidedBy as string)) return { kind: "rejected", reason: "decided_by" };
  if (!validAt(input.at)) return { kind: "rejected", reason: "time" };
  if (!(await enabled(db, tripId, channel as IdentityChannel, options))) return { kind: "disabled" };
  return locked(db, tripId, channel, senderKey, async (client, row) => {
    if (!row) {
      // A sender nobody has seen yet, hidden first: the hide is a decision and is kept; a later sighting finds it and stores no name.
      await client.query(
        `INSERT INTO control_plane.trip_identities (id, trip_id, channel, sender_key, state, decided_by, decided_at, first_seen_at, last_seen_at, account_user_id)
         VALUES ($1, $2, $3, $4, 'ignored', $5, $6, $6, $6, $7)`,
        [identityRowId(), tripId, channel, senderKey, input.decidedBy, input.at, typeof input.removedAccount === "string" && input.removedAccount.length > 0 ? input.removedAccount : null],
      );
      return { kind: "written", created: true };
    }
    if (row.state === "ignored") {
      // THE REMOVAL'S ROW IS THE ONLY IGNORED ROW THAT KEEPS AN ACCOUNT (`clearForRemoval`; this function drops it, below), and that account is what lets the
      // same person coming back lift it (`setIdentity`). An organizer's (or the site's) explicit "Not a member" over it is a different decision, and
      // an ignore is lifted only by an organizer: it takes the account off, so the row is a plain ignore from now on.
      if (row.account_user_id !== null) {
        await client.query("UPDATE control_plane.trip_identities SET account_user_id = NULL WHERE id = $1", [row.id]);
        if (!(input.decidedBy === "organizer" && row.decided_by !== "organizer")) return { kind: "written", created: false };
      } else if (!(input.decidedBy === "organizer" && row.decided_by !== "organizer")) return { kind: "unchanged" };
    }
    if (row.state !== "ignored" && row.decided_by !== null && !decisionSupersedes({ decidedBy: input.decidedBy, decidedAt: input.at }, { decidedBy: row.decided_by, decidedAt: row.decided_at })) {
      return { kind: "superseded", reason: "rank" };
    }
    // The account goes with the ignore (see above): an ignored row that names an account is, by construction, a removal's.
    await client.query(
      `UPDATE control_plane.trip_identities SET state = 'ignored', participant_username = NULL, verified_via = NULL, display_name = NULL,
              decided_by = $2, decided_at = $3, account_user_id = $4 WHERE id = $1`,
      [row.id, input.decidedBy, input.at, typeof input.removedAccount === "string" && input.removedAccount.length > 0 ? input.removedAccount : null],
    );
    return { kind: "written", created: false };
  });
}

/** The channel reported the sender leaving (WhatsApp): a `seen` row becomes `left`; the next sighting sets it back. Nothing for a sender with no row. */
export async function markLeft(
  db: Queryable, tripId: string, channel: string, senderKey: string, options: WriteOptions = {},
): Promise<WriteOutcome> {
  const bad = shapeError(tripId, channel, senderKey);
  if (bad) return { kind: "rejected", reason: bad };
  if (!(await enabled(db, tripId, channel as IdentityChannel, options))) return { kind: "disabled" };
  const result = await db.query(
    "UPDATE control_plane.trip_identities SET state = 'left' WHERE trip_id = $1 AND channel = $2 AND sender_key = $3 AND state = 'seen'",
    [tripId, channel, senderKey],
  );
  return (result.rowCount ?? 0) > 0 ? { kind: "written", created: false } : { kind: "unchanged" };
}

/**
 * THE SITE'S DECISION ABOUT ONE WHATSAPP SENDER, followed (the shadow of `syncSiteDecisions`). Only an EXISTING row is touched, except that the site's "ignored" makes an ignored row (no name) when there is none: creating a row from a
 * site-only ASSIGNMENT is the site PR's (spec step 5), and the old path does not make a link from one either. The site's "ignored" ignores the
 * row; a sender the site no longer ignores is lifted only if the SITE ignored it (an organizer's ignore here stands, as `ignored_by` did), taking
 * the site's traveller when it names one; a link made from the group (no account) that the site now assigns to another traveller, or to none,
 * is suspended by the same ignore (the old path's N2).
 */
export async function followSiteDecision(
  db: Pool, tripId: string, senderKey: string, site: { username: string | null; ignored: boolean; displayName?: string | null }, at: Date, options: WriteOptions = {},
): Promise<WriteOutcome> {
  const channel = "whatsapp";
  const bad = shapeError(tripId, channel, senderKey);
  if (bad) return { kind: "rejected", reason: bad };
  if (!validAt(at)) return { kind: "rejected", reason: "time" };
  if (!(await enabled(db, tripId, channel, options))) return { kind: "disabled" };
  const peek = await db.query<{ state: string; participant_username: string | null; verified_via: string | null; decided_by: string | null; account_user_id: string | null }>(
    "SELECT state, participant_username, verified_via, decided_by, account_user_id FROM control_plane.trip_identities WHERE trip_id = $1 AND channel = $2 AND sender_key = $3",
    [tripId, channel, senderKey],
  );
  const row = peek.rows[0];
  if (site.ignored) return row?.state === "ignored" ? { kind: "unchanged" } : ignoreSender(db, tripId, channel, senderKey, { decidedBy: "site", at }, options);
  if (!row) return { kind: "unchanged" };
  if (row.state === "ignored") {
    if (row.decided_by !== "site") return { kind: "unchanged" };
    return setIdentity(db, tripId, channel, senderKey, {
      username: site.username, decidedBy: "site", at, ...(site.username ? { verifiedVia: "site_assignment", displayName: site.displayName ?? null } : {}),
    }, options);
  }
  const groupMade = row.account_user_id === null && (row.verified_via === "group_membership" || row.verified_via === "organizer_confirmed");
  if (groupMade && row.participant_username !== site.username) return ignoreSender(db, tripId, channel, senderKey, { decidedBy: "site", at }, options);
  return { kind: "unchanged" };
}

// ── The owner's own "me" link, an unassign by deletion, and the backfill's presence merge (PR 4) ──────────────────────────

/**
 * A WhatsApp sender that redeemed a DASHBOARD CODE and so is linked to an ACCOUNT, with no roster traveller to name (`trip_person_links` with
 * `participant_username` NULL, `account_user_id` set: the owner's own "me" connection). Stored as a row with NO username, `verified_via =
 * 'dashboard_code'`, the account, and no decision (`decided_by` NULL): nobody is guessed to be a roster person. `resolveIdentity` answers it as
 * the old resolver does (a person-less sender whose role comes from the account's membership). Creates the row, or sets the account on an
 * undecided one; a sender that already NAMES a traveller, or that is `ignored`, is left alone (`superseded`).
 */
export async function setAccountLink(
  db: Pool, tripId: string, senderKey: string, input: { accountUserId: string; at: Date; displayName?: string | null }, options: WriteOptions = {},
): Promise<WriteOutcome> {
  const channel = "whatsapp";
  const bad = shapeError(tripId, channel, senderKey);
  if (bad) return { kind: "rejected", reason: bad };
  if (!validAt(input?.at)) return { kind: "rejected", reason: "time" };
  if (typeof input.accountUserId !== "string" || input.accountUserId.length === 0 || input.accountUserId.length > 200) return { kind: "rejected", reason: "username" };
  const name = validName(input.displayName);
  if (name === undefined) return { kind: "rejected", reason: "name" };
  if (!(await enabled(db, tripId, channel, options))) return { kind: "disabled" };
  return locked(db, tripId, channel, senderKey, async (client, row) => {
    if (!row) {
      await client.query(
        `INSERT INTO control_plane.trip_identities
           (id, trip_id, channel, sender_key, display_name, verified_via, state, first_seen_at, last_seen_at, account_user_id)
         VALUES ($1, $2, $3, $4, $5, 'dashboard_code', 'seen', $6, $6, $7)`,
        // No name: the old path erases the push name once any link exists, and the resolver answers a "me" link with none.
        [identityRowId(), tripId, channel, senderKey, null, input.at, input.accountUserId],
      );
      return { kind: "written", created: true };
    }
    if (row.state === "ignored") return { kind: "superseded", reason: "ignored" };
    if (row.participant_username !== null) return { kind: "superseded", reason: "rank" };
    if (options.notDecidedAfter && row.decided_at && row.decided_at.getTime() > options.notDecidedAfter.getTime()) return { kind: "superseded", reason: "rank" };
    if (row.account_user_id === input.accountUserId && row.verified_via === "dashboard_code") return { kind: "unchanged" };
    await client.query(
      "UPDATE control_plane.trip_identities SET verified_via = 'dashboard_code', account_user_id = $2, display_name = NULL WHERE id = $1",
      [row.id, input.accountUserId],
    );
    return { kind: "written", created: false };
  });
}

/**
 * The old path DELETED a person link (a rebind by code, a dashboard Remove, a membership that ended): the sender is no longer that traveller. The
 * row loses its traveller, its provenance, its decision and its account, keeps its times and its state, and the sender is undecided again, exactly
 * as a sender with no link is. NOT an organizer's Release (`setIdentity` with no username, which keeps the decision: the old Release blocks the
 * sender for ever). A row that names nobody and holds no account (an undecided sender, or a Release's remembered decision) is left as it is, and
 * so is an `ignored` one (its state is its own decision).
 */
export async function clearLink(
  db: Pool, tripId: string, channel: string, senderKey: string, options: WriteOptions = {},
): Promise<WriteOutcome> {
  const bad = shapeError(tripId, channel, senderKey);
  if (bad) return { kind: "rejected", reason: bad };
  if (!(await enabled(db, tripId, channel as IdentityChannel, options))) return { kind: "disabled" };
  return locked(db, tripId, channel, senderKey, async (client, row) => {
    if (!row || row.state === "ignored" || (row.participant_username === null && row.account_user_id === null)) return { kind: "unchanged" };
    if (options.notDecidedAfter && row.decided_at && row.decided_at.getTime() > options.notDecidedAfter.getTime()) return { kind: "superseded", reason: "rank" };
    await client.query(
      `UPDATE control_plane.trip_identities
          SET participant_username = NULL, verified_via = NULL, decided_by = NULL, decided_at = NULL, account_user_id = NULL, display_name = NULL
        WHERE id = $1`,
      [row.id],
    );
    return { kind: "written", created: false };
  });
}

/** What the backfill carries from the old presence row (and the site's own first/last seen) onto the same sender's new row. */
export interface PresenceMerge {
  firstSeenAt: Date;
  lastSeenAt: Date;
  lastPhotoAt?: Date | null;
  /** Kept only while the sender is undecided and not ignored, and only when the new row has none (a name is never overwritten here). */
  displayName?: string | null;
  /** The old presence row says `left`. */
  left?: boolean;
  promptCount?: number;
  lastPromptAt?: Date | null;
  /** A `timestamptz` as Postgres prints it, including `infinity` (a Release's permanent block): never round-tripped through a JS Date. */
  blockedUntil?: string | null;
  /**
   * The three prompt fields above come from an old presence row, which is the only thing that writes them: COPY them exactly (a claim or an un-hide
   * sets `blocked_until` back to NULL and the old prompt path counts down, so "the larger" would keep a block the old path has lifted). Unset for
   * a merge with no presence row behind it, whose zeros must not erase what the new row holds.
   */
  promptsAuthoritative?: boolean;
}
const TIMESTAMPTZ_TEXT = /^[0-9A-Za-z :.+-]{1,40}$/;

/**
 * Merges what the old presence table and the site's sender list say about one sender onto its `trip_identities` row (creating an UNDECIDED row
 * when there is none), for the backfill. SQL to SQL, in one statement, with the merge rules of spec section 6: the OLDER `first_seen_at`, the NEWER
 * `last_seen_at` / `last_photo_at`, the larger `prompt_count`, the later `last_prompt_at` / `blocked_until` (or, with `promptsAuthoritative`, copied exactly); a username is never touched, a name
 * is never overwritten, an ignored row stays ignored (an ignore is `ignoreSender`'s), `left` only where the old row is at least as new. A row that
 * would not change is not written (`unchanged`), so a re-run reports nothing to do. Takes no lock of its own: the backfill holds the trip's.
 * Works for any channel; it is the ONLY writer that can make an undecided Telegram row without `single_identity_telegram_seen`, which is about
 * live sightings of a person, not about copying what the old tables already hold.
 */
export async function mergePresence(
  db: Queryable, tripId: string, channel: string, senderKey: string, input: PresenceMerge, options: WriteOptions = {},
): Promise<WriteOutcome> {
  const bad = shapeError(tripId, channel, senderKey);
  if (bad) return { kind: "rejected", reason: bad };
  if (!validAt(input?.firstSeenAt) || !validAt(input.lastSeenAt) || (input.lastPhotoAt != null && !validAt(input.lastPhotoAt)) || (input.lastPromptAt != null && !validAt(input.lastPromptAt))) {
    return { kind: "rejected", reason: "time" };
  }
  const name = validName(input.displayName);
  if (name === undefined) return { kind: "rejected", reason: "name" };
  const count = input.promptCount ?? 0;
  if (!Number.isInteger(count) || count < 0 || count > 1_000_000) return { kind: "rejected", reason: "check" };
  if (input.blockedUntil != null && !TIMESTAMPTZ_TEXT.test(input.blockedUntil)) return { kind: "rejected", reason: "time" };
  if (!(await enabled(db, tripId, channel as IdentityChannel, options))) return { kind: "disabled" };
  const first = input.firstSeenAt;
  const last = input.lastSeenAt.getTime() >= first.getTime() ? input.lastSeenAt : first;
  const result = await db.query<{ created: boolean }>(
    `INSERT INTO control_plane.trip_identities AS t
       (id, trip_id, channel, sender_key, display_name, state, first_seen_at, last_seen_at, last_photo_at, prompt_count, last_prompt_at, blocked_until)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz)
     ON CONFLICT (trip_id, channel, sender_key) DO UPDATE SET
       first_seen_at = LEAST(t.first_seen_at, EXCLUDED.first_seen_at),
       last_seen_at  = GREATEST(t.last_seen_at, EXCLUDED.last_seen_at),
       last_photo_at = CASE WHEN EXCLUDED.last_photo_at IS NULL THEN t.last_photo_at
                            ELSE GREATEST(COALESCE(t.last_photo_at, EXCLUDED.last_photo_at), EXCLUDED.last_photo_at) END,
       state = CASE WHEN t.state = 'ignored' THEN 'ignored'
                    WHEN EXCLUDED.state = 'left' AND t.state = 'seen' AND EXCLUDED.last_seen_at >= t.last_seen_at THEN 'left'
                    WHEN EXCLUDED.state = 'seen' AND t.state = 'left' AND EXCLUDED.last_seen_at > t.last_seen_at THEN 'seen'
                    ELSE t.state END,
       display_name = CASE WHEN t.state = 'ignored' OR t.participant_username IS NOT NULL OR t.account_user_id IS NOT NULL THEN t.display_name
                           ELSE COALESCE(t.display_name, EXCLUDED.display_name) END,
       prompt_count   = CASE WHEN $13::boolean THEN EXCLUDED.prompt_count ELSE GREATEST(t.prompt_count, EXCLUDED.prompt_count) END,
       last_prompt_at = CASE WHEN $13::boolean THEN EXCLUDED.last_prompt_at
                             WHEN EXCLUDED.last_prompt_at IS NULL THEN t.last_prompt_at
                             ELSE GREATEST(COALESCE(t.last_prompt_at, EXCLUDED.last_prompt_at), EXCLUDED.last_prompt_at) END,
       blocked_until  = CASE WHEN $13::boolean THEN EXCLUDED.blocked_until
                             WHEN EXCLUDED.blocked_until IS NULL THEN t.blocked_until
                             ELSE GREATEST(COALESCE(t.blocked_until, EXCLUDED.blocked_until), EXCLUDED.blocked_until) END
     WHERE t.first_seen_at > EXCLUDED.first_seen_at
        OR t.last_seen_at < EXCLUDED.last_seen_at
        OR (EXCLUDED.last_photo_at IS NOT NULL AND (t.last_photo_at IS NULL OR t.last_photo_at < EXCLUDED.last_photo_at))
        OR (t.state <> 'ignored' AND ((EXCLUDED.state = 'left' AND t.state = 'seen' AND EXCLUDED.last_seen_at >= t.last_seen_at)
                                      OR (EXCLUDED.state = 'seen' AND t.state = 'left' AND EXCLUDED.last_seen_at > t.last_seen_at)))
        OR (t.state <> 'ignored' AND t.participant_username IS NULL AND t.account_user_id IS NULL AND t.display_name IS NULL AND EXCLUDED.display_name IS NOT NULL)
        OR ($13::boolean AND (t.prompt_count IS DISTINCT FROM EXCLUDED.prompt_count OR t.last_prompt_at IS DISTINCT FROM EXCLUDED.last_prompt_at
                              OR t.blocked_until IS DISTINCT FROM EXCLUDED.blocked_until))
        OR (NOT $13::boolean AND (t.prompt_count < EXCLUDED.prompt_count
              OR (EXCLUDED.last_prompt_at IS NOT NULL AND (t.last_prompt_at IS NULL OR t.last_prompt_at < EXCLUDED.last_prompt_at))
              OR (EXCLUDED.blocked_until IS NOT NULL AND (t.blocked_until IS NULL OR t.blocked_until < EXCLUDED.blocked_until))))
     RETURNING (xmax = 0) AS created`,
    [identityRowId(), tripId, channel, senderKey, name, input.left === true ? "left" : "seen", first, last, input.lastPhotoAt ?? null, count,
      input.lastPromptAt ?? null, input.blockedUntil ?? null, input.promptsAuthoritative === true],
  ).catch((error: unknown) => {
    if (sqlstate(error) === "23514") return null;
    throw error;
  });
  if (result === null) return { kind: "rejected", reason: "check" };
  if ((result.rowCount ?? 0) === 0) return { kind: "unchanged" };
  return { kind: "written", created: result.rows[0]?.created === true };
}

// ── Removal and the roster ───────────────────────────────────────────────────────────────────────────────────────────

/**
 * A removed member's rows, on EVERY channel, ended. NOT gated on the switch, on purpose: a row that outlived an off/on cycle of the switch is the #908
 * bug again (a removed member's number still resolving to their name), and the writes below cost nothing when there are no rows. Runs on any client,
 * including `removeMember`'s own transaction. The rows ended are the ones that name one of the person's traveller usernames and the ones that name
 * their account.
 *
 * TELEGRAM and WHATSAPP rows are NOT deleted any more (single-message-identity PR 6a, "R2-2"): each becomes an organizer-decided NAMELESS row (no
 * username, no name, no provenance, `decided_by = organizer`, `decided_at` now, `state = ignored`, the removed account kept so a later return of the
 * same person can be told from somebody else). The sender still resolves to nobody, and the decision outranks any later self-claim, bot guess or older
 * site mapping: the trip site still maps a removed member's number to their username (their photos stay credited; it is not told to forget it), and
 * once the username is handed to a DIFFERENT person by a new invite, a deleted row would let the five-minute site follow attach the old number to them.
 * Only a LATER organizer decision, or the same account coming back (`removal.ts`), puts a name on the sender again. The unique-traveller index does not
 * see these rows (no username), and an ignored row keeps no name (the table's CHECK). The prompt counters and times stay (nothing new is sent).
 * WEB rows are deleted: their key is derived from the USERNAME, so a new holder of the name is the same sender by construction and no number outlives
 * the person there.
 * Returns the number of rows ended (both kinds).
 */
export async function clearForRemoval(
  db: Queryable, tripId: string, who: { usernames?: readonly string[]; accountUserId?: string | null },
): Promise<number> {
  if (typeof tripId !== "string" || tripId.length === 0) return 0;
  const usernames = (who.usernames ?? []).filter((u): u is string => typeof u === "string" && u.length > 0);
  const account = typeof who.accountUserId === "string" && who.accountUserId.length > 0 ? who.accountUserId : null;
  if (usernames.length === 0 && account === null) return 0;
  const tombstoned = await db.query(
    `UPDATE control_plane.trip_identities
        SET participant_username = NULL, display_name = NULL, verified_via = NULL,
            decided_by = 'organizer', decided_at = now(), state = 'ignored', account_user_id = $3
      WHERE trip_id = $1 AND channel IN ('telegram', 'whatsapp')
        AND (participant_username = ANY($2::text[]) OR ($3::text IS NOT NULL AND account_user_id = $3))`,
    [tripId, usernames, account],
  );
  const deleted = await db.query(
    `DELETE FROM control_plane.trip_identities
      WHERE trip_id = $1 AND channel = 'web' AND (participant_username = ANY($2::text[]) OR ($3::text IS NOT NULL AND account_user_id = $3))`,
    [tripId, usernames, account],
  );
  return (tombstoned.rowCount ?? 0) + (deleted.rowCount ?? 0);
}

/**
 * A link whose traveller is no longer on the site's roster is deleted (the shadow of `reconcileSelfLinks` / `reconcileIdentityLinks`): rows of one
 * channel with these `verified_via` values, no account, naming a username NOT in `roster`. An empty roster deletes nothing (the old rule).
 */
export async function reconcileRoster(
  db: Queryable, tripId: string, channel: string, vias: readonly string[], roster: readonly string[], options: WriteOptions = {},
): Promise<WriteOutcome> {
  if (typeof tripId !== "string" || tripId.length === 0 || tripId.length > MAX_TRIP_ID) return { kind: "rejected", reason: "trip" };
  if (!(IDENTITY_CHANNELS as readonly string[]).includes(channel)) return { kind: "rejected", reason: "channel" };
  if (roster.length === 0) return { kind: "unchanged" };
  if (!(await enabled(db, tripId, channel as IdentityChannel, options))) return { kind: "disabled" };
  const result = await db.query(
    `DELETE FROM control_plane.trip_identities
      WHERE trip_id = $1 AND channel = $2 AND verified_via = ANY($3::text[]) AND account_user_id IS NULL
        AND participant_username IS NOT NULL AND NOT (participant_username = ANY($4::text[]))`,
    [tripId, channel, vias, roster],
  );
  return (result.rowCount ?? 0) > 0 ? { kind: "written", created: false } : { kind: "unchanged" };
}
