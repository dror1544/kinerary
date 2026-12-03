/**
 * What became of a photo the relay tried to save, written so the companion can ask for it later (companion-mcp.ts `get_photo_saves`).
 *
 * Counts only, by design: the table holds the trip, the platform, whether it was a group, how it was asked for and when. It never
 * holds a name, a number, a chat or message id or a file. Best effort: a failed write is nobody's problem but the history's, and
 * never reaches the photo or the chat.
 */
import type pg from "pg";

export type PhotoOutcome = "saved" | "refused" | "lost";
export interface PhotoOutcomeEntry {
  tripId: string;
  platform: "telegram" | "whatsapp";
  group: boolean;
  mode: "auto" | "requested";
}

/** Rows older than this are removed as the relay writes (roughly one write in fifty does the sweep). */
export const PHOTO_SAVE_LOG_DAYS = 7;

export async function recordPhotoOutcome(db: Pick<pg.Pool, "query">, entry: PhotoOutcomeEntry, outcome: PhotoOutcome): Promise<void> {
  await db.query(
    "INSERT INTO control_plane.photo_save_log (trip_id, platform, group_chat, mode, outcome) VALUES ($1, $2, $3, $4, $5)",
    [entry.tripId, entry.platform, entry.group, entry.mode, outcome],
  );
  if (Math.random() < 0.02) {
    await db.query("DELETE FROM control_plane.photo_save_log WHERE recorded_at < now() - ($1::int * interval '1 day')", [PHOTO_SAVE_LOG_DAYS]);
  }
}
