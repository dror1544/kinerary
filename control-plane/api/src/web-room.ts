/**
 * A trip's web chat room: its one open `web` binding (docs/specs/sprint-9/x-web-group-chat.md, S4).
 *
 * The room is the chat on the trip's own site. Its binding is what lets the relay route it like a group to the trip's
 * companion (`resolveChatRoute`), and what the outbound scope check reads to decide which gateway may act in it
 * (`outboundChatAllowed`). Nothing here sends or reads a message, and NOTHING CALLS `ensureWebRoomBinding` YET except tests:
 * S6 calls it when the trip's `web_chat` switch is on.
 *
 * THE ID. `web_<32 hex>@r`, a keyed hash of the trip id (`webRoomChatId`, identity.ts): the same construction as a WhatsApp
 * alias, so a room's id is not the trip's and cannot be enumerated from it. The key is a parameter; this module reads no
 * environment, and which secret S6 passes is S6's wiring.
 *
 * ONE OPEN ROOM PER TRIP is a database fact (`telegram_chat_bindings_web_room_idx`), and the lookup below is by TRIP, not by
 * the derived id: a rotated key must find the room that exists, not mint a second one.
 *
 * THE PROFILE comes from where a group binding gets it (`openBinding` in group-binding.ts): the trip's own
 * (`trips.hermes_profile`), else the profile of the trip's latest binding that has one. THIS COPIES THAT RULE, because
 * group-binding.ts is not this slice's file; `web-room-binding.test.ts` pins that the two agree on every case.
 */
import { randomBytes } from "node:crypto";
import type pg from "pg";
import { webRoomChatId } from "./identity.js";
import { NOT_RETIRED_SQL } from "./trip-retirement.js";

export type EnsureWebRoomResult =
  /** `hermesProfile` is the ROOM ROW's own profile (what routing and the scope check read), which for a room that already existed is the one it was opened with. */
  | { ok: true; bindingId: string; chatId: string; hermesProfile: string | null; created: boolean }
  /** `TRIP_NOT_FOUND`: no such trip, or one that was torn down. `NO_COMPANION_PROFILE`: the trip has no companion to answer in the room. */
  | { ok: false; reason: "TRIP_NOT_FOUND" | "NO_COMPANION_PROFILE" };

type Queryable = Pick<pg.Pool, "query">;

interface OpenRoom { id: string; chat_id: string; hermes_profile: string | null }

const readOpenRoom = async (db: Queryable, tripId: string): Promise<OpenRoom | undefined> =>
  (await db.query<OpenRoom>(
    "SELECT id, chat_id, hermes_profile FROM control_plane.telegram_chat_bindings WHERE trip_id = $1 AND platform = 'web' AND closed_at IS NULL",
    [tripId],
  )).rows[0];

/**
 * Creates the trip's open web room binding, or returns the one it has. Idempotent and safe to call concurrently.
 *
 * Refuses (returns `ok: false`, writes nothing) a trip that does not exist or is retired, and a trip with no companion
 * profile. THROWS on a key under 32 bytes, before any write. A room that already exists is returned AS IT IS, profile
 * included: this never repoints it. That is the rule for every binding (provisioner.py fills a NULL profile and otherwise
 * leaves one alone: "a chat pointing at some other profile is a decision, not a gap"), and a profile change is a write that
 * changes which gateway may act in the chat. A room whose trip's companion was rebuilt under another name is therefore S6's
 * to notice (it reads the trip's profile and the room's), not this function's to fix silently.
 */
export async function ensureWebRoomBinding(db: Queryable, tripId: string, key: string | Buffer): Promise<EnsureWebRoomResult> {
  const trip = await db.query<{ hermes_profile: string | null }>(
    `SELECT coalesce(
              t.hermes_profile,
              (SELECT b.hermes_profile
                 FROM control_plane.telegram_chat_bindings b
                WHERE b.trip_id = t.id AND b.hermes_profile IS NOT NULL
                ORDER BY b.created_at DESC
                LIMIT 1)) AS hermes_profile
       FROM control_plane.trips t
      WHERE t.id = $1 AND ${NOT_RETIRED_SQL}`,
    [tripId],
  );
  if (!trip.rows[0]) return { ok: false, reason: "TRIP_NOT_FOUND" };
  const hermesProfile = trip.rows[0].hermes_profile;
  if (!hermesProfile) return { ok: false, reason: "NO_COMPANION_PROFILE" };

  // The id is computed first so a bad key fails before anything is read or written.
  const chatId = webRoomChatId(key, tripId);

  const existing = await readOpenRoom(db, tripId);
  if (existing) return existingRoom(existing);

  const bindingId = `tcb_${randomBytes(16).toString("hex")}`;
  // ON CONFLICT with no target: either unique index (this trip's open room, or this chat id) means a concurrent call won.
  const inserted = await db.query(
    `INSERT INTO control_plane.telegram_chat_bindings (id, chat_id, trip_id, hermes_profile, platform)
     SELECT $1, $2, t.id, $4, 'web'
       FROM control_plane.trips t
      WHERE t.id = $3 AND ${NOT_RETIRED_SQL}
     ON CONFLICT DO NOTHING`,
    [bindingId, chatId, tripId, hermesProfile],
  );
  if (inserted.rowCount) return { ok: true, bindingId, chatId, hermesProfile, created: true };

  const winner = await readOpenRoom(db, tripId);
  if (winner) return existingRoom(winner);
  // Nothing inserted and no room: the trip was retired in between, or this chat id is held by another trip's open binding
  // (a collision of a 128-bit hash). Either way there is no room to return, and saying so loudly beats an invented success.
  throw new Error("ensureWebRoomBinding: the room could not be opened (the trip was retired, or its room id is already bound elsewhere)");
}

const existingRoom = (room: OpenRoom): EnsureWebRoomResult =>
  ({ ok: true, bindingId: room.id, chatId: room.chat_id, hermesProfile: room.hermes_profile, created: false });
