/**
 * The relay's web loop: the trip site's chat room, pulled and answered (docs/specs/sprint-9/x-web-group-chat.md, S6;
 * AC-18 to AC-22, AC-24, AC-24a).
 *
 * The site never calls out; the relay pulls, as it does from the WhatsApp bridge. For each trip whose `web_chat` switch is ON
 * and that has a companion profile there is ONE loop: it long-polls the trip's site through the runtime gateway
 * (`GET .../chat/pending?after=<cursor>&wait=25`), reads the rows in the site's order, and gives them to the room's turn queue
 * (`rooms.ts`), which runs each addressed row through the SAME `companionGate` Telegram and WhatsApp use and pushes the result to
 * the gateway of the room's profile.
 *
 * WHICH TRIPS. The trip list is re-read every REFRESH_MS. A trip whose switch is off (or unreadable: off) has its loop stopped
 * and its room dropped: nothing is polled for it (AC-24). A trip with no companion profile has no room (`ensureWebRoomBinding`
 * refuses it, said once). At most MAX_ROOMS loops hold a poll at once; one loop per trip.
 *
 * THE ROOM AND ITS PROFILE come from the binding row (`ensureWebRoomBinding`, then `resolveInbound` for each turn), never from a
 * message or a request: AC-18.
 *
 * THE CURSOR is per trip, in memory, and starts at 0 after a restart (AC-20). The loop advances it as it READS, because every row
 * it keeps is in the room's queue: what is pending and addressed is queued for delivery, what is not is skipped by its state, so a
 * restart delivers each pending row once and never a delivered one again. A row that cannot be delivered is not lost by the
 * cursor: it waits in the queue (still `pending` at the site) until it is pushed or ten minutes old.
 *
 *   relay_state 'pending', addressed 1   a turn. Queued; created within ten minutes (AC-21), else never pushed.
 *   addressed 0                          "Ask companion" off (AC-22): overheard context, NEVER a turn in the `default` Bot behavior. It does
 *                                        not go through the gate at all: the gate's other doors (a name, the "?" window, the conversation
 *                                        window, the group judge) would each be able to admit it, and the member said it is for the family.
 *                                        Held only if written within the overheard window (a restart re-reads from 0). In a `judge` or
 *                                        `quiet` room (D11) a row that is still `local` and was written after this loop began is put to
 *                                        the room's `gateLocal`; if it is forwarded it is promoted `local -> delivered` (AC-54).
 *   'delivered' (read after a restart)   a turn a previous process forwarded and nothing answered, addressed or not (AC-54): marked
 *                                        `unanswered` once it is two minutes old, so the site stops saying the companion is writing.
 *                                        An unaddressed one is also read as context only, never forwarded again.
 *   anything else                        skipped.
 *
 * THE WIRE. `source.platform` is the gateway's PRIMARY platform ("telegram"), as WhatsApp's is (spec 625 AC-0; the relay alone
 * knows the chat is a room, from the binding row). `chat_type` is "group", never "dm": a private chat is where the SOUL grants
 * organizer-only actions. `thread_id` is the constant "room": Hermes then keys the session by the room and not by the sender, so
 * every member shares ONE session, with each message prefixed by its sender's name (spike lever 1). `user_id` is an opaque id
 * derived from the trip and the member's username under the room key; `user_name` is the site's display name. A member's role is
 * not put on the wire. The member's username is no wire field either; it reaches the companion only as the gate's
 * `[sender's trip username: ...]` line on the text (the companion needs it as `add_moment`'s `author`).
 *
 * ATTACHMENTS (S7). A row may carry files (id, name, type, size). Their BYTES are fetched in the gate, through the gateway's media route,
 * for a turn the gate FORWARDS and for no other row: an overheard row (toggle off) and a turn the gate refuses never fetch (AC-26). The
 * fetched files are re-hosted exactly as WhatsApp's and Telegram's are (`attachMediaWith`, the same MediaStore, 25 MB), and the ack then
 * NAMES the files that were taken in, so the member sees "read by the companion" only for a file the companion really got (AC-27). A
 * relay wired without a media plane does not fetch; it says so (`relay.web_chat_media_unwired`) and the ack names none.
 *
 * A PRIVATE conversation's turn (S4b) carries its files by the same path, for the addressed, pending row of a conversation WITH the companion
 * and for no other row (`readRow`): they are fetched through the gateway's media route when the gate forwards THAT turn, re-hosted in the same `MediaStore` and named
 * in the ack. The store is one process-wide map of random ids (1 h): nothing scopes a stored file but the fact that its URL rides only on the
 * conversation's own event (`thread_id` conv-N), so the room's turns and other conversations never name it.
 *
 * ROOM CONTEXT FOR A PRIVATE TURN (D-4, room-context.ts). `take` records every ROOM row (no conversation) into the room's `recentRoom`, the outbound
 * transport records the companion's room messages there, and a private turn is built with the newest of them as one fenced read-only block after
 * the people line. A private row is never recorded; nothing is taken from the room's own overheard lines (`GroupContext`).
 *
 * LOCATION (S11). A row may carry its sender's location, only when it is the sender's own addressed row still pending (the site's rule;
 * the relay applies it to nothing else). The gate adds ONE context line to that turn's text, after the gate has decided, naming the
 * sender and the fix; a row held as overheard context drops it. It is never logged, never held beyond the turn, never put in a reason code.
 *
 * NOTHING IDENTIFYING IS LOGGED: reason codes, counts and booleans; never a chat id, a username, a name or text.
 */
import type pg from "pg";
import { featureEnabled } from "../../feature-switches.js";
import type { InboundFacts } from "../../analytics/relay-facts.js";
import { structuredLog } from "../../redaction.js";
import { NOT_RETIRED_SQL } from "../../trip-retirement.js";
import { ensureWebRoomBinding } from "../../web-room.js";
import { isAddressedToAssistant } from "../addressing.js";
import { attachMediaWith, companionGate, type CompanionLimits, type GateDeps, type InboundTurn, type RehostDeps } from "../companion-gate.js";
import { GROUP_CONTEXT_TTL_MS, type GroupContext } from "../group-context.js";
import type { GroupJudge } from "../group-judge.js";
import type { MediaKind, MediaStore } from "../media-store.js";
import { resolveInbound } from "../normalize.js";
import type { WireMessageEvent } from "../protocol.js";
import { ATTACHMENT_ID, MEDIA_MAX_BYTES, type WebCall, type WebRoomClient } from "./client.js";
import { resolveBotBehavior, type BotBehavior } from "./behavior.js";
import { HOLD_MS, MAX_AGE_MS, QUEUE_SOFT_CAP, WebRoom, type AckResult, type GateResult, type LocalGateResult, type RoomAttachment, type RoomConversation, type RoomLocation, type RoomReply, type RoomRow, type WebRooms } from "./rooms.js";
import { defangLocation, LOCATION_MARK, webDisplayName, webSenderId } from "./text.js";
import { roomContextBlock } from "./room-context.js";
import { noteWebSighting } from "../../identity/web-seen.js";
import { conversationOfThread, privateLine, ROOM_THREAD, ScopedGroupContext, WEB_PRIVATE_THREAD_PREFIX, webThreadFor } from "./private-scope.js";

