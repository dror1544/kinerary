/**
 * WHO WAS SEEN IN A TRIP'S WHATSAPP GROUP (docs/specs/sprint-9/x-whatsapp-identity-link.md, Behaviour 1; migration 20261206140000).
 *
 * The bridge is a linked device, so the relay sees every message of a bound group. Nothing durable says who wrote, so a family member who
 * only ever writes text is "Unknown" on the People tile. This module notes, for a message the relay is already handling, THAT a sender was
 * seen: a time, a kind (`message` or `photo`) and, until somebody decides who they are, the display name they chose. It never keeps
 * message text, a message id, a media id, a chat id, a phone number or the real WhatsApp id (D9): the sender is the relay's keyed hash.
 *
 * WHAT IT PROMISES THE MESSAGE'S OWN TURN: nothing here is awaited by the caller. `note` schedules one write on its own promise and
 * returns; a write that fails is a counter in the log and nothing else (AC-4). The in-memory throttle means a chatty group costs one
 * write per (trip, sender, kind) per ten minutes.
 *
 * FAIL SAFE. The switch `whatsapp_identity_link` is read through `featureEnabled` (which is OFF for anything it cannot read) and remembered
 * for `SWITCH_CACHE_MS`, so a group's messages cost one switch read per trip per half minute, not one per message. A trip whose switch is
 * off, unknown or unreadable records nothing and the relay makes no other call on this feature's behalf (AC-1). The price of the cache
 * is that switching on or off takes up to half a minute to reach a running relay.
 */
import { randomBytes } from "node:crypto";
import type pg from "pg";
import { featureEnabled } from "../../feature-switches.js";
import { identityShadow } from "../../identity/shadow.js";
import { structuredLog } from "../../redaction.js";
import { RETIRED_SLUG_PREFIX } from "../../trip-retirement.js";

export const IDENTITY_LINK_SWITCH = "whatsapp_identity_link";
export const IDENTITY_PROMPT_SWITCH = "whatsapp_identity_prompt";
/** One database write per (trip, sender, kind) per this long. */
export const PRESENCE_THROTTLE_MS = 10 * 60_000;
/** How long a switch answer is remembered by the relay. */
export const SWITCH_CACHE_MS = 30_000;
/** An undecided sender not seen for this long is forgotten (spec: retention, Q9). */
export const PRESENCE_RETENTION_MS = 60 * 24 * 60 * 60_000;
const MAX_REMEMBERED = 5000;

export type SightingKind = "message" | "photo";

export const presenceRowId = () => `wip_${randomBytes(16).toString("hex")}`;

export interface PresenceDeps {
  db: pg.Pool;
  now?: () => number;
  log?: (line: string) => void;
}

export class WhatsAppPresence {
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  /** (trip, sender, kind) → when it was last written. Bounded; the oldest go first. */
  private readonly written = new Map<string, number>();
  private readonly switches = new Map<string, { on: boolean; until: number }>();
  private readonly pending = new Set<Promise<void>>();

