/**
 * One web room's turns, in order, ONE IN FLIGHT AT A TIME (docs/specs/sprint-9/x-web-group-chat.md, AC-24a; spike lever 1).
 *
 * Every member's messages go to ONE Hermes session (a constant wire `thread_id`), and a second message that reaches that session
 * while a turn is running INTERRUPTS the turn (`busy_input_mode: interrupt`, run.py:3386). So the relay forwards at most one
 * addressed message per room at a time: the next goes after the companion's `send` for the room, or after HOLD_MS (120 s), in the
 * order the members wrote them. Changing `busy_input_mode` on the profile was rejected: it would change the trip's Telegram
 * groups too.
 *
 * THE QUEUE holds what the loop read, in the site's own order, as three kinds of item:
 *
 *   context  a message with "Ask companion" off. It is overheard context, never a turn (`hold`). It is applied when it reaches the
 *            head of the queue, so a line written AFTER a queued turn never leads that turn's overheard block.
 *   local    a message with "Ask companion" off in a room whose Bot behavior is `judge` or `quiet` (behavior.ts). It MAY become a turn:
 *            `gateLocal` decides (the group judge, or the assistant's name). It is a turn the site never marked pending: its row is
 *            `local`, and it is never acknowledged (ack is the addressed-pending route). One that is NOT forwarded stays `local`, untouched.
 *            It is dropped, not retried, when anything is in the way (too old, no companion, a refused push): a message nobody addressed to
 *            the companion is never worth a stalled queue. A FORWARDED one is promoted `local -> delivered` through the site's state route
 *            (`promote`, D11/AC-54), so the room shows the companion writing, then settles `answered`/`unanswered` like any turn, and it holds
 *            the room's one turn slot like any turn, until the companion's `send` or HOLD_MS. A site that refuses the promotion (a release from
 *            before it) leaves the row `local` and the relay asks for no later move on it: exactly the behaviour before D11's promotion.
 *   turn     an addressed message. When it reaches the head with the slot free and the companion reachable, it goes through the
 *            companion gate ONCE (the gate is not idempotent: it consumes the "?" window, opens the conversation window and takes the
 *            overheard lines) and the event it builds is pushed to the gateway. A push that fails keeps the BUILT event and retries
 *            that, never the gate.
 *
 * THE ORDER OF A TURN: gate -> pushInbound -> (true only) ack. (A local row: gateLocal -> pushInbound -> (true only) promote.) A false push acknowledges nothing: the row stays `pending` at the
 * site, where the member sees the companion as offline (AC-19), and is tried again every RETRY_MS until it is delivered or older
 * than MAX_AGE_MS (AC-21: a stale answer reads as the companion ignoring what was said since; the site expires it as well, and an
 * ack that answers `expired` is a late delivery, said once and never retried).
 *
 * THE SLOT is released by the companion's `send` for this room (`replied`) or by HOLD_MS, which marks the turn `unanswered`.
 * Release waits for the turn's ack to land first: the site marks a row `answered` only from `delivered`.
 */
import { structuredLog } from "../../redaction.js";
import type { WireMessageEvent } from "../protocol.js";
import type { InboundFacts } from "../../analytics/relay-facts.js";
import { RoomRecent } from "./room-context.js";

export const HOLD_MS = 120_000;
/** AC-21: the site's PENDING_EXPIRES_MS. A row older than this is never pushed, whatever its state here. */
export const MAX_AGE_MS = 10 * 60_000;
export const RETRY_MS = 3_000;
/**
 * A message with the switch off is put to the judge only while it is this fresh. A stale answer to a remark reads as the companion
 * butting in late, and an unaddressed row has no state at the site that says it was already answered. Two minutes is the room's own turn
 * slot (HOLD_MS), so a message that waited behind a running turn is still answerable when its turn comes.
 */
export const LOCAL_MAX_AGE_MS = 120_000;
/** Items queued per room before the loop stops reading more (the site's page is 50 rows; backpressure, not loss). */
export const QUEUE_SOFT_CAP = 100;
/** Turns remembered with their conversation, for binding an answer to it. */
const TURN_MAP_MAX = 500;