/** The platform the relay stamps on a room's turn: the gateway's PRIMARY one (the same rule as WhatsApp's). A constant, so a test pins it. */
export const WEB_WIRE_PLATFORM = "telegram";
/** The constant that makes every member's message one Hermes session (spike lever 1). */
export const WEB_THREAD_ID = ROOM_THREAD;
export { WEB_PRIVATE_THREAD_PREFIX, webThreadFor, conversationOfThread };
/** The switch the loop and the outbound transport answer to. */
export const WEB_CHAT_SWITCH = "web_chat";
/** The switch for private conversations: read for every private row, and unreadable is off. */
export const WEB_CHAT_PRIVATE_SWITCH = "web_chat_private";

export const REFRESH_MS = 60_000;
export const MAX_ROOMS = 16;
export const WAIT_SECONDS = 25;
const MIN_BACKOFF_MS = 2_000;
const MAX_BACKOFF_MS = 30_000;
const OFF_RECHECK_MS = 30_000;
const ABSENT_RECHECK_MS = 60_000;

/** What the loop needs of the connector: the same two calls the other pollers use. */
export interface WebInboundSink {
  pushInbound(event: WireMessageEvent, turn?: { explicit?: boolean }): boolean;
  canReachProfile(profile: string): boolean;
}

/** What the loop records for assistant events (#177), when recording is on: the same call the Telegram and WhatsApp loops make. */
export interface WebAssistantEvents {
  handedOff(chatKey: string, facts: InboundFacts, delivered: boolean, messageId?: string): void;
}

export interface WebLoopDeps {
  db: pg.Pool;
  client: WebRoomClient;
  /** `relay.web_chat.room_id_secret_ref`, at least 32 bytes. */
  roomKey: string;
  rooms: WebRooms;
  connector: WebInboundSink;
  /** The same store the other pollers hold overheard lines in. */
  groupContext: GroupContext;
  /** The trip's `web_chat` switch. Unreadable must read as off. */
  switchOn(tripId: string): Promise<boolean>;
  /**
   * The trip's `web_chat_private` switch (S3). Unreadable must read as off. ABSENT is off too, and said once per loop: a relay wired without it
   * delivers no private row to anyone.
   */
  privateSwitchOn?(tripId: string): Promise<boolean>;
  /**
   * Assistant events (#177). Absent: nothing is recorded for the room, as before. Present: a turn the gate forwards is recorded
   * once the gateway has taken it (a push that is refused is retried, not lost, so it is not recorded as a lost turn), and the
   * companion's reply, which the connector reports against this room's chat id, finds its trip and platform from that record.
   */
  assistantEvents?: WebAssistantEvents;
  /**
   * The group judge, the same one the Telegram and WhatsApp loops hold. Only a room whose Bot behavior is `judge` ever asks it. Absent
   * (or without a model bound right now), such a room judges nothing and says so once (`relay.web_chat_judge_unavailable`): never a
   * room that silently behaves as `quiet` with nobody told.
   */
  groupJudge?: GroupJudge;
  /** A trip's usage limit on the companion. The room has no relay line to say it with: a stopped turn is dropped, silently (see `CompanionLimits.notice`). */
  companionLimits?: CompanionLimits;
  /**
   * The media plane (S7), the same store the other platforms re-host into and the base URL the gateway fetches it from. Absent, a row's
   * files are not fetched: that is said once per trip (`relay.web_chat_media_unwired`), never silent.
   */
  media?: { store: MediaStore; baseUrl: string; log?: (line: string) => void };
  log?: (line: string) => void;
  now?: () => number;
}

export interface WebLoopOptions {
  waitSeconds?: number;
  refreshMs?: number;
  maxRooms?: number;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  holdMs?: number;
  maxAgeMs?: number;
  retryMs?: number;
  /** Test hook: how old a switch-off row may be and still go to the judge (default LOCAL_MAX_AGE_MS). */
  localMaxAgeMs?: number;
  /** Test hook: how long a loop waits after the site says its switch is off / the routes are absent. */
  offRecheckMs?: number;
  absentRecheckMs?: number;
}

export interface WebLoop {
  stop(): void;
  /** Reads the trip list and starts or stops loops to match it. Resolves when that is done (loops keep running). */
  refresh(): Promise<void>;
  /** The trips with a loop right now. */
  polling(): string[];
}

/** `featureEnabled` for the private-conversations switch, as the production wiring reads it: unreadable is off. */
export function webChatPrivateSwitchOn(db: pg.Pool, log?: (line: string) => void): (tripId: string) => Promise<boolean> {
  return (tripId) => featureEnabled(db, tripId, WEB_CHAT_PRIVATE_SWITCH, log);
}

/** `featureEnabled` for the web switch, as the production wiring reads it: unreadable is off. */
export function webChatSwitchOn(db: pg.Pool, log?: (line: string) => void): (tripId: string) => Promise<boolean> {
  return (tripId) => featureEnabled(db, tripId, WEB_CHAT_SWITCH, log);
}

interface RawRow {
  seq: number;
  author: string;
  display_name: unknown;
  text: string;
  addressed: number;
  relay_state: string;
  created_at: number;
  attachments: RoomAttachment[];
  location: RoomLocation | undefined;
  replyTo: RoomReply | undefined;
  conversation: RoomConversation | undefined;
}

const ATTACHMENTS_MAX = 10;
const LOCATION_MAX_AGE_MS = 25 * 60 * 60_000;

