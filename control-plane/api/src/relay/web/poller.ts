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
 *   addressed 0                          "Ask companion" off (AC-22): overheard context, NEVER a turn. It does not go through the
 *                                        gate at all: the gate's other doors (a name, the "?" window, the conversation window, the
 *                                        group judge) would each be able to admit it, and the member said it is for the family.
 *                                        Held only if written within the overheard window (a restart re-reads from 0).
 *   'delivered' (read after a restart)   a turn a previous process forwarded and nothing answered: marked `unanswered` once it is
 *                                        two minutes old, so the site stops saying the companion is writing.
 *   anything else                        skipped.
 *
 * THE WIRE. `source.platform` is the gateway's PRIMARY platform ("telegram"), as WhatsApp's is (spec 625 AC-0; the relay alone
 * knows the chat is a room, from the binding row). `chat_type` is "group", never "dm": a private chat is where the SOUL grants
 * organizer-only actions. `thread_id` is the constant "room": Hermes then keys the session by the room and not by the sender, so
 * every member shares ONE session, with each message prefixed by its sender's name (spike lever 1). `user_id` is an opaque id
 * derived from the trip and the member's username under the room key; `user_name` is the site's display name. A member's role is
 * not put on the wire.
 *
 * NOTHING IDENTIFYING IS LOGGED: reason codes, counts and booleans; never a chat id, a username, a name or text.
 */
import type pg from "pg";
import { featureEnabled } from "../../feature-switches.js";
import { structuredLog } from "../../redaction.js";
import { NOT_RETIRED_SQL } from "../../trip-retirement.js";
import { ensureWebRoomBinding } from "../../web-room.js";
import { companionGate, type GateDeps, type InboundTurn } from "../companion-gate.js";
import { GROUP_CONTEXT_TTL_MS, type GroupContext } from "../group-context.js";
import { resolveInbound } from "../normalize.js";
import type { WireMessageEvent } from "../protocol.js";
import type { WebCall, WebRoomClient } from "./client.js";
import { HOLD_MS, MAX_AGE_MS, QUEUE_SOFT_CAP, WebRoom, type AckResult, type GateResult, type RoomRow, type WebRooms } from "./rooms.js";
import { webDisplayName, webSenderId } from "./text.js";

/** The platform the relay stamps on a room's turn: the gateway's PRIMARY one (the same rule as WhatsApp's). A constant, so a test pins it. */
export const WEB_WIRE_PLATFORM = "telegram";
/** The constant that makes every member's message one Hermes session (spike lever 1). */
export const WEB_THREAD_ID = "room";
/** The switch the loop and the outbound transport answer to. */
export const WEB_CHAT_SWITCH = "web_chat";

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
}

/** One row as the site gave it, or null when it is not one this relay can read. */
function readRow(value: unknown): RawRow | null {
  if (!value || typeof value !== "object") return null;
  const r = value as Record<string, unknown>;
  if (typeof r.seq !== "number" || !Number.isSafeInteger(r.seq) || r.seq <= 0) return null;
  if (typeof r.author !== "string" || !r.author || r.author.length > 128) return null;
  if (typeof r.text !== "string") return null;
  if (r.addressed !== 0 && r.addressed !== 1) return null;
  if (typeof r.relay_state !== "string") return null;
  const at = typeof r.created_at === "string" ? Date.parse(r.created_at) : NaN;
  if (!Number.isFinite(at)) return null;
  return { seq: r.seq, author: r.author, display_name: r.display_name, text: r.text, addressed: r.addressed, relay_state: r.relay_state, created_at: at };
}

function readPage(body: Record<string, unknown>): { rows: unknown[]; cursor: number; hasMore: boolean } | null {
  if (!Array.isArray(body.messages)) return null;
  const cursor = typeof body.cursor === "number" && Number.isSafeInteger(body.cursor) && body.cursor >= 0 ? body.cursor : 0;
  return { rows: body.messages, cursor, hasMore: body.has_more === true };
}