/** A file a member attached (S7): described by the site, fetched by the gate only when the turn is forwarded. */
export interface RoomAttachment { id: string; filename: string; mime: string; size: number }
/** The sender's own location for THIS turn (S11): used once, to write one context line; never held, never logged. */
export interface RoomLocation { lat: number; lng: number; accuracyM: number; takenAtMs: number }

/**
 * The message a row replies to, as the SITE told it (the pending page's `reply_to`: an original for everyone, never an organizers-only
 * one, and only while the site's reply switch is on). The site is the authority for it: the browser claims nothing here.
 */
export interface RoomReply {
  seq: number;
  /** The original is the companion's own message. */
  fromCompanion: boolean;
  /** A member original's display name; null for the companion's. Already defanged. */
  authorName: string | null;
  /** The original's first line, bounded by the site. Already defanged. */
  text: string;
}

/**
 * The private conversation a row belongs to, as the SITE served it (S3): never a claim of the browser. `names` are the people in it by display
 * name, the member who wrote the row among them. A row with no `conversation` is the room's.
 */
export interface RoomConversation {
  id: number;
  names: string[];
}

export interface RoomRow {
  seq: number;
  /** The site's username for the author: never a wire field. Its only way out is the gate's `[sender's trip username: ...]` line on the turn's text. */
  author: string;
  displayName: string | null;
  text: string;
  createdAtMs: number;
  /** Only on a row that is a turn; a row held as overheard context drops both. */
  attachments?: RoomAttachment[];
  location?: RoomLocation;
  /** The message this one replies to (swipe reply on the site), when the site named a readable one. */
  replyTo?: RoomReply;
  /** A private conversation's row (S3). Its turn runs in the conversation's own session, its answer is posted into the conversation, and what is overheard in it never leaves it. */
  conversation?: RoomConversation;
}

/** What the gate made of a turn: the event to push, or why there is none. */
export type GateResult =
  | { kind: "event"; event: WireMessageEvent; explicit: boolean; readAttachments?: string[]; analytics?: InboundFacts }
  | { kind: "refused"; reason: string };

/** What `gateLocal` made of a message nobody addressed to the companion. */
export type LocalGateResult =
  | { kind: "event"; event: WireMessageEvent; explicit: boolean; analytics?: InboundFacts }
  /** Not for the companion: the room holds the line as overheard context. */
  | { kind: "held" }
  /** The gate (or the route) decided it is not a turn, and the gate has already held the line itself where it holds it. */
  | { kind: "passed"; reason: string };

export type AckResult = "delivered" | "late" | "failed";

export interface RoomDeps {
  chatId: string;
  tripId: string;
  /** The room's profile, for the reachability check before the gate is spent. */
  canReach(): boolean;
  /**
   * The trip's `web_chat` switch, read just before a turn is gated and pushed (AC-24): a switch turned off while rows wait behind
   * the slot, or while a poll is held, stops delivery at once and not at the next trip-list refresh. Unreadable must read as off.
   * Absent: always on (tests of the queue alone).
   */
  enabled?(): Promise<boolean>;
  /** Runs the companion gate for one addressed row. Called once per row. */
  gate(row: RoomRow): Promise<GateResult>;
  /** Runs the gate for a switch-off row in a `judge` or `quiet` room. Absent: such a row is overheard context, as in `default`. */
  gateLocal?(row: RoomRow, mode: "judge" | "quiet"): Promise<LocalGateResult>;
  /** Overheard context: a row with "Ask companion" off. */
  hold(row: RoomRow): void;
  /** `analytics` is the gate's descriptor for this turn (present only while assistant events are on): the loop records it once the push is taken. */
  push(event: WireMessageEvent, turn: { explicit: boolean }, analytics?: InboundFacts): boolean;
  /** Acknowledges a delivered row at the site (retried inside). */
  ack(seq: number, readAttachments?: string[]): Promise<AckResult>;
  /** A state move the site allows the relay (`expired`; `answered` or `unanswered` from `delivered`). Best effort, never throws. */
  mark(seq: number, state: "expired" | "answered" | "unanswered"): Promise<void>;
  /**
   * Moves a switch-off row the relay FORWARDED from `local` to `delivered` at the site (D11, AC-54), true when the site did. Called only
   * after the gateway took the push, for a `local` item and for nothing else. Never throws. Absent: such a row stays `local`, as before.
   */
  promote?(seq: number): Promise<boolean>;
  log: (line: string) => void;
  now?: () => number;
  holdMs?: number;
  maxAgeMs?: number;
  retryMs?: number;
  /** How old a switch-off row may be and still be put to the judge or the name check (default LOCAL_MAX_AGE_MS). */
  localMaxAgeMs?: number;
}