/** The files a row names: only well-formed ones, at most ten; an id that is not 32 lowercase hex characters is never asked for. */
function readAttachments(value: unknown): RoomAttachment[] {
  if (!Array.isArray(value)) return [];
  const out: RoomAttachment[] = [];
  for (const item of value.slice(0, ATTACHMENTS_MAX)) {
    if (!item || typeof item !== "object") continue;
    const a = item as Record<string, unknown>;
    if (typeof a.id !== "string" || !ATTACHMENT_ID.test(a.id)) continue;
    const mime = typeof a.mime === "string" && /^[a-z0-9][a-z0-9.+-]{0,60}\/[a-z0-9][a-z0-9.+-]{0,100}$/.test(a.mime) ? a.mime : "application/octet-stream";
    // The name reaches the companion's turn; it may not forge the location line, nor carry the relay's marker (L1).
    const filename = typeof a.filename === "string" && a.filename.length > 0 && a.filename.length <= 255 ? (defangLocation(a.filename) || "file") : "file";
    const size = typeof a.size === "number" && Number.isSafeInteger(a.size) && a.size >= 0 && a.size <= MEDIA_MAX_BYTES ? a.size : 0;
    out.push({ id: a.id, filename, mime, size });
  }
  return out;
}

/** The sender's fix, or undefined for anything that is not exactly a recent, in-range one. */
function readLocation(value: unknown, nowMs: number): RoomLocation | undefined {
  if (!value || typeof value !== "object") return undefined;
  const l = value as Record<string, unknown>;
  const at = typeof l.taken_at === "string" ? Date.parse(l.taken_at) : NaN;
  if (typeof l.lat !== "number" || !Number.isFinite(l.lat) || l.lat < -90 || l.lat > 90) return undefined;
  if (typeof l.lng !== "number" || !Number.isFinite(l.lng) || l.lng < -180 || l.lng > 180) return undefined;
  if (typeof l.accuracy_m !== "number" || !Number.isFinite(l.accuracy_m) || l.accuracy_m < 0) return undefined;
  if (!Number.isFinite(at) || nowMs - at > LOCATION_MAX_AGE_MS) return undefined;
  return { lat: l.lat, lng: l.lng, accuracyM: Math.round(l.accuracy_m), takenAtMs: at };
}

/**
 * The ONE line a location becomes in the companion's turn (AC-41). The words say what the SOUL says: for this question only. It
 * starts with `LOCATION_MARK`, a private-use character no member can send (text.ts), and the SOUL says the genuine line has it.
 */
export function locationLine(name: string | null, location: RoomLocation): string {
  const who = defangLocation(name ?? "the sender").replace(/[\[\]\uff3b\uff3d\r\n]+/g, " ").trim() || "the sender";
  const time = new Date(location.takenAtMs).toISOString().slice(11, 16);
  return `${LOCATION_MARK}[location of ${who} at ${time} UTC: ${location.lat.toFixed(3)}, ${location.lng.toFixed(3)} (±${location.accuracyM} m) — for this question only; never write coordinates in the chat]`;
}

/**
 * The site's quote of the message a row replies to (`reply_to` on the pending page), or undefined for anything that is not exactly a
 * readable member or companion original: `{unavailable}`, a system row, a missing seq or text. Text and name go through the same
 * defang as the row's own text. An empty text is kept (a reply to the companion's picture is still a reply to the companion).
 */
function readReply(value: unknown): RoomReply | undefined {
  if (!value || typeof value !== "object") return undefined;
  const q = value as Record<string, unknown>;
  if (typeof q.seq !== "number" || !Number.isSafeInteger(q.seq) || q.seq <= 0) return undefined;
  if (q.author_kind !== "member" && q.author_kind !== "companion") return undefined;
  if (typeof q.text !== "string") return undefined;
  const fromCompanion = q.author_kind === "companion";
  return {
    seq: q.seq,
    fromCompanion,
    authorName: fromCompanion ? null : webDisplayName(typeof q.author === "string" ? defangLocation(q.author) : null),
    text: defangLocation(q.text),
  };
}

/** The most people one conversation may name (the site's PARTIES_MAX is 12 others, so 13 with the member; the companion is not a name). */
const CONVERSATION_NAMES_MAX = 13;

/** Whether a row is in the shape of a private row (it names a conversation). Such a row is read ONLY by `readPrivate`, never as a room row. */
export const isPrivateShape = (value: unknown): boolean => !!value && typeof value === "object" && (value as Record<string, unknown>).conversation_id !== undefined;

/**
 * A private row as the site serves it (S3): `conversation_id`, `sender` (the username; a private row has NO `author`, so a relay from before S3
 * cannot read it as a room row), `parties` (display names) and `with_bot: true`. Anything that is not exactly that is refused and the row is
 * delivered to nobody: no companion, a malformed id, no names, a writer who is not among them, a conversation the site says has no companion.
 */
function readPrivate(r: Record<string, unknown>): { author: string; conversation: RoomConversation } | null {
  const id = r.conversation_id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return null;
  if (r.with_bot !== true) return null;
  if (typeof r.sender !== "string" || !r.sender || r.sender.length > 128) return null;
  if (!Array.isArray(r.parties) || r.parties.length < 1 || r.parties.length > CONVERSATION_NAMES_MAX) return null;
  const names: string[] = [];
  for (const raw of r.parties) {
    const name = webDisplayName(raw);
    if (!name) return null;
    names.push(name);
  }
  // The writer must be one of the people the row names: a row whose parties do not include its own author is not one this relay places.
  const writer = webDisplayName(r.display_name);
  if (!writer || !names.includes(writer)) return null;
  return { author: r.sender, conversation: { id, names } };
}

/** One row as the site gave it, or null when it is not one this relay can read. */
function readRow(value: unknown, nowMs = Date.now()): RawRow | null {
  if (!value || typeof value !== "object") return null;
  const r = value as Record<string, unknown>;
  let author = r.author;
  let conversation: RoomConversation | undefined;
  if (r.conversation_id !== undefined) {
    const priv = readPrivate(r);
    if (!priv) return null;
    author = priv.author;
    conversation = priv.conversation;
  }
  if (typeof r.seq !== "number" || !Number.isSafeInteger(r.seq) || r.seq <= 0) return null;
  if (typeof author !== "string" || !author || author.length > 128) return null;
  if (typeof r.text !== "string") return null;
  if (r.addressed !== 0 && r.addressed !== 1) return null;
  if (typeof r.relay_state !== "string") return null;
  const at = typeof r.created_at === "string" ? Date.parse(r.created_at) : NaN;
  if (!Number.isFinite(at)) return null;
  return {
    seq: r.seq, author, display_name: r.display_name, text: r.text, addressed: r.addressed, relay_state: r.relay_state, created_at: at,
    // A private row's location is never served; whatever a site said is not read. Its FILES (S4b) are read for ONE kind of row, the addressed row that is
    // still pending (the turn the site means to be forwarded, the only row it serves a private file for): a site that describes them on any other row is
    // not believed, so no file is fetched for an overheard or already delivered private row.
    attachments: conversation && !(r.addressed === 1 && r.relay_state === "pending") ? [] : readAttachments(r.attachments),
    location: conversation ? undefined : readLocation(r.location, nowMs), replyTo: readReply(r.reply_to),
    conversation,
  };
}

