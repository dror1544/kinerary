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
import { isPrivateChatId, WEB_ROOM_CHAT_ID } from "../identity.js";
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