/** The turn in flight. */
interface Inflight { seq: number; timer: ReturnType<typeof setTimeout>; local?: true; promoted?: boolean; conversation: number | null }

type Item =
  | { kind: "local"; row: RoomRow; mode: "judge" | "quiet" }
  | { kind: "context"; row: RoomRow }
  | { kind: "turn"; row: RoomRow; built?: { event: WireMessageEvent; explicit: boolean; readAttachments?: string[]; analytics?: InboundFacts } };

export class WebRoom {
  private readonly queue: Item[] = [];
  /**
   * `local`: the row is one the site never marked pending (judge/quiet). It is settled (`answered`/`unanswered`) only once `promoted`: the
   * site moves a row to those from `delivered` alone, so asking for them on a row that is still `local` could only be refused.
   */
  private inflight: Inflight | null = null;
  private lastSeq: number | undefined;
  /** The conversation of the last turn forwarded (null: the room's). */
  private lastConversation: number | null = null;
  /**
   * seq -> conversation (null: the room's) of the turns this room has queued, newest last and bounded. It is how a companion's answer, which
   * names the turn it answers, is bound to that turn's conversation. A seq that is not here is UNKNOWN (a restart, a made-up id), never "the room".
   */
  private readonly turnConversations = new Map<number, number | null>();
  private pumping = false;
  private repump = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private acking: Promise<unknown> | null = null;
  private stopped = false;
  /** A stall (no companion socket) is said once, not once per retry; delivering a turn ends it. */
  private waitingNoted = false;
  private readonly now: () => number;
  private readonly holdMs: number;
  private readonly maxAgeMs: number;
  private readonly retryMs: number;
  private readonly localMaxAgeMs: number;

  constructor(private readonly deps: RoomDeps) {
    this.now = deps.now ?? Date.now;
    this.holdMs = deps.holdMs ?? HOLD_MS;
    this.maxAgeMs = deps.maxAgeMs ?? MAX_AGE_MS;
    this.retryMs = deps.retryMs ?? RETRY_MS;
    this.localMaxAgeMs = deps.localMaxAgeMs ?? LOCAL_MAX_AGE_MS;
  }

  /**
   * The ROOM's recent lines, read-only context for a private conversation's turn (D-4, room-context.ts). Written by the loop for a row with no
   * conversation and by the outbound transport for a message bound to no conversation; read when a private turn is built. It holds nothing private.
   */
  readonly recentRoom = new RoomRecent();

  get chatId(): string { return this.deps.chatId; }
  get tripId(): string { return this.deps.tripId; }
  get queued(): number { return this.queue.length; }
  /** The seq of the turn in flight, if any. */
  get inFlightSeq(): number | undefined { return this.inflight?.seq; }
  /** The seq the companion's next message answers when it names none: the turn in flight, else the last one forwarded. */
  get replyTarget(): number | undefined { return this.inflight?.seq ?? this.lastSeq; }

  /**
   * A private conversation's turn stays OPEN for the hold after it was forwarded, and again after each message bound to it: the first send frees
   * the room's slot (the next turn may go), but the same session goes on talking (a progress line, then the answer, a second part). A later send
   * that claims the conversation is placed on its turn while this window is open, and refused after: a send from a private session that is no
   * turn's follow-up is a message the session started.
   */
  private readonly openTurns = new Map<number, { seq: number; until: number }>();
  private openFor(conversation: number | null, seq: number): void {
    if (conversation === null) return;
    this.openTurns.set(conversation, { seq, until: this.now() + this.holdMs });
    while (this.openTurns.size > 200) this.openTurns.delete(this.openTurns.keys().next().value as number);
  }
  /** The seq of the conversation's turn that is still open, or undefined. */
  openTurn(conversation: number): number | undefined {
    const open = this.openTurns.get(conversation);
    return open && open.until > this.now() ? open.seq : undefined;
  }
  /** A message was bound to the conversation's turn: it stays open for another hold. */
  touchOpen(conversation: number, seq: number): void { this.openFor(conversation, seq); }
  /** The turn in flight, whatever it is. */
  get inFlight(): { seq: number; conversation: number | null } | undefined { return this.inflight ? { seq: this.inflight.seq, conversation: this.inflight.conversation } : undefined; }