const toRoomRow = (row: RawRow): RoomRow => ({
  seq: row.seq,
  author: row.author,
  displayName: webDisplayName(row.display_name),
  text: row.text,
  createdAtMs: row.created_at,
});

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
    this.room = new WebRoom({
      chatId,
      tripId,
      canReach: () => this.profile !== null && deps.connector.canReachProfile(this.profile),
      enabled: () => this.enabled(),
      gate: (row) => this.gate(row),
      hold: (row) => this.hold(row),
      push: (event, turn) => deps.connector.pushInbound(event, turn),
      ack: (seq) => this.ack(seq),
      mark: (seq, state) => this.mark(seq, state),
      log: this.log,
      now,
      ...(options.holdMs !== undefined ? { holdMs: options.holdMs } : {}),
      ...(options.maxAgeMs !== undefined ? { maxAgeMs: options.maxAgeMs } : {}),
      ...(options.retryMs !== undefined ? { retryMs: options.retryMs } : {}),
    });
    deps.rooms.set(this.room);
  }

  /** The trip's switch, read now. Unreadable is off. */
  private enabled(): Promise<boolean> {
    return this.deps.switchOn(this.tripId).catch(() => false);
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
        for (const raw of page.rows) {
          if (this.stopped) break;
          this.take(raw);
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

  /** Reads one row of a page and routes it by its state (see the header). */
  private take(value: unknown): void {
    const raw = readRow(value);
    if (!raw) {
      this.log(structuredLog("warn", "relay.web_chat_row_unreadable", { trip_id: this.tripId }));
      return;
    }
    if (raw.seq <= this.cursor) return; // defensive: the cursor only moves forward
    this.cursor = raw.seq;
    const age = this.now() - raw.created_at;
    if (raw.addressed === 0) {
      // "Ask companion" off: overheard context only, and only if it is recent (a restart re-reads from seq 0).
      if (age <= GROUP_CONTEXT_TTL_MS) this.room.enqueue({ kind: "context", row: toRoomRow(raw) });
      return;
    }
    if (raw.relay_state === "pending") {
      if (age > (this.options.maxAgeMs ?? MAX_AGE_MS)) {
        this.log(structuredLog("info", "relay.web_chat_turn_expired", { stage: "read" }));
        void this.mark(raw.seq, "expired");
        return;
      }
      this.room.enqueue({ kind: "turn", row: toRoomRow(raw) });
      return;
    }
    if (raw.relay_state === "delivered") {
      // A turn an earlier process forwarded and nothing answered (this process reads each row once): `unanswered` once it has
      // had as long as a turn is given, so the site stops saying the companion is writing. The site refuses the move for a row
      // that was answered in the meantime, which is the right answer.
      const hold = this.options.holdMs ?? HOLD_MS;
      const wait = Math.max(0, hold - age);
      const timer = setTimeout(() => { this.timers.delete(timer); void this.mark(raw.seq, "unanswered"); }, wait);
      timer.unref?.();
      this.timers.add(timer);
    }
    // answered, unanswered, expired, local: nothing to do.
  }

  private hold(row: RoomRow): void {
    this.deps.groupContext.hold(this.chatId, row.displayName ?? "someone", row.text, webSenderId(this.deps.roomKey, this.tripId, row.author));
  }

  /** The gate for one addressed row: the room's route from the binding row, the turn, the shared gate. Called once per row. */
  private async gate(row: RoomRow): Promise<GateResult> {
    const { db, roomKey } = this.deps;
    // No reachability check here: the room checked it before spending the gate, and `pushInbound` is the last word.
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
      text: row.text,
      messageId: String(row.seq),
      isReplyToAssistant: false,
      attachment: null,
      repliedToAttachment: null,
      sentAtMs: row.createdAtMs,
      // The member's own "Ask companion" switch: explicit addressing, like a name.
      explicitAddress: true,
    };
    const event: WireMessageEvent = {
      text: row.text,
      message_type: "text",
      source: {
        platform: WEB_WIRE_PLATFORM,
        chat_id: this.chatId,
        chat_type: "group",
        chat_name: null,
        user_id: senderId,
        user_name: row.displayName,
        thread_id: WEB_THREAD_ID,
        chat_topic: null,
        profile: route.hermesProfile,
      },
      message_id: String(row.seq),
    };
    const gateDeps: GateDeps = {
      db,
      log: this.log,
      // The site names its own members: the control plane has no link record for a room's opaque id.
      resolvePerson: async () => null,
      groupContext: this.deps.groupContext,
      outageNotices: { allow: () => true },
      companionPendingText: "",
      platformWording: "web",
    };
    const decision = await companionGate(turn, { kind: "event", event, route }, gateDeps);
    if (decision.kind === "to_gateway") return { kind: "event", event: decision.event, explicit: decision.explicit === true };
    return { kind: "refused", reason: decision.kind === "drop" ? decision.reason : decision.kind };
  }

  /** Acknowledges a delivered row. A network failure is tried again a few times; an `expired` answer is a late delivery. */
  private async ack(seq: number): Promise<AckResult> {
    const waits = [0, 1_000, 3_000];
    for (const wait of waits) {
      if (wait) await this.sleep(wait);
      if (this.stopped) return "failed";
      const call = await this.deps.client.ack(this.tripId, seq);
      if (call.kind === "ok") return call.body.relay_state === "expired" ? "late" : "delivered";
      if (call.kind !== "unreachable") return "failed";
    }
    return "failed";
  }

  private async mark(seq: number, state: "expired" | "answered" | "unanswered"): Promise<void> {
    const call = await this.deps.client.state(this.tripId, seq, state).catch(() => null);
    if (!call || call.kind === "ok") return;
    // 409 is the site refusing a move the row no longer allows (answered meanwhile): nothing to say.
    if (call.kind === "refused" && call.status === 409) return;
    this.log(structuredLog("warn", "relay.web_chat_state_not_set", { state, reason: call.kind }));
  }
}
