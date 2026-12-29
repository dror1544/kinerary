/**
 * WHEN THE SITE'S OLD NUMBER-TO-NAME MAPPING MAY BE TRUSTED AGAIN AFTER A REMOVAL (single-message-identity PR 6a, "R2-2" and "R2-1").
 *
 * THE HOLE. A member is removed; their WhatsApp number stays mapped to their username on the trip site (`whatsapp_senders.username`: the site is not
 * told to forget it, because forgetting un-credits the photos that number sent, and a removed member's content stays: owner rule 2026-12-06). The
 * username can be handed to somebody else (a NEW invite for the same name, redeemed by a different person), and then the site's list says "this
 * number is <that name>" about a number that belongs to the removed person. The five-minute site follow and the backfill would read that as a site
 * assignment for the new holder.
 *
 * THE FIX, in two halves. (1) `removeMember` leaves a NAMELESS organizer-decided row behind for each Telegram / WhatsApp sender of the removed
 * person (`clearForRemoval`, write.ts), so the sender resolves to nobody and a self-claim cannot undo it (a decision of a higher rank holds). (2) THIS
 * RULE, for the sender with no row to leave behind (the site alone knew the number) and for the row above: a site assignment counts only if it is LATER
 * than the removal of the username it names, or the person who now holds the username is the very account that was removed (they came back).
 * The site's own time (`assignedAt`, served since this PR) is what makes "later" decidable: a site that serves none cannot be told from an old mapping,
 * so a removed name stays refused until it does (fail safe: nobody is credited on a guess).
 *
 * Pure; `readRemovalFacts` is two queries, and a database error PROPAGATES (it is called inside the backfill's transaction, where a swallowed error
 * would leave the transaction aborted anyway, and by the site follow, which catches it and tries again at the next round): never an empty answer that
 * reads as "nobody was removed".
 */
import type pg from "pg";

type Queryable = Pick<pg.Pool, "query">;

export interface RemovalFacts {
  /**
   * username -> when the name was last removed from the trip. A name is IN the map when there is a trace of its person's removal: the record
   * `removeMember` keeps (`trip_removed_usernames`), a revoked invite that was redeemed (what a removal made before that record existed left behind, and what
   * the writers' own `removedUsername` reads), or a redeemed invite whose account's membership has ended. The value is `null` when the trace carries no time
   * (the last kind): the name is removed, WHEN is unknown, and nothing later than an unknown time can be shown (fail safe: refused).
   */
  removedAt: ReadonlyMap<string, Date | null>;
  /**
   * username -> the accounts whose removal left a trace on the name (the account of a revoked invite, or of a redeemed one whose membership ended;
   * the record `removeMember` keeps has no account, so a name with only that trace has none). If the name's holder is one of them, the very person
   * who was removed holds it again.
   */
  removedBy: ReadonlyMap<string, ReadonlySet<string>>;
  /** username -> the control-plane account that holds the name NOW: a redeemed invite or the trip password's own record, of an account with an ACTIVE membership. */
  holders: ReadonlyMap<string, string>;
}

export const NO_REMOVALS: RemovalFacts = Object.freeze({ removedAt: new Map<string, Date | null>(), removedBy: new Map<string, ReadonlySet<string>>(), holders: new Map<string, string>() });

const instant = (value: Date | string | null | undefined): number | null => {
  if (value === null || value === undefined) return null;
  const at = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(at) ? at : null;
};

/**
 * Does the site's naming of `username` for a sender stand, given the removals of this trip?
 *   no trace of a removal for the name        -> yes (nothing to guard).
 *   the site's decision is strictly LATER     -> yes (an organizer decided after the person was removed), when the removal's time is known.
 *   the name's holder IS a removed account   -> yes (the row's own removed account, or an account whose removal left a trace on the name: the same
 *                                                  person was invited back and redeemed it).
 *   anything else, including no time at all   -> no.
 * Strictly later, so a time equal to the removal's is not a decision made after it.
 */