  /** The conversation a queued turn belongs to: a number, null for the room's, undefined for a seq this room never queued. */
  conversationOf(seq: number): number | null | undefined { return this.turnConversations.get(seq); }

  /**
   * What an answer that names no turn is an answer to: the turn in flight, else the last ROOM turn forwarded. Never the last PRIVATE turn: a
   * message the companion starts later (a scheduled one, from the room's session) would otherwise be posted into somebody's private conversation
   * and name a private row as the one it answers.
   */
  /** Whether the last turn forwarded was a private conversation's (null: the room's, or none yet). */
  get lastForwardedConversation(): number | null { return this.lastSeq === undefined ? null : this.lastConversation; }

  /** What a send that says it is the ROOM's session answers: the turn in flight when that is a room turn, else the last room turn; never a private one. */
  roomAnswerTarget(): { seq: number; conversation: null } | undefined {
    if (this.inflight) return this.inflight.conversation === null ? { seq: this.inflight.seq, conversation: null } : undefined;
    return this.lastSeq !== undefined && this.lastConversation === null ? { seq: this.lastSeq, conversation: null } : undefined;
  }

  answerTarget(): { seq: number; conversation: number | null } | undefined {
    if (this.inflight) return { seq: this.inflight.seq, conversation: this.inflight.conversation };
    if (this.lastSeq !== undefined && this.lastConversation === null) return { seq: this.lastSeq, conversation: null };
    return undefined;
  }

  /** Adds one row, in the order the site gave it. */
  enqueue(item: { kind: "context" | "turn"; row: RoomRow } | { kind: "local"; row: RoomRow; mode: "judge" | "quiet" }): void {
    if (this.stopped) return;
    if (item.kind !== "context") {
      this.turnConversations.set(item.row.seq, item.row.conversation?.id ?? null);
      while (this.turnConversations.size > TURN_MAP_MAX) this.turnConversations.delete(this.turnConversations.keys().next().value as number);
    }
    this.queue.push(item.kind === "local" ? { kind: "local", row: item.row, mode: item.mode } : { kind: item.kind, row: item.row });
    void this.pump();
  }

  /**
   * The companion sent (`sent`) or deliberately said nothing (`silent`: the sentinel, the leak filter, the moments guard) in this
   * room: the turn in flight is over and the next may go. The row is SETTLED here, once its ack has landed, because the site's own
   * `messages` route only marks a row answered when the message names it AND it is already delivered: a silence, a reply that named
   * another row, or a message that overtook the ack would leave it `delivered` for ever ("the companion is writing"). So `sent`
   * moves it to `answered` and `silent` to `unanswered`; both are allowed from `delivered`, and a repeat is a no-op.
   */
  replied(kind: "sent" | "silent" = "sent", boundTo?: number): void {
    if (this.stopped || !this.inflight) return;
    // A send bound to a turn releases THAT turn only: another session's message (the room's, another conversation's) does not end the turn in flight.
    if (boundTo !== undefined && this.inflight.seq !== boundTo) return;
    const entry = this.inflight;
    const seq = entry.seq;
    clearTimeout(entry.timer);
    const done = this.acking ?? Promise.resolve();
    void done.then(async () => {
      if (this.stopped) return;
      if (this.inflight === entry) this.inflight = null;
      // A local row that the site did not promote is not `delivered` there: a move to `answered` would only be refused. (The wait on
      // `acking` above is what makes `promoted` final: the promotion is the local row's ack.)
      if (!entry.local || entry.promoted) await this.deps.mark(seq, kind === "sent" ? "answered" : "unanswered");
      void this.pump();
    });
  }

  stop(): void {
    this.stopped = true;
    this.clearInflight();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.queue.length = 0;
  }