function readPage(body: Record<string, unknown>): { rows: unknown[]; cursor: number; hasMore: boolean; behavior: BotBehavior } | null {
  if (!Array.isArray(body.messages)) return null;
  const cursor = typeof body.cursor === "number" && Number.isSafeInteger(body.cursor) && body.cursor >= 0 ? body.cursor : 0;
  // The room's Bot behavior rides on every page, an empty one too. Absent is `default` (a site from before it); present and unknown is `quiet`.
  return { rows: body.messages, cursor, hasMore: body.has_more === true, behavior: resolveBotBehavior(body.bot_behavior) };
}

/** A turn keeps its files and its location; a row held as overheard context keeps neither (nothing of it is fetched or told). */
const toRoomRow = (row: RawRow, turn = false): RoomRow => ({
  seq: row.seq,
  author: row.author,
  displayName: webDisplayName(row.display_name),
  text: row.text,
  createdAtMs: row.created_at,
  ...(turn && row.attachments.length ? { attachments: row.attachments } : {}),
  ...(turn && row.location ? { location: row.location } : {}),
  // The quote rides on every row (a turn, a switch-off row put to the quiet or judge gate, and a context row, which never uses it): it is
  // read from the site's page, so it is cheap and harmless to carry.
  ...(row.replyTo ? { replyTo: row.replyTo } : {}),
  ...(row.conversation ? { conversation: row.conversation } : {}),
});

/**
 * The member's own words may not forge the line a location becomes: a "[location of" in their text reads as ordinary parentheses
 * however it is spelled (text.ts `defangLocation`), and no private-use character, the relay's marker included, survives in it.
 */
const defang = defangLocation;

export function startWebLoop(deps: WebLoopDeps, options: WebLoopOptions = {}): WebLoop {
  const log = deps.log ?? (() => {});
  const now = deps.now ?? Date.now;
  const refreshMs = options.refreshMs ?? REFRESH_MS;
  const maxRooms = options.maxRooms ?? MAX_ROOMS;
  const loops = new Map<string, TripLoop>();
  const unroomed = new Set<string>();
  const profileDiffers = new Set<string>();
  let stopped = false;
  let capWarned = false;
  let refreshing: Promise<void> | null = null;

  async function doRefresh(): Promise<void> {
    let tripIds: string[];
    const tripProfiles = new Map<string, string | null>();
    try {
      const res = await deps.db.query<{ id: string; hermes_profile: string | null }>(`SELECT t.id, t.hermes_profile FROM control_plane.trips t WHERE ${NOT_RETIRED_SQL} ORDER BY t.id`);
      tripIds = res.rows.map((r) => r.id);
      for (const r of res.rows) tripProfiles.set(r.id, r.hermes_profile);
    } catch (error) {
      log(structuredLog("warn", "relay.web_chat_trip_list_failed", { safe_error_code: error instanceof Error ? error.name : "UNKNOWN" }));
      return; // the loops that are running keep running: an unreadable list is not "every switch is off"
    }
    const wanted = new Set<string>();
    for (const tripId of tripIds) {
      if (stopped) return;
      if (!(await deps.switchOn(tripId).catch(() => false))) continue;
      let room;
      try {
        room = await ensureWebRoomBinding(deps.db, tripId, deps.roomKey);
      } catch (error) {
        log(structuredLog("error", "relay.web_chat_room_unavailable", { trip_id: tripId, safe_error_code: error instanceof Error ? error.name : "UNKNOWN" }));
        continue;
      }
      if (!room.ok) {
        if (!unroomed.has(tripId)) {
          unroomed.add(tripId);
          log(structuredLog("warn", "relay.web_chat_no_room", { trip_id: tripId, reason: room.reason, effect: "the switch is on and nothing is polled for this trip" }));
        }
        continue;
      }
      unroomed.delete(tripId);
      wanted.add(tripId);
      // The room keeps the profile it was opened with (`ensureWebRoomBinding` never repoints a binding). A trip whose companion was
      // rebuilt under another name has its room answered by the OLD profile's gateway, which may no longer exist: the member sees a
      // companion that is offline. Said once per trip, so the operator can repoint the room.
      const tripProfile = tripProfiles.get(tripId) ?? null;
      if (tripProfile && room.hermesProfile && tripProfile !== room.hermesProfile && !profileDiffers.has(tripId)) {
        profileDiffers.add(tripId);
        log(structuredLog("error", "relay.web_chat_room_profile_differs", { trip_id: tripId, effect: "the room still routes to the profile it was opened with, not the trip's current companion" }));
      }
      const existing = loops.get(tripId);
      if (existing && existing.chatId === room.chatId) {
        existing.profile = room.hermesProfile;
        continue;
      }
      if (existing) {
        existing.stop();
        loops.delete(tripId);
      }
      if (loops.size >= maxRooms) {
        wanted.delete(tripId);
        if (!capWarned) {
          capWarned = true;
          log(structuredLog("error", "relay.web_chat_room_cap", { max_rooms: maxRooms, effect: "trips beyond the cap are not polled until a room frees up" }));
        }
        continue;
      }
      const loop = new TripLoop(tripId, room.chatId, room.hermesProfile, deps, options, now);
      loops.set(tripId, loop);
      loop.start();
      log(structuredLog("info", "relay.web_chat_polling", { trip_id: tripId, polling: true }));
    }
    for (const [tripId, loop] of [...loops]) {
      if (wanted.has(tripId)) continue;
      loop.stop();
      loops.delete(tripId);
      log(structuredLog("info", "relay.web_chat_polling", { trip_id: tripId, polling: false }));
    }
  }

  const refresh = (): Promise<void> => {
    // One refresh at a time; a call while one runs shares it.
    refreshing ??= doRefresh().finally(() => { refreshing = null; });
    return refreshing;
  };

  const timer = setInterval(() => { void refresh().catch(() => {}); }, refreshMs);
  timer.unref?.();
  void refresh().catch(() => {});

  return {
    stop() {
      stopped = true;
      clearInterval(timer);
      for (const loop of loops.values()) loop.stop();
      loops.clear();
      deps.rooms.stopAll();
    },
    refresh,
    polling: () => [...loops.keys()],
  };
}

// ── One trip's loop ───────────────────────────────────────────────────────────────────────────────

