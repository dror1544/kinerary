/**
 * THE READ SIDE OF THE IDENTITY RECORD: WHEN A CONSUMER MAY ANSWER FROM IT (single-message-identity PR 6a; rollout step 4 of the spec).
 *
 * Until now nothing answered from `trip_identities`: the old resolvers answered and the new one was only compared against them (`shadow.ts`). The
 * per-trip switch `single_identity_read` (shared/feature-switches.js) is what lets a CONSUMER take the new answer. This module is the one place that
 * asks "is it on, and what does the record say", so that every consumer reads the same rule and none can read the new table by accident.
 *
 * THE FOUR ANSWERS, and what each consumer does with them:
 *   `off`      the read switch, or `single_identity` it needs, is not on for the trip (or could not be read: `featureEnabled` fails OFF). The consumer
 *              runs its OLD path, byte for byte, and this module has read nothing from the identity table.
 *   `error`    the switch is on but the record could not be read (a database error, a malformed key). The consumer runs its OLD path: a failed read is
 *              never turned into "nobody" (which would file a known person's photo as a guest) and never into a person.
 *   `nobody`   the record answers and there is no person to name: no row, undecided, ignored, left, removed, or a row that carries no provenance. The
 *              consumer treats the sender as unknown, whatever the old tables still say (that is what the switch is for). `decided` says whether a
 *              DECISION is behind it (an ignore, a Release, a removal): a consumer whose older answer is an id the SITE maps by itself (a Telegram id) must
 *              not send that id for a decided "nobody"; for no row at all, or a sender only seen, it sends the id as before.
 *   `person`   a roster username, a role and the times. The consumer files the sender under that name.
 *
 * FAIL SAFE: nothing is promoted by omission. `person` needs a username that `resolveIdentity` itself found and ranked (named, decided by a known
 * decider, with an active account where one is recorded); anything else is `nobody`, anything unreadable `error`.
 *
 * PRIVACY: the answer carries a roster username, the trip name, a role and times; never the sender key, a phone number or a channel id, and nothing is
 * logged here but one fixed-word line on an error (a SQLSTATE or error name, never a value).
 */
import type pg from "pg";
import { featureEnabled } from "../feature-switches.js";
import { structuredLog } from "../redaction.js";
import { resolveIdentity, SINGLE_IDENTITY_SWITCH, type IdentityChannel, type IdentityRole } from "./resolve.js";

type Queryable = Pick<pg.Pool, "query">;

/** The per-trip switch for consumers that answer from the record (shared/feature-switches.js). */
export const SINGLE_IDENTITY_READ_SWITCH = "single_identity_read";

export type IdentityRead =
  | { kind: "off" }
  | { kind: "error" }
  /** `decided`: the record holds a DECISION that says nobody (an ignore, a Release, a removal, an unprovenanced name), not merely no row or a sender only seen. */
  | { kind: "nobody"; decided: boolean }
  | { kind: "person"; username: string; displayName: string | null; role: IdentityRole | null; lastSeenAt: string | null; lastPhotoAt: string | null };

/** Both switches, as the literal `true` and nothing else; anything unreadable is off. Never throws. */
export async function identityReadOn(db: Queryable, tripId: string, log?: (line: string) => void): Promise<boolean> {
  try {
    if (!(await featureEnabled(db, tripId, SINGLE_IDENTITY_SWITCH, log))) return false;
    return await featureEnabled(db, tripId, SINGLE_IDENTITY_READ_SWITCH, log);
  } catch {
    return false;
  }
}

const errorCode = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
  return error instanceof Error && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : "UNKNOWN";
};

/**
 * What the identity record says about one sender, for a consumer that is switched to read it. Never throws. `switchOn` lets a caller that has already
 * read the switches (a loop over many senders) skip the two reads; omit it to have them read here.
 */
export async function readIdentity(
  db: Queryable,
  tripId: string,
  channel: IdentityChannel,
  senderKey: string,
  options: { log?: (line: string) => void; switchOn?: boolean } = {},
): Promise<IdentityRead> {
  try {
    if (!(options.switchOn ?? (await identityReadOn(db, tripId, options.log)))) return { kind: "off" };
    const result = await resolveIdentity(db, tripId, channel, senderKey, options.log ? { log: options.log } : {});
    // `disabled` here means single_identity went off between the two reads; `rejected` is a malformed call. Neither is an answer about the sender.
    if (result.kind === "disabled" || result.kind === "rejected") return { kind: result.kind === "disabled" ? "off" : "error" };
    if (result.kind === "none") return { kind: "nobody", decided: false };
    const identity = result.identity;
    // A row that was only SEEN (no decision, not ignored) is nobody but decides nothing; one an organizer ignored or released, a removal, or a row whose
    // account no longer holds a membership does decide: the consumer must not look the sender up in an older table that still names somebody.
    if (identity.username === null) return { kind: "nobody", decided: identity.decidedBy !== null || identity.state === "ignored" || identity.noPersonReason === "removed" };
    return {
      kind: "person", username: identity.username, displayName: identity.displayName, role: identity.role,
      lastSeenAt: identity.lastSeenAt, lastPhotoAt: identity.lastPhotoAt,
    };
  } catch (error) {
    options.log?.(structuredLog("warn", "identity.read_failed", { channel, safe_error_code: errorCode(error) }));
    return { kind: "error" };
  }
}
