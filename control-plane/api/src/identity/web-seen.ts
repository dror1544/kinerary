/**
 * WEB CHAT LAST SEEN (single-message-identity project, PR 5; owner decision 4, 2026-12-16: the web chat gets identity rows, derived from the
 * login, never prompted). One call per room message the web poller reads from a signed-in site user; it queues ONE background task through
 * `identityShadow(...).webSighting`, which writes only with `single_identity` on for the trip.
 *
 * WHO AND WHEN, never from the text. The username is the site SESSION's author (the site authenticated it when the message was posted; nothing in
 * a message body reaches this module). The sender key is the relay's own `webSenderId` (HMAC of trip and username), the same id the room's gate
 * uses. The time is the MESSAGE's own (`created_at`, never in the future): the poller re-reads the room from the start when the relay restarts, and
 * stamping those messages with the wall clock would mark everyone as just seen. Throttled on the message's time, ten minutes per sender, like
 * Telegram (`telegram-seen.ts`): a burst of messages, or a re-read, is one write.
 *
 * NO PROMPT, NO CLAIM, NOTHING SENT TO ANYONE. A removed member gets no new row (the writers refuse the removed username).
 * BEST EFFORT: returns at once, never throws, never waits for the database; a failure is the shadow's one fixed log line.
 */
import type pg from "pg";
import { webSenderId } from "../relay/web/text.js";
import { SITE_USERNAME } from "./resolve.js";
import { identityShadow } from "./shadow.js";
import { structuredLog } from "../redaction.js";
import { SIGHTING_THROTTLE_MS } from "./write.js";

const MAX_REMEMBERED = 5000;
const remembered = new WeakMap<object, Map<string, number>>();

export interface WebSightingInput {
  tripId: string;
  /** The room's HMAC key (`relay.web_chat.room_id_secret_ref`). */
  roomKey: string | Buffer;
  /** The site session's username of the message's author. */
  author: string;
  /** The message's own time, in epoch milliseconds. */
  createdAtMs: number;
  log?: (line: string) => void;
  now?: () => number;
}

/** Queues the sighting of this message's author. Never throws, never waits. */
export function noteWebSighting(db: pg.Pool, input: WebSightingInput): void {
  try {
    if (typeof input.tripId !== "string" || input.tripId.length === 0 || typeof input.author !== "string" || input.author.length === 0) return;
    if (!Number.isFinite(input.createdAtMs) || input.createdAtMs <= 0) return;
    const now = (input.now ?? Date.now)();
    const at = Math.min(input.createdAtMs, now);
    let seen = remembered.get(db);
    if (!seen) { seen = new Map(); remembered.set(db, seen); }
    const key = `${input.tripId}\u0000${input.author}`;
    const last = seen.get(key);
    // Within ten minutes of the last one noted, or OLDER than it (a re-read from the start): nothing new to say.
    if (last !== undefined && at - last < SIGHTING_THROTTLE_MS) return;
    // The username must be a handle the site's own routes and its mirror accept: anything else is dropped with a fixed word (never the value), so one
    // oddly shaped name can neither become a row nor, later, a row the site refuses. Remembered like a sighting, so it is said once per ten minutes.
    if (!SITE_USERNAME.test(input.author)) {
      seen.delete(key);
      seen.set(key, at);
      try { input.log?.(structuredLog("warn", "identity.web_sighting_refused", { reason: "username_shape" })); } catch { /* the log is not this module's to repair */ }
      return;
    }
    const senderKey = webSenderId(input.roomKey, input.tripId, input.author);
    seen.delete(key);
    seen.set(key, at);
    while (seen.size > MAX_REMEMBERED) seen.delete(seen.keys().next().value as string);
    identityShadow(db, { ...(input.log ? { log: input.log } : {}), now: () => now }).webSighting(input.tripId, senderKey, input.author, new Date(at));
  } catch {
    // The room's own turn is not this module's to fail (a key that is too short throws here; the room's gate says so itself).
  }
}

/** Forgets the in-memory throttle of one pool (a test). */
export function resetWebSightingThrottle(db: pg.Pool): void {
  remembered.delete(db);
}