export function siteNameStands(
  username: string,
  assignedAt: Date | string | null | undefined,
  facts: RemovalFacts,
  removedAccount: string | null = null,
): boolean {
  if (!facts.removedAt.has(username)) return true;
  const removed = instant(facts.removedAt.get(username));
  const decided = instant(assignedAt);
  if (removed !== null && decided !== null && decided > removed) return true;
  const holder = facts.holders.get(username);
  if (holder === undefined) return false;
  return holder === removedAccount || facts.removedBy.get(username)?.has(holder) === true;
}

/**
 * The facts for these usernames. Empty when `usernames` is empty. The same traces `removedUsername` (write.ts) reads, so the writers and the readers of
 * the site's names agree on who was removed: a name counts as removed here exactly when a writer would refuse it for a sender (and the writers' "somebody
 * accepted the name since" is the HOLDER below, which the callers compare with the removed account).
 */
export async function readRemovalFacts(db: Queryable, tripId: string, usernames: readonly string[]): Promise<RemovalFacts> {
  const names = [...new Set(usernames.filter((name) => typeof name === "string" && name.length > 0))];
  if (names.length === 0) return NO_REMOVALS;
  const removed = await db.query<{ runtime_username: string; removed_at: Date | null; removed_by: string | null }>(
    `SELECT runtime_username, removed_at, NULL::text AS removed_by FROM control_plane.trip_removed_usernames WHERE trip_id = $1 AND runtime_username = ANY($2::text[])
     UNION ALL
     SELECT runtime_username, updated_at, redeemed_by FROM control_plane.site_invites
      WHERE trip_id = $1 AND runtime_username = ANY($2::text[]) AND state = 'revoked' AND redeemed_by IS NOT NULL
     UNION ALL
     SELECT i.runtime_username, NULL::timestamptz, i.redeemed_by FROM control_plane.site_invites i
       JOIN control_plane.trip_memberships m ON m.trip_id = i.trip_id AND m.user_id = i.redeemed_by AND m.status = 'revoked'
      WHERE i.trip_id = $1 AND i.runtime_username = ANY($2::text[]) AND i.state = 'redeemed' AND i.redeemed_by IS NOT NULL`,
    [tripId, names],
  );
  if (removed.rows.length === 0) return NO_REMOVALS;
  const removedAt = new Map<string, Date | null>();
  const removedBy = new Map<string, Set<string>>();
  for (const row of removed.rows) {
    if (row.removed_by !== null) removedBy.set(row.runtime_username, (removedBy.get(row.runtime_username) ?? new Set<string>()).add(row.removed_by));
    // The LATEST removal of a name; a trace with no time makes the name's time unknown, whatever else is known (it could be the later one).
    if (!removedAt.has(row.runtime_username)) { removedAt.set(row.runtime_username, row.removed_at); continue; }
    const held = removedAt.get(row.runtime_username) ?? null;
    removedAt.set(row.runtime_username, held === null || row.removed_at === null ? null : row.removed_at.getTime() > held.getTime() ? row.removed_at : held);
  }
  const holders = new Map<string, string>();
  const holding = await db.query<{ runtime_username: string; user_id: string }>(
    `SELECT i.runtime_username, i.redeemed_by AS user_id FROM control_plane.site_invites i
       JOIN control_plane.trip_memberships m ON m.trip_id = i.trip_id AND m.user_id = i.redeemed_by AND m.status = 'active'
      WHERE i.trip_id = $1 AND i.runtime_username = ANY($2::text[]) AND i.state = 'redeemed' AND i.redeemed_by IS NOT NULL
     UNION
     SELECT c.runtime_username, c.user_id FROM control_plane.web_password_credentials c
       JOIN control_plane.trip_memberships m ON m.trip_id = c.trip_id AND m.user_id = c.user_id AND m.status = 'active'
      WHERE c.trip_id = $1 AND c.runtime_username = ANY($2::text[])`,
    [tripId, names],
  );
  for (const row of holding.rows) if (!holders.has(row.runtime_username)) holders.set(row.runtime_username, row.user_id);
  return { removedAt, removedBy, holders };
}