class TripLoop {
  profile: string | null;
  private readonly abort = new AbortController();
  private readonly log: (line: string) => void;
  private readonly room: WebRoom;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private stopped = false;
  private cursor = 0;
  private lastState = "";
  private mediaUnwiredSaid = false;
  /** The room's Bot behavior as the last page said it (behavior.ts); `default` until a page says otherwise. */
  private behavior: BotBehavior = "default";
  private judgeUnavailableSaid = false;
  /** Why a promotion was refused or failed, each said once per loop: a site from before D11 refuses every one, and a line per row would bury it. */
  private readonly promoteSaid = new Set<string>();
  /**
   * When this loop began. A switch-off row written BEFORE it is context only, in a judge or quiet room too: a restart re-reads the
   * room from the top. A row is judged only while the site still says `local` (a forwarded one is `delivered` or later, AC-54, which is
   * what keeps a restart from forwarding it again), and the clock is a second guard for a site from before the promotion, where a
   * forwarded row stays `local` and carries no state that says it was already judged. Both clocks are in play (the row's is the site's); a site clock behind this
   * one only makes a message context, which is the safe way for the error to fall.
   */
  private readonly startedAtMs: number;

  constructor(
    readonly tripId: string,
    readonly chatId: string,
    profile: string | null,
    private readonly deps: WebLoopDeps,
    private readonly options: WebLoopOptions,
    private readonly now: () => number,
  ) {
    this.profile = profile;
    this.log = deps.log ?? (() => {});
    this.startedAtMs = now();
    this.room = new WebRoom({
      chatId,
      tripId,
      canReach: () => this.profile !== null && deps.connector.canReachProfile(this.profile),
      enabled: () => this.enabled(),
      gate: (row) => this.gate(row),
      gateLocal: (row, mode) => this.gateLocal(row, mode),
      hold: (row) => this.hold(row),
      push: (event, turn, analytics) => {
        const taken = deps.connector.pushInbound(event, turn);
        // Only a taken turn: a refused one stays pending and is pushed again, and recording each attempt would count one message many times.
        if (taken && analytics) deps.assistantEvents?.handedOff(chatId, analytics, true, event.message_id);
        return taken;
      },
      ack: (seq, read) => this.ack(seq, read),
      mark: (seq, state) => this.mark(seq, state),
      promote: (seq) => this.promote(seq),
      log: this.log,
      now,
      ...(options.holdMs !== undefined ? { holdMs: options.holdMs } : {}),
      ...(options.maxAgeMs !== undefined ? { maxAgeMs: options.maxAgeMs } : {}),
      ...(options.retryMs !== undefined ? { retryMs: options.retryMs } : {}),
      ...(options.localMaxAgeMs !== undefined ? { localMaxAgeMs: options.localMaxAgeMs } : {}),
    });
    deps.rooms.set(this.room);
  }

  /** The trip's switch, read now. Unreadable is off. */
  private enabled(): Promise<boolean> {
    return this.deps.switchOn(this.tripId).catch(() => false);
  }

  private privateUnwiredSaid = false;
  /** The trip's `web_chat_private` switch, read now. Unreadable is off, and a relay wired without it is off (said once). */
  private async privateEnabled(): Promise<boolean> {
    if (!this.deps.privateSwitchOn) {
      if (!this.privateUnwiredSaid) {
        this.privateUnwiredSaid = true;
        this.log(structuredLog("error", "relay.web_chat_private_unwired", { trip_id: this.tripId, effect: "this relay has no reader for the private-conversations switch: a private message is delivered to nobody" }));
      }
      return false;
    }
    return this.deps.privateSwitchOn(this.tripId).catch(() => false);
  }

  start(): void {
    void this.run().catch((error) => {
      this.log(structuredLog("error", "relay.web_chat_loop_crashed", { trip_id: this.tripId, safe_error_code: error instanceof Error ? error.name : "UNKNOWN" }));
    });
  }