  private clearInflight(): void {
    if (this.inflight) clearTimeout(this.inflight.timer);
    this.inflight = null;
  }

  private scheduleRetry(): void {
    if (this.retryTimer || this.stopped) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.pump();
    }, this.retryMs);
    this.retryTimer.unref?.();
  }

  /** Runs the queue until it is empty or blocked. One run at a time; a call during a run asks for another pass. */
  private async pump(): Promise<void> {
    if (this.pumping) {
      this.repump = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.repump = false;
        await this.drain();
      } while (this.repump && !this.stopped);
    } catch (error) {
      this.deps.log(structuredLog("error", "relay.web_chat_room_failed", { safe_error_code: error instanceof Error ? error.name : "UNKNOWN" }));
      this.scheduleRetry();
    } finally {
      this.pumping = false;
    }
  }

  private async drain(): Promise<void> {
    while (!this.stopped && this.queue.length > 0) {
      const head = this.queue[0]!;
      if (head.kind === "context") {
        this.queue.shift();
        this.deps.hold(head.row);
        continue;
      }
      if (head.kind === "local") {
        // One at a time, like a turn: it may become one, and a second sender would interrupt the running turn.
        if (this.inflight) return;
        this.queue.shift();
        await this.drainLocal(head);
        continue;
      }
      // A turn: one at a time.
      if (this.inflight) return;
      if (this.now() - head.row.createdAtMs > this.maxAgeMs) {
        this.queue.shift();
        this.deps.log(structuredLog("info", "relay.web_chat_turn_expired", { stage: "queued" }));
        await this.deps.mark(head.row.seq, "expired");
        continue;
      }
      if (this.deps.enabled && !(await this.deps.enabled())) {
        this.noteWaiting("SWITCH_OFF");
        this.scheduleRetry();
        return;
      }
      // Before the gate is spent: a companion that is not connected leaves the row pending, untouched.
      if (!head.built && !this.deps.canReach()) {
        this.noteWaiting("COMPANION_NOT_CONNECTED");
        this.scheduleRetry();
        return;
      }
      if (!head.built) {
        const gated = await this.deps.gate(head.row);
        if (this.stopped) return;
        if (gated.kind === "refused") {
          this.queue.shift();
          this.deps.log(structuredLog("warn", "relay.web_chat_turn_not_forwarded", { reason: gated.reason }));
          await this.deps.mark(head.row.seq, "expired");
          continue;
        }
        head.built = {
          event: gated.event, explicit: gated.explicit,
          ...(gated.readAttachments ? { readAttachments: gated.readAttachments } : {}),
          ...(gated.analytics ? { analytics: gated.analytics } : {}),
        };
      }
      // The age is checked again where it counts: a turn can wait behind the slot, or behind a gate that took a moment.
      if (this.now() - head.row.createdAtMs > this.maxAgeMs) {
        this.queue.shift();
        this.deps.log(structuredLog("info", "relay.web_chat_turn_expired", { stage: "built" }));
        await this.deps.mark(head.row.seq, "expired");
        continue;
      }
      if (!this.deps.push(head.built.event, { explicit: head.built.explicit }, head.built.analytics)) {
        this.noteWaiting("GATEWAY_UNAVAILABLE");
        this.scheduleRetry();
        return;
      }
      this.waitingNoted = false;
      this.queue.shift();
      const seq = head.row.seq;
      this.lastSeq = seq;
      this.lastConversation = head.row.conversation?.id ?? null;
      this.openFor(this.lastConversation, seq);
      this.inflight = { seq, timer: this.startHoldTimer(seq), conversation: this.lastConversation };
      const acking = this.deps.ack(seq, head.built.readAttachments).then((result) => {
        if (result === "late") this.deps.log(structuredLog("info", "relay.web_chat_ack_late", {}));
        if (result === "failed") this.deps.log(structuredLog("warn", "relay.web_chat_ack_failed", {}));
      });
      this.acking = acking;
      await acking;
      if (this.acking === acking) this.acking = null;
    }
  }

  /**
   * One switch-off row in a `judge` or `quiet` room, already taken off the queue. Every way out other than a forward is quiet: the
   * line is held as overheard context where the gate did not already hold it, and nothing is marked at the site (the row is `local`).
   */
  private async drainLocal(head: Extract<Item, { kind: "local" }>): Promise<void> {
    const { row } = head;
    if (this.now() - row.createdAtMs > this.localMaxAgeMs) {
      this.deps.log(structuredLog("info", "relay.web_chat_local_stale", { mode: head.mode }));
      this.deps.hold(row);
      return;
    }
    if (this.deps.enabled && !(await this.deps.enabled())) return; // the room is switched off: nothing is kept or sent
    if (this.stopped) return;
    if (!this.deps.gateLocal || !this.deps.canReach()) {
      // No companion to hand it to: it is context, and no model call is spent on a message that could not go anywhere.
      this.deps.hold(row);
      return;
    }
    const result = await this.deps.gateLocal(row, head.mode);
    if (this.stopped) return;
    if (result.kind === "held") { this.deps.hold(row); return; }
    if (result.kind === "passed") {
      this.deps.log(structuredLog("info", "relay.web_chat_local_not_forwarded", { mode: head.mode, reason: result.reason }));
      return;
    }
    if (!this.deps.push(result.event, { explicit: result.explicit }, result.analytics)) {
      this.deps.log(structuredLog("warn", "relay.web_chat_local_not_pushed", { mode: head.mode, effect: "the gateway took nothing; this message is dropped, not retried (it was never addressed to the companion)" }));
      return;
    }
    this.lastSeq = row.seq;
    this.lastConversation = row.conversation?.id ?? null;
    this.openFor(this.lastConversation, row.seq);
    const entry: Inflight = { seq: row.seq, timer: this.startHoldTimer(row.seq), local: true, promoted: false, conversation: this.lastConversation };
    this.inflight = entry;
    if (!this.deps.promote) return;
    // The promotion is this row's ack: the slot is released (by the reply or the hold) only after it has landed, so the site sees
    // delivered -> answered|unanswered in order, and a reply that overtook it is settled afterwards by `replied`.
    const promoting = this.deps.promote(row.seq).then((ok) => { entry.promoted = ok === true; }, () => { entry.promoted = false; });
    this.acking = promoting;
    await promoting;
    if (this.acking === promoting) this.acking = null;
  }

  private noteWaiting(reason: string): void {
    if (this.waitingNoted) return;
    this.waitingNoted = true;
    this.deps.log(structuredLog("warn", "relay.web_chat_turn_waiting", { reason, effect: "the member's message stays pending at the site (the room shows the companion as offline) until it is delivered or ten minutes old" }));
  }

  private startHoldTimer(seq: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      const entry = this.inflight;
      if (this.stopped || !entry || entry.seq !== seq) return;
      this.deps.log(structuredLog("warn", "relay.web_chat_turn_unanswered", { after_ms: this.holdMs }));
      this.inflight = null;
      void (this.acking ?? Promise.resolve()).then(() => (entry.local && !entry.promoted ? undefined : this.deps.mark(seq, "unanswered"))).catch(() => {}).then(() => this.pump());
    }, this.holdMs);
    timer.unref?.();
    return timer;
  }
}

/** The rooms of this process, by chat id: what the loop writes and the outbound transport reads. */
export class WebRooms {
  private readonly rooms = new Map<string, WebRoom>();

  get(chatId: string): WebRoom | undefined { return this.rooms.get(chatId); }

  /** A turn queued or in flight in any room: a self-restart waits for none (activity.ts, #753). */
  busy(): boolean {
    for (const room of this.rooms.values()) if (room.queued > 0 || room.inFlightSeq !== undefined) return true;
    return false;
  }

  set(room: WebRoom): void {
    this.rooms.get(room.chatId)?.stop();
    this.rooms.set(room.chatId, room);
  }

  drop(chatId: string): void {
    this.rooms.get(chatId)?.stop();
    this.rooms.delete(chatId);
  }

  stopAll(): void {
    for (const room of this.rooms.values()) room.stop();
    this.rooms.clear();
  }

  /** The companion sent, or stayed silent, in this chat. */
  replied(chatId: string, kind: "sent" | "silent" = "sent", seq?: number): void { this.rooms.get(chatId)?.replied(kind, seq); }
}
