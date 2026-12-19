/**
 * The trip's own chats by name, for a scheduled message made from a private chat
 * (docs/specs/sprint-9/x-system-send-channels.md, S3b).
 *
 * A companion in a private chat does not know the group's chat id, and must not be handed one to copy. Hermes carries a cron job's
 * delivery target as a string and passes an unknown word through to the adapter as written, so the companion writes
 * `telegram:trip-group` (the trip's Telegram group) or `telegram:trip-room` (its web chat room) and THIS module turns the word into
 * the real chat id at send time, from the calling gateway's own open bindings. Nothing else changes: the id it returns goes through
 * the same scope check and the same system-send policy as any chat id the gateway sent, so WhatsApp stays refused, an off service
 * stays off, and a gateway can only reach its own trip's chats.
 *
 * Fail safe: no match, more than one chat, a profile that serves more than one trip, or a retired trip, resolves to null and the send is refused.
 */
import type pg from "pg";
import { isPrivateChatId, WEB_ROOM_CHAT_ID, WHATSAPP_PRIVATE_CHAT_ID } from "../identity.js";
import { SWITCH_CLOSED_REASON } from "../organizer-trips.js";
import { NOT_RETIRED_SQL } from "../trip-retirement.js";

export const TRIP_GROUP_ALIAS = "trip-group";
export const TRIP_ROOM_ALIAS = "trip-room";

export function isTripChatAlias(chatId: string): boolean {
  return chatId === TRIP_GROUP_ALIAS || chatId === TRIP_ROOM_ALIAS;
}

/** The chat id the alias names for the trip bound to `profile`, or null. */
export async function resolveTripChatAlias(
  db: Pick<pg.Pool, "query">,
  profile: string,
  alias: string,
): Promise<string | null> {
  if (!isTripChatAlias(alias) || !profile) return null;
  const rows = await db.query<{ chat_id: string; trip_id: string }>(
    `SELECT b.chat_id, b.trip_id FROM control_plane.telegram_chat_bindings b
       JOIN control_plane.trips t ON t.id = b.trip_id AND ${NOT_RETIRED_SQL}
      WHERE b.hermes_profile = $1 AND b.closed_at IS NULL ORDER BY b.created_at, b.id`,
    [profile],
  );
  // One profile can be named by several trips: a word that could mean more than one trip's chat means none.
  if (new Set(rows.rows.map((row) => row.trip_id)).size !== 1) return null;
  const wanted = rows.rows
    .map((row) => row.chat_id)
    .filter((id) => !isPrivateChatId(id) && (alias === TRIP_ROOM_ALIAS ? WEB_ROOM_CHAT_ID.test(id) : /^-\d{1,20}$/.test(id)));
  return wanted.length === 1 ? wanted[0]! : null;
}

/**
 * Where a reminder goes when the chat it was aimed at no longer belongs to the sender. A private chat is bound to ONE trip at a time, so
 * when the person switches to a newer trip the older trip's reminder there is refused. The reminder goes to the profile's OWN trip chat
 * (the group first, then the web room) only when ALL of these hold: this profile's binding on that chat was closed BY A SWITCH
 * (`organizer_switch`, not an unlink, a removal or a destroyed trip: those people said no), the chat is open for another trip now, this profile
 * has no open binding on it, and the group or room belongs to the SAME trip the switched-away binding did (a profile several trips share
 * never sends one trip's reminder to another trip's family). Returns the destination and the source chat's platform, or null (stays refused).
 */
export async function resolvePrivateReminderFallback(
  db: Pick<pg.Pool, "query">,
  profile: string,
  chatId: string,
): Promise<{ chatId: string; sourcePlatform: string } | null> {
  if (!profile || !(isPrivateChatId(chatId) || WHATSAPP_PRIVATE_CHAT_ID.test(chatId))) return null;
  const history = await db.query<{ trip_id: string; open: boolean; closed_reason: string | null; platform: string | null }>(
    `SELECT b.trip_id, (b.closed_at IS NULL) AS open, b.closed_reason, COALESCE(to_jsonb(b)->>'platform', 'telegram') AS platform
       FROM control_plane.telegram_chat_bindings b WHERE b.chat_id = $1 AND (b.closed_at IS NULL OR b.hermes_profile = $2)`,
    [chatId, profile],
  );
  const open = history.rows.filter((row) => row.open);
  const mine = history.rows.filter((row) => !row.open && row.closed_reason === SWITCH_CLOSED_REASON);
  // Open for another trip now (none of this profile's: an open row of mine would have been in scope), and switched away from by me.
  if (open.length === 0 || mine.length === 0) return null;
  const tripIds = new Set(mine.map((row) => row.trip_id));
  if (tripIds.size !== 1) return null;
  const tripId = [...tripIds][0]!;
  if (open.some((row) => row.trip_id === tripId)) return null;
  const own = await db.query<{ chat_id: string; trip_id: string }>(
    `SELECT b.chat_id, b.trip_id FROM control_plane.telegram_chat_bindings b
       JOIN control_plane.trips t ON t.id = b.trip_id AND ${NOT_RETIRED_SQL}
      WHERE b.hermes_profile = $1 AND b.closed_at IS NULL ORDER BY b.created_at, b.id`,
    [profile],
  );
  if (own.rows.some((row) => row.trip_id !== tripId)) return null; // the profile serves another live trip too: a guess, so none
  const only = (test: (id: string) => boolean) => { const ids = own.rows.map((r) => r.chat_id).filter((id) => !isPrivateChatId(id) && test(id)); return ids.length === 1 ? ids[0]! : null; };
  const destination = only((id) => /^-\d{1,20}$/.test(id)) ?? only((id) => WEB_ROOM_CHAT_ID.test(id));
  return destination ? { chatId: destination, sourcePlatform: mine[0]!.platform === "whatsapp" ? "whatsapp" : "telegram" } : null;
}
