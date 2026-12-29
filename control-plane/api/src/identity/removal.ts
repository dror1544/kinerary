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
  /** username -> when `removeMember` last recorded that name as removed (`trip_removed_usernames.removed_at`). */
  removedAt: ReadonlyMap<string, Date>;
  /** username -> the control-plane account that holds the name NOW (a redeemed invite, or the trip password's own record). */
  holders: ReadonlyMap<string, string>;
}

export const NO_REMOVALS: RemovalFacts = Object.freeze({ removedAt: new Map<string, Date>(), holders: new Map<string, string>() });

const instant = (value: Date | string | null | undefined): number | null => {
  if (value === null || value === undefined) return null;
  const at = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(at) ? at : null;
};

/**
 * Does the site's naming of `username` for a sender stand, given the removals of this trip?
 *   no removal record for the name           -> yes (nothing to guard).
 *   the site's decision is strictly LATER    -> yes (an organizer decided after the person was removed).
 *   the name's holder IS the removed account -> yes (`removedAccount`: the same person was invited back and redeemed it).
 *   anything else, including no time at all  -> no.
 * Strictly later, so a time equal to the removal's is not a decision made after it.
 */
export function siteNameStands(
  username: string,
  assignedAt: Date | string | null | undefined,
  facts: RemovalFacts,
  removedAccount: string | null = null,
): boolean {
  const removed = instant(facts.removedAt.get(username));
  if (removed === null) return true;
  const decided = instant(assignedAt);
  if (decided !== null && decided > removed) return true;
  const holder = facts.holders.get(username);
  return removedAccount !== null && holder !== undefined && holder === removedAccount;
}

/** The facts for these usernames. Empty when `usernames` is empty. */
export async function readRemovalFacts(db: Queryable, tripId: string, usernames: readonly string[]): Promise<RemovalFacts> {
  const names = [...new Set(usernames.filter((name) => typeof name === "string" && name.length > 0))];
  if (names.length === 0) return NO_REMOVALS;
  const removed = await db.query<{ runtime_username: string; removed_at: Date }>(
    "SELECT runtime_username, removed_at FROM control_plane.trip_removed_usernames WHERE trip_id = $1 AND runtime_username = ANY($2::text[])",
    [tripId, names],
  );
  if (removed.rows.length === 0) return NO_REMOVALS;
  const holders = new Map<string, string>();
  const holding = await db.query<{ runtime_username: string; user_id: string }>(
    `SELECT runtime_username, redeemed_by AS user_id FROM control_plane.site_invites
      WHERE trip_id = $1 AND runtime_username = ANY($2::text[]) AND state = 'redeemed' AND redeemed_by IS NOT NULL
     UNION
     SELECT runtime_username, user_id FROM control_plane.web_password_credentials WHERE trip_id = $1 AND runtime_username = ANY($2::text[])`,
    [tripId, names],
  );
  for (const row of holding.rows) if (!holders.has(row.runtime_username)) holders.set(row.runtime_username, row.user_id);
  return { removedAt: new Map(removed.rows.map((row) => [row.runtime_username, row.removed_at])), holders };
}