  constructor(private readonly deps: PresenceDeps) {
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => {});
  }

  /** Waits for the writes started so far (tests; the loop never waits). */
  async settled(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  /** Whether a switch is on for a trip, remembered for half a minute. Never throws; anything unreadable is off. */
  async switchOn(tripId: string, name: string): Promise<boolean> {
    const key = `${tripId}\u0000${name}`;
    const at = this.now();
    const hit = this.switches.get(key);
    if (hit && hit.until > at) return hit.on;
    let on = false;
    try { on = await featureEnabled(this.deps.db, tripId, name, this.log); } catch { on = false; }
    this.switches.set(key, { on, until: at + SWITCH_CACHE_MS });
    while (this.switches.size > MAX_REMEMBERED) this.switches.delete(this.switches.keys().next().value as string);
    return on;
  }

  /** Forgets a remembered switch answer (a claim, a test). */
  forgetSwitches(): void { this.switches.clear(); }

  private remember(key: string, at: number): void {
    this.written.delete(key);
    this.written.set(key, at);
    while (this.written.size > MAX_REMEMBERED) this.written.delete(this.written.keys().next().value as string);
  }

  /**
   * Notes that a sender was seen. Returns the write's promise when a database write was SCHEDULED (the first sighting of a kind for a
   * sender, or the first after ten minutes, or the first after they left; it never rejects), or null when the throttle absorbed it.
   * Never throws, never waits: the caller may await the promise only if it needs the row (the prompt does), never for the message's turn.
   * `displayName` is the cleaned push name or null; the write drops it for a sender who is linked or ignored.
   */
  note(input: { tripId: string; senderId: string; kind: SightingKind; displayName: string | null }): Promise<void> | null {
    const at = this.now();
    const key = `${input.tripId}\u0000${input.senderId}\u0000${input.kind}`;
    const last = this.written.get(key);
    if (last !== undefined && at - last < PRESENCE_THROTTLE_MS) return null;
    this.remember(key, at);
    const running: Promise<void> = this.write(input, new Date(at))
      .catch((error) => {
        // Not remembered as written, so the next message tries again; one fixed line, no sender, no name, no text.
        this.written.delete(key);
        this.log(structuredLog("warn", "whatsapp.presence_failed", { safe_error_code: error instanceof Error ? error.name : "UNKNOWN" }));
      })
      .finally(() => { this.pending.delete(running); });
    this.pending.add(running);
    // The same fact for the new identity record (single_identity, PR 3): started on its own, never part of `running`, so the old write's
    // success, failure and un-remembered throttle key are exactly as before. Nothing happens for a trip whose switch is off.
    identityShadow(this.deps.db, { log: this.log, now: this.now }).sighting(input.tripId, "whatsapp", input.senderId, {
      at: new Date(at), displayName: input.displayName, photo: input.kind === "photo",
    });
    return running;
  }

  /** The counter for a group message whose sender the bridge could not resolve (nothing else is done for it). */
  noteUnresolved(): void {
    this.log(structuredLog("info", "whatsapp.presence_unresolved", {}));
  }

  private async write(input: { tripId: string; senderId: string; kind: SightingKind; displayName: string | null }, at: Date): Promise<void> {
    await this.deps.db.query(
      `INSERT INTO control_plane.whatsapp_chat_presence (id, trip_id, sender_id, first_seen_at, last_seen_at, last_photo_at, display_name, state)
       SELECT $1, $2, $3, $4, $4, $5,
              CASE WHEN EXISTS (SELECT 1 FROM control_plane.trip_person_links l WHERE l.trip_id = $2 AND l.platform = 'whatsapp' AND l.telegram_user_id = $3)
                   THEN NULL ELSE $6::text END,
              'seen'
       ON CONFLICT (trip_id, sender_id) DO UPDATE SET
         last_seen_at  = GREATEST(whatsapp_chat_presence.last_seen_at, EXCLUDED.last_seen_at),
         last_photo_at = CASE WHEN EXCLUDED.last_photo_at IS NULL THEN whatsapp_chat_presence.last_photo_at
                              ELSE GREATEST(COALESCE(whatsapp_chat_presence.last_photo_at, EXCLUDED.last_photo_at), EXCLUDED.last_photo_at) END,
         state         = CASE WHEN whatsapp_chat_presence.state = 'left' THEN 'seen' ELSE whatsapp_chat_presence.state END,
         left_at       = CASE WHEN whatsapp_chat_presence.state = 'left' THEN NULL ELSE whatsapp_chat_presence.left_at END,
         display_name  = CASE WHEN whatsapp_chat_presence.state = 'ignored'
                                OR EXISTS (SELECT 1 FROM control_plane.trip_person_links l WHERE l.trip_id = whatsapp_chat_presence.trip_id AND l.platform = 'whatsapp' AND l.telegram_user_id = whatsapp_chat_presence.sender_id)
                              THEN NULL
                              ELSE COALESCE(EXCLUDED.display_name, whatsapp_chat_presence.display_name) END`,
      [presenceRowId(), input.tripId, input.senderId, at, input.kind === "photo" ? at : null, input.displayName && input.displayName.length <= 80 ? input.displayName : null],
    );
  }

  /**
   * The bridge reported this sender leaving the group: a sender who has a row is marked `left` (never deleted, and their link, if any,
   * stays: AC-14). The next message of theirs sets it back. Nothing for a sender with no row. Never throws.
   */
  noteLeft(input: { tripId: string; senderId: string }): void {
    for (const kind of ["message", "photo"] as const) this.written.delete(`${input.tripId}\u0000${input.senderId}\u0000${kind}`);
    const at = new Date(this.now());
    const running: Promise<void> = this.deps.db
      .query(
        `UPDATE control_plane.whatsapp_chat_presence SET state = 'left', left_at = $3
          WHERE trip_id = $1 AND sender_id = $2 AND state = 'seen'`,
        [input.tripId, input.senderId, at],
      )
      .then(() => undefined)
      .catch((error) => {
        this.log(structuredLog("warn", "whatsapp.presence_failed", { safe_error_code: error instanceof Error ? error.name : "UNKNOWN" }));
      })
      .finally(() => { this.pending.delete(running); });
    this.pending.add(running);
    identityShadow(this.deps.db, { log: this.log, now: this.now }).left(input.tripId, "whatsapp", input.senderId);
  }

}

/**
 * Run by the relay's own hourly sweep (presence-sweep.ts), NOT as a side effect of a write: a relay whose trips all have the switch off
 * writes nothing and used to purge nothing. A linked, ignored or blocked row is a decision, and stays.
 *
 * Deletes every trip's undecided sender not seen for 60 days, and EVERY row of a retired trip (teardown renames a trip's slug with the
 * `retired-` prefix and keeps its row, so the cascade on delete never fires for it: a retired trip keeps nothing of who spoke in its
 * group). Returns how many.
 */
export async function purgeStalePresence(db: pg.Pool, now: Date): Promise<number> {
  const result = await db.query(
    `DELETE FROM control_plane.whatsapp_chat_presence p
      WHERE (p.state IN ('seen', 'left') AND p.last_seen_at < $1
             AND (p.blocked_until IS NULL OR p.blocked_until < $2)
             AND NOT EXISTS (SELECT 1 FROM control_plane.trip_person_links l WHERE l.trip_id = p.trip_id AND l.platform = 'whatsapp' AND l.telegram_user_id = p.sender_id))
         OR EXISTS (SELECT 1 FROM control_plane.trips t WHERE t.id = p.trip_id AND t.slug LIKE '${RETIRED_SLUG_PREFIX}%')`,
    [new Date(now.getTime() - PRESENCE_RETENTION_MS), now],
  );
  return result.rowCount ?? 0;
}
