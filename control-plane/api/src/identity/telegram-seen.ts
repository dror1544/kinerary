/**
 * TELEGRAM LAST SEEN (single-message-identity project, PR 4; owner decision 1, 2026-12-16: record it, throttled to ten minutes, behind its own
 * sub-switch). One call per Telegram message that reaches a bound trip chat's companion gate, from a person; it queues ONE background sighting
 * through `identityShadow(...).sighting`, which writes only with BOTH `single_identity` and `single_identity_telegram_seen` on for that trip
 * (`recordSighting` decides, and throttles again in SQL).
 *
 * BEST EFFORT, AND NEVER THE MESSAGE'S PROBLEM. This returns at once, never throws, never waits for the database, and a failure is the shadow's one
 * fixed log line. A message sent through a trip with both switches off costs a map lookup and (once per sender per ten minutes) one queued task,
 * which reads the cached switch and writes nothing.
 *
 * WHO COUNTS. A person: the sender id is a positive Telegram user id (a group's id is negative and is never a sender), not a bot, and the message is
 * not a channel or anonymous-admin post (`sender_chat`: its `from` is the group or a service account, not a person). What is stored is the id (the
 * sender key, as `trip_person_links` stores it), a time, and for an undecided sender the CLEANED first name (`telegramDisplayName`: the rule the
 * identity prompts already use; never the @handle, never the surname). No text, message id, media id or chat id.
 */
import type pg from "pg";
import { telegramDisplayName } from "../identity.js";
import { identityShadow } from "./shadow.js";
import { SIGHTING_THROTTLE_MS } from "./write.js";

const SENDER_ID = /^[0-9]{1,20}$/;
/** Telegram's own service account: what a channel post auto-forwarded into a discussion group, and other service messages, are "from". Not a person. */
const TELEGRAM_SERVICE_ID = "777000";
const MAX_REMEMBERED = 5000;
const remembered = new WeakMap<object, Map<string, number>>();

export interface TelegramSightingInput {
  tripId: string;
  /** The Telegram message, as the update carried it (only the fields below are read). */
  message: { from?: { id?: number | string; is_bot?: boolean; first_name?: unknown; username?: unknown } | undefined; sender_chat?: unknown; date?: number };
  /** The message carries a photo (an image attachment). */
  photo: boolean;
  log?: (line: string) => void;
  now?: () => number;
}

/** Whether this message's sender is a person whose sighting may be recorded. Pure. */
export function sightingSender(message: TelegramSightingInput["message"]): string | null {
  const from = message?.from;
  if (!from || from.is_bot === true || message.sender_chat !== undefined && message.sender_chat !== null) return null;
  const id = typeof from.id === "number" ? String(from.id) : typeof from.id === "string" ? from.id : null;
  return id !== null && SENDER_ID.test(id) && id.replace(/^0+/, "") !== TELEGRAM_SERVICE_ID ? id : null;
}

/** Queues the sighting of this message's sender, if there is a person to record. Never throws, never waits. */
export function noteTelegramSighting(db: pg.Pool, input: TelegramSightingInput): void {
  try {
    const senderId = sightingSender(input.message);
    if (senderId === null || typeof input.tripId !== "string" || input.tripId.length === 0) return;
    const now = (input.now ?? Date.now)();
    let seen = remembered.get(db);
    if (!seen) { seen = new Map(); remembered.set(db, seen); }
    const key = `${input.tripId}\u0000${senderId}\u0000${input.photo ? "photo" : "message"}`;
    const last = seen.get(key);
    if (last !== undefined && now - last < SIGHTING_THROTTLE_MS) return;
    seen.delete(key);
    seen.set(key, now);
    while (seen.size > MAX_REMEMBERED) seen.delete(seen.keys().next().value as string);
    // The platform's own send time when it says one and it is not in the future; otherwise now.
    const sentAt = typeof input.message.date === "number" && input.message.date > 0 ? input.message.date * 1000 : now;
    const at = new Date(Math.min(sentAt, now));
    identityShadow(db, { ...(input.log ? { log: input.log } : {}), now: () => now }).sighting(input.tripId, "telegram", senderId, {
      at, displayName: telegramDisplayName(input.message.from)?.firstName ?? null, photo: input.photo,
    });
  } catch {
    // The message's own turn is not this module's to fail.
  }
}

/** Forgets the in-memory throttle of one pool (a test). */
export function resetTelegramSightingThrottle(db: pg.Pool): void {
  remembered.delete(db);
}