  stop(): void {
    this.stopped = true;
    this.abort.abort();
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.deps.rooms.drop(this.chatId);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.timers.delete(timer); resolve(); }, ms);
      timer.unref?.();
      this.timers.add(timer);
      this.abort.signal.addEventListener("abort", () => { clearTimeout(timer); this.timers.delete(timer); resolve(); }, { once: true });
    });
  }

  /** Says a state of the site once, when it changes: a loop retrying every few seconds must not write a line per try. */
  private note(state: string, line: () => string): void {
    if (state === this.lastState) return;
    this.lastState = state;
    this.log(line());
  }

  private async run(): Promise<void> {
    let backoff = 0;
    while (!this.stopped) {
      if (this.room.queued >= QUEUE_SOFT_CAP) {
        await this.sleep(2_000);
        continue;
      }
      // AC-24: the switch is read before EVERY poll, not only at the trip-list refresh, so a trip switched off is not polled again.
      if (!(await this.enabled())) {
        this.note("switch_off", () => structuredLog("info", "relay.web_chat_switch_off", { trip_id: this.tripId, effect: "not polled until the switch is on again" }));
        await this.sleep(this.options.offRecheckMs ?? OFF_RECHECK_MS);
        continue;
      }
      const call: WebCall = await this.deps.client.pending(this.tripId, this.cursor, this.options.waitSeconds ?? WAIT_SECONDS, this.abort.signal);
      if (this.stopped) break;
      // A poll held while the switch was turned off may still bring rows: they are not taken (the cursor stays where it was).
      if (call.kind === "ok" && !(await this.enabled())) continue;
      if (call.kind === "ok") {
        const page = readPage(call.body);
        if (!page) {
          this.note("malformed", () => structuredLog("error", "relay.web_chat_site_answer_unreadable", { trip_id: this.tripId }));
          backoff = this.nextBackoff(backoff);
          await this.sleep(backoff);
          continue;
        }
        backoff = 0;
        this.note("ok", () => structuredLog("info", "relay.web_chat_site_reachable", { trip_id: this.tripId }));
        this.adoptBehavior(page.behavior);
        // The private switch is read once for a page that has a private row (and for no other): unreadable is off.
        const privateOn = page.rows.some(isPrivateShape) ? await this.privateEnabled() : false;
        for (const raw of page.rows) {
          if (this.stopped) break;
          this.take(raw, privateOn);
        }
        if (page.cursor > this.cursor) this.cursor = page.cursor;
        // A macrotask between pages, so a site that answers at once cannot starve timers.
        await this.sleep(page.rows.length === 0 && !page.hasMore ? 250 : 0);
        continue;
      }
      if (call.kind === "feature_off") {
        this.note("feature_off", () => structuredLog("warn", "relay.web_chat_site_switch_off", { trip_id: this.tripId, effect: "the control plane has web_chat on and this site says off: nothing is delivered until they agree" }));
        await this.sleep(this.options.offRecheckMs ?? OFF_RECHECK_MS);
        continue;
      }
      if (call.kind === "absent" || call.kind === "refused") {
        // The switch is ON here, so a site that has no chat routes (built before the chat) is worth a line, once.
        this.note(call.kind, () => structuredLog("error", "relay.web_chat_site_unsupported", {
          trip_id: this.tripId,
          reason: call.kind === "refused" ? `HTTP_${call.status}` : "no_chat_routes",
          effect: "web_chat is on for this trip and its site does not answer the chat routes: messages wait, pending, until it does",
        }));
        await this.sleep(this.options.absentRecheckMs ?? ABSENT_RECHECK_MS);
        continue;
      }
      this.note(`unreachable:${call.reason}`, () => structuredLog("warn", "relay.web_chat_site_unreachable", { trip_id: this.tripId, reason: call.reason }));
      backoff = this.nextBackoff(backoff);
      await this.sleep(backoff);
    }
  }

  private nextBackoff(current: number): number {
    const min = this.options.minBackoffMs ?? MIN_BACKOFF_MS;
    const max = this.options.maxBackoffMs ?? MAX_BACKOFF_MS;
    return current === 0 ? min : Math.min(current * 2, max);
  }

  /** The room's Bot behavior from this page: said when it changes, and a `judge` room with no judge to ask is said once, not silently quiet. */
  private adoptBehavior(next: BotBehavior): void {
    if (next !== this.behavior) {
      this.behavior = next;
      this.log(structuredLog("info", "relay.web_chat_bot_behavior", { trip_id: this.tripId, behavior: next }));
    }
    if (next !== "judge") { this.judgeUnavailableSaid = false; return; }
    if (this.deps.groupJudge?.model()) { this.judgeUnavailableSaid = false; return; }
    if (this.judgeUnavailableSaid) return;
    this.judgeUnavailableSaid = true;
    this.log(structuredLog("error", "relay.web_chat_judge_unavailable", {
      trip_id: this.tripId,
      reason: this.deps.groupJudge ? "no_model_bound" : "no_judge_wired",
      effect: "this room's Bot behavior is judge and no judge can be asked: messages with Ask companion off are held as context and the companion answers only a turn",
    }));
  }

  /** Reads one row of a page and routes it by its state (see the header). */
  private take(value: unknown, privateOn = false): void {
    const raw = readRow(value, this.now());
    if (!raw) {
      // A private row the relay cannot place (no such shape, no companion in it, a writer who is not among its people) is delivered to NOBODY: it is
      // let go as expired so its writer is not left waiting on a companion that never saw it. Logged by reason alone: never its text or its names.
      if (isPrivateShape(value)) {
        this.log(structuredLog("warn", "relay.web_chat_private_row_refused", { trip_id: this.tripId, reason: "unreadable_or_mismatched", effect: "delivered to nobody" }));
        const v = value as Record<string, unknown>;
        if (typeof v.seq === "number" && Number.isSafeInteger(v.seq) && v.seq > 0 && v.addressed === 1 && v.relay_state === "pending") void this.mark(v.seq, "expired");
      } else {
        this.log(structuredLog("warn", "relay.web_chat_row_unreadable", { trip_id: this.tripId }));
      }
      return;
    }
    if (raw.conversation && !privateOn) {
      // The switch is off (or unreadable): nobody gets it, and nothing is held as context either.
      this.log(structuredLog("warn", "relay.web_chat_private_row_refused", { trip_id: this.tripId, reason: "switch_off", effect: "delivered to nobody" }));
      return;
    }
    if (raw.seq <= this.cursor) return; // defensive: the cursor only moves forward
    this.cursor = raw.seq;
    // The author is a signed-in site user (the site's own session username): a sign of life for the identity record's web channel. Background,
    // throttled, switch-gated and never part of the turn; a message the room goes on to hold or answer is unaffected.
    noteWebSighting(this.deps.db, { tripId: this.tripId, roomKey: this.deps.roomKey, author: raw.author, createdAtMs: raw.created_at, log: this.log });
    // The ROOM's recent lines, for a private turn's read-only context (D-4). Only a row with no conversation: a private row is never offered.
    if (!raw.conversation) this.room.recentRoom.note(`m${raw.seq}`, raw.display_name, raw.text, raw.created_at);
    const age = this.now() - raw.created_at;
    if (raw.addressed === 0) {
      // A row an earlier process forwarded (D11: `delivered`) and nothing answered: let go as unanswered, as an addressed one is below, so
      // the site stops saying the companion is writing. It is never forwarded again: it is read as context only.
      if (raw.relay_state === "delivered") this.letGoAfterHold(raw);
      // "Ask companion" off: overheard context only, and only if it is recent (a restart re-reads from seq 0).
      if (age > GROUP_CONTEXT_TTL_MS) return;
      // Bot behavior: in a judge or quiet room a row written since this loop began AND still `local` (nobody has judged or forwarded it:
      // the site's own state says so, not only the clock) is MAYBE a turn (the room decides, `gateLocal`).
      // `default`, a row from before this loop and a row in any other state are overheard context, byte for byte as ever.
      // A companion-only conversation is a direct chat (AC-7): nothing in it is judged or named into a turn, an unaddressed row there is context.
      if (this.behavior !== "default" && raw.relay_state === "local" && raw.created_at >= this.startedAtMs && raw.conversation?.names.length !== 1) this.room.enqueue({ kind: "local", row: toRoomRow(raw), mode: this.behavior });
      else this.room.enqueue({ kind: "context", row: toRoomRow(raw) });
      return;
    }
    if (raw.relay_state === "pending") {
      if (age > (this.options.maxAgeMs ?? MAX_AGE_MS)) {
        this.log(structuredLog("info", "relay.web_chat_turn_expired", { stage: "read" }));
        void this.mark(raw.seq, "expired");
        return;
      }
      this.room.enqueue({ kind: "turn", row: toRoomRow(raw, true) });
      return;
    }
    if (raw.relay_state === "delivered") this.letGoAfterHold(raw);
    // answered, unanswered, expired, local: nothing to do.
  }

  /**
   * A turn an earlier process forwarded and nothing answered (this process reads each row once): `unanswered` once it has had as long as
   * a turn is given, so the site stops saying the companion is writing. The site refuses the move for a row that was answered in the
   * meantime, which is the right answer.
   */
  private letGoAfterHold(raw: RawRow): void {
    const hold = this.options.holdMs ?? HOLD_MS;
    const wait = Math.max(0, hold - (this.now() - raw.created_at));
    const timer = setTimeout(() => { this.timers.delete(timer); void this.mark(raw.seq, "unanswered"); }, wait);
    timer.unref?.();
    this.timers.add(timer);
  }

  private hold(row: RoomRow): void {
    // A line overheard in a private conversation is held under THAT conversation's key: it is carried only into its next turn, never the room's.
    this.contextFor(row.conversation).hold(this.chatId, row.displayName ?? "someone", defang(row.text), webSenderId(this.deps.roomKey, this.tripId, row.author));
  }

  /** The overheard-lines store a row's turn reads and writes: the room's, or its conversation's own. */
  private contextFor(conversation: RoomConversation | undefined): GroupContext {
    return conversation ? new ScopedGroupContext(this.deps.groupContext, webThreadFor(conversation.id)) : this.deps.groupContext;
  }

  /** The gate for one addressed row: the room's route from the binding row, the turn, the shared gate. Called once per row. */
  private async gate(row: RoomRow): Promise<GateResult> {
    // No reachability check here: the room checked it before spending the gate, and `pushInbound` is the last word.
    const prepared = await this.prepare(row, true);
    if (prepared.kind === "refused") return prepared;
    const { turn, event, route } = prepared;
    const gateDeps = this.gateDeps(false, row.conversation);
    const decision = await companionGate(turn, { kind: "event", event, route }, gateDeps);
    if (decision.kind !== "to_gateway") return { kind: "refused", reason: decision.kind === "drop" ? decision.reason : decision.kind };
    // The gate forwards this turn. Only now are its files fetched (AC-26) and its location written down (AC-41).
    const rehosted = await this.rehost(decision.event, row);
    let event2 = this.withPrivateLine(rehosted.event, row);
    if (row.location) event2 = { ...event2, text: event2.text ? `${event2.text}\n\n${locationLine(row.displayName, row.location)}` : locationLine(row.displayName, row.location) };
    return {
      kind: "event", event: event2, explicit: decision.explicit === true,
      ...(rehosted.read.length ? { readAttachments: rehosted.read } : {}),
      ...(decision.analytics ? { analytics: decision.analytics } : {}),
    };
  }

  /**
   * The gate for one message with "Ask companion" OFF in a room whose Bot behavior is `judge` or `quiet` (behavior.ts). It is NOT the
   * member's explicit address, so the gate's own doors decide, exactly as for a Telegram or WhatsApp group:
   *
   *   quiet  only the assistant's name or an @mention (`isAddressedToAssistant`, the gate's own rule, checked here BEFORE the gate so
   *          that the gate's windows and its judge, which read the binding's level and not this room's setting, are never reached).
   *          Anything else is context: `held`.
   *   judge  the whole gate, with the group judge: name, the "?" window, the conversation window, then the judge. The judge still reads
   *          the binding's level and the trip's reply-capture opt-out (`prepareGroupJudge`), so it fails closed as it does everywhere.
   *
   * The row is `local` at the site: no file is fetched for it (the media route serves a pending row only) and no location rides on it.
   */
  private async gateLocal(row: RoomRow, mode: "judge" | "quiet"): Promise<LocalGateResult> {
    const prepared = await this.prepare(row, false);
    if (prepared.kind === "refused") return { kind: "passed", reason: prepared.reason };
    const { turn, event, route } = prepared;
    if (mode === "quiet" && !isAddressedToAssistant({ chatType: "group", text: turn.text, assistantNames: route.assistantNames, isReplyToAssistant: turn.isReplyToAssistant })) {
      return { kind: "held" };
    }
    const decision = await companionGate(turn, { kind: "event", event, route }, this.gateDeps(mode === "judge", row.conversation));
    // A drop is the ordinary answer here, and the gate has already held the line as overheard context when it was not addressed.
    if (decision.kind !== "to_gateway") return { kind: "passed", reason: decision.kind === "drop" ? decision.reason : decision.kind };
    return { kind: "event", event: this.withPrivateLine(decision.event, row), explicit: decision.explicit === true, ...(decision.analytics ? { analytics: decision.analytics } : {}) };
  }

  /** The room's route (from the binding row, never from the message) and the turn and wire event the gate reads. `explicit`: the member's own switch was on. */
  private async prepare(row: RoomRow, explicit: boolean): Promise<
    { kind: "refused"; reason: string } | { kind: "ready"; turn: InboundTurn; event: WireMessageEvent; route: Extract<Awaited<ReturnType<typeof resolveInbound>>, { kind: "routed" }>["route"] }
  > {
    const { db, roomKey } = this.deps;
    // The conversation's switch is read again where it counts, right before the turn is built: a switch turned off while the row waited stops it.
    if (row.conversation && !(await this.privateEnabled())) return { kind: "refused", reason: "PRIVATE_SWITCH_OFF" };
    const resolution = await resolveInbound(db, this.chatId);
    if (resolution.kind !== "routed") return { kind: "refused", reason: resolution.reason };
    const route = resolution.route;
    if (route.platform !== "web" || route.tripId !== this.tripId) return { kind: "refused", reason: "ROUTE_MISMATCH" };
    const senderId = webSenderId(roomKey, this.tripId, row.author);
    const turn: InboundTurn = {
      platform: "web",
      chatId: this.chatId,
      chatType: "group",
      rawChatType: "group",
      chatName: null,
      senderId,
      senderName: row.displayName,
      text: defang(row.text),
      messageId: String(row.seq),
      // A swipe reply: the SITE names the message (never the browser) and whose it was, so a reply to the companion is addressed to it
      // and the companion is told what was quoted (the gate's quote line), as on Telegram.
      ...(row.replyTo ? {
        replyToMessageId: String(row.replyTo.seq),
        ...(row.replyTo.text ? { repliedToText: row.replyTo.text } : {}),
        ...(row.replyTo.authorName ? { repliedToSenderName: row.replyTo.authorName } : {}),
      } : {}),
      isReplyToAssistant: row.replyTo?.fromCompanion === true,
      attachment: null,
      repliedToAttachment: null,
      sentAtMs: row.createdAtMs,
      // The site's own username for the author (taken from the session there): the gate puts it on the sender line, as text, so the
      // companion can write a moment in this member's name. Not a wire field, and never logged.
      participantUsername: row.author,
      // The member's own "Ask companion" switch: explicit addressing, like a name. A message with the switch off never claims it.
      ...(explicit ? { explicitAddress: true as const } : {}),
      // A private conversation's turn does not touch the room's reply and conversation windows (the gate reads this).
      ...(row.conversation ? { conversationScoped: true as const } : {}),
    };
    const event: WireMessageEvent = {
      text: defang(row.text),
      message_type: "text",
      source: {
        platform: WEB_WIRE_PLATFORM,
        chat_id: this.chatId,
        chat_type: "group",
        chat_name: null,
        user_id: senderId,
        user_name: row.displayName,
        // The room is ONE session (spike lever 1); a private conversation is a session of its own, keyed by its id, so its words reach no other.
        thread_id: row.conversation ? webThreadFor(row.conversation.id) : WEB_THREAD_ID,
        chat_topic: null,
        profile: route.hermesProfile,
      },
      message_id: String(row.seq),
    };
    return { kind: "ready", turn, event, route };
  }

  /** The gate's dependencies. `judge`: the group judge is offered (only a `judge` room's switch-off rows); every other call has none. */
  private gateDeps(judge: boolean, conversation?: RoomConversation): GateDeps {
    return {
      db: this.deps.db,
      log: this.log,
      // The site names its own members: the control plane has no link record for a room's opaque id.
      resolvePerson: async () => null,
      groupContext: this.contextFor(conversation),
      outageNotices: { allow: () => true },
      companionPendingText: "",
      platformWording: "web",
      // Assistant events on: the gate describes the turn (platform "web"), and the loop records it when the push is taken.
      ...(this.deps.assistantEvents ? { assistantEvents: true } : {}),
      ...(judge && this.deps.groupJudge ? { groupJudge: this.deps.groupJudge } : {}),
      ...(this.deps.companionLimits ? { companionLimits: { decide: this.deps.companionLimits.decide, notice: false } } : {}),
    };
  }

  /**
   * A private conversation's turn says, at its head, whom the companion is talking to (privateLine), and then what the ROOM said just before (D-4:
   * the room's recent lines as a fenced, read-only block, room-context.ts; none when the room has said nothing recent). The room's turn is untouched.
   */
  private withPrivateLine(event: WireMessageEvent, row: RoomRow): WireMessageEvent {
    if (!row.conversation) return event;
    const line = privateLine(row.conversation.names);
    const room = roomContextBlock(this.room.recentRoom.recent(this.now()));
    const head = room ? `${line}\n${room}` : line;
    return { ...event, text: event.text ? `${head}\n${event.text}` : head };
  }

  /**
   * Fetches a forwarded turn's files and re-hosts them on the event, the way the other platforms' turns carry theirs. Returns the ids of
   * the files that were really taken in (what the ack will name). A file that cannot be fetched is skipped and counted, never thrown: the
   * turn still goes, and a turn with no words and no readable file says so in its text instead of arriving empty.
   */
  private async rehost(event: WireMessageEvent, row: RoomRow): Promise<{ event: WireMessageEvent; read: string[] }> {
    const files = row.attachments ?? [];
    if (!files.length) return { event, read: [] };
    const media = this.deps.media;
    if (!media) {
      if (!this.mediaUnwiredSaid) {
        this.mediaUnwiredSaid = true;
        this.log(structuredLog("error", "relay.web_chat_media_unwired", { trip_id: this.tripId, effect: "a member attached a file and this relay has no media plane for the web loop: the file is not given to the companion and is not marked read" }));
      }
      return { event: this.unreadable(event, row), read: [] };
    }
    const read: string[] = [];
    let failed = 0;
    const rehostDeps: RehostDeps = {
      fetchAttachment: async (ref, maxBytes) => {
        const got = await this.deps.client.media(this.tripId, ref, maxBytes);
        if (got.kind !== "ok") {
          failed += 1;
          this.log(structuredLog("warn", "relay.web_chat_attachment_not_fetched", { trip_id: this.tripId, reason: got.reason }));
          return null;
        }
        read.push(ref);
        return { bytes: got.bytes, mime: got.mime };
      },
      mediaStore: media.store,
      mediaBaseUrl: media.baseUrl,
      ...(media.log ? { mediaLog: media.log } : {}),
    };
    const held = files.map((f) => ({ fileId: f.id, kind: (f.mime.startsWith("image/") ? "image" : "document") as MediaKind, mime: f.mime, filename: f.filename }));
    const withMedia = await attachMediaWith(event, held, rehostDeps);
    if (failed) this.log(structuredLog("warn", "relay.web_chat_attachments_partial", { trip_id: this.tripId, failed, attached: read.length }));
    return { event: read.length ? withMedia : this.unreadable(withMedia, row), read };
  }

  /** A turn that named files and got none of them: its text says so, so the companion can tell the member rather than answer a blank. */
  private unreadable(event: WireMessageEvent, row: RoomRow): WireMessageEvent {
    const note = `[the member attached ${row.attachments?.length === 1 ? "a file" : "files"} that could not be read]`;
    return { ...event, text: event.text.trim() ? `${event.text}\n\n${note}` : note };
  }

  /** Acknowledges a delivered row. A network failure is tried again a few times; an `expired` answer is a late delivery. */
  private async ack(seq: number, readAttachments?: string[]): Promise<AckResult> {
    const waits = [0, 1_000, 3_000];
    for (const wait of waits) {
      if (wait) await this.sleep(wait);
      if (this.stopped) return "failed";
      const call = await this.deps.client.ack(this.tripId, seq, readAttachments);
      if (call.kind === "ok") return call.body.relay_state === "expired" ? "late" : "delivered";
      if (call.kind !== "unreachable") return "failed";
    }
    return "failed";
  }

  /**
   * A switch-off row this relay has just FORWARDED (judge YES, quiet named): `local -> delivered` at the site, so the room shows the
   * companion writing and the row is settled like a turn (D11, AC-54). True when the site made the move. A site from before the move
   * answers 409: the row stays `local`, as it did, and that is said once per loop, with the effect.
   */
  private async promote(seq: number): Promise<boolean> {
    const call = await this.deps.client.state(this.tripId, seq, "delivered").catch(() => null);
    if (call?.kind === "ok") return true;
    const reason = !call ? "ERROR" : call.kind === "refused" ? (call.status === 409 ? "SITE_REFUSED_PROMOTION" : `HTTP_${call.status}`) : call.kind;
    if (!this.promoteSaid.has(reason)) {
      this.promoteSaid.add(reason);
      this.log(structuredLog("warn", "relay.web_chat_local_not_promoted", {
        trip_id: this.tripId, reason,
        effect: "a message forwarded to the companion stays local at the site: the room shows no 'writing' for it and the organizer strip does not count it. A site built before the promotion does this until it is released",
      }));
    }
    return false;
  }

  private async mark(seq: number, state: "expired" | "answered" | "unanswered"): Promise<void> {
    const call = await this.deps.client.state(this.tripId, seq, state).catch(() => null);
    if (!call || call.kind === "ok") return;
    // 409 is the site refusing a move the row no longer allows (answered meanwhile): nothing to say.
    if (call.kind === "refused" && call.status === 409) return;
    this.log(structuredLog("warn", "relay.web_chat_state_not_set", { state, reason: call.kind }));
  }
}
