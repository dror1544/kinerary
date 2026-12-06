/**
 * One web room's turns, in order, ONE IN FLIGHT AT A TIME (docs/specs/sprint-9/x-web-group-chat.md, AC-24a; spike lever 1).
 *
 * Every member's messages go to ONE Hermes session (a constant wire `thread_id`), and a second message that reaches that session
 * while a turn is running INTERRUPTS the turn (`busy_input_mode: interrupt`, run.py:3386). So the relay forwards at most one
 * addressed message per room at a time: the next goes after the companion's `send` for the room, or after HOLD_MS (120 s), in the
 * order the members wrote them. Changing `busy_input_mode` on the profile was rejected: it would change the trip's Telegram
 * groups too.
 *
 * THE QUEUE holds what the loop read, in the site's own order, as two kinds of item:
 *
 *   context  a message with "Ask companion" off. It is overheard context, never a turn (`hold`). It is applied when it reaches the
 *            head of the queue, so a line written AFTER a queued turn never leads that turn's overheard block.
 *   turn     an addressed message. When it reaches the head with the slot free and the companion reachable, it goes through the
 *            companion gate ONCE (the gate is not idempotent: it consumes the "?" window, opens the conversation window and takes the
 *            overheard lines) and the event it builds is pushed to the gateway. A push that fails keeps the BUILT event and retries
 *            that, never the gate.
 *
 * THE ORDER OF A TURN: gate -> pushInbound -> (true only) ack. A false push acknowledges nothing: the row stays `pending` at the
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

export const HOLD_MS = 120_000;
/** AC-21: the site's PENDING_EXPIRES_MS. A row older than this is never pushed, whatever its state here. */
export const MAX_AGE_MS = 10 * 60_000;
export const RETRY_MS = 3_000;
/** Items queued per room before the loop stops reading more (the site's page is 50 rows; backpressure, not loss). */
export const QUEUE_SOFT_CAP = 100;

/** A file a member attached (S7): described by the site, fetched by the gate only when the turn is forwarded. */
export interface RoomAttachment { id: string; filename: string; mime: string; size: number }
/** The sender's own location for THIS turn (S11): used once, to write one context line; never held, never logged. */
export interface RoomLocation { lat: number; lng: number; accuracyM: number; takenAtMs: number }

export interface RoomRow {
  seq: number;
  /** The site's username for the author: never put on the wire. */
  author: string;
  displayName: string | null;
  text: string;
  createdAtMs: number;
  /** Only on a row that is a turn; a row held as overheard context drops both. */
  attachments?: RoomAttachment[];
  location?: RoomLocation;
}

/** What the gate made of a turn: the event to push, or why there is none. */
export type GateResult =
  | { kind: "event"; event: WireMessageEvent; explicit: boolean; readAttachments?: string[]; analytics?: InboundFacts }
  | { kind: "refused"; reason: string };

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
  /** Overheard context: a row with "Ask companion" off. */
  hold(row: RoomRow): void;
  /** `analytics` is the gate's descriptor for this turn (present only while assistant events are on): the loop records it once the push is taken. */
  push(event: WireMessageEvent, turn: { explicit: boolean }, analytics?: InboundFacts): boolean;
  /** Acknowledges a delivered row at the site (retried inside). */
  ack(seq: number, readAttachments?: string[]): Promise<AckResult>;
  /** A state move the site allows the relay (`expired`; `answered` or `unanswered` from `delivered`). Best effort, never throws. */
  mark(seq: number, state: "expired" | "answered" | "unanswered"): Promise<void>;
  log: (line: string) => void;
  now?: () => number;
  holdMs?: number;
  maxAgeMs?: number;
  retryMs?: number;
}

type Item =
  | { kind: "context"; row: RoomRow }
  | { kind: "turn"; row: RoomRow; built?: { event: WireMessageEvent; explicit: boolean; readAttachments?: string[]; analytics?: InboundFacts } };

export class WebRoom {
  private readonly queue: Item[] = [];
  private inflight: { seq: number; timer: ReturnType<typeof setTimeout> } | null = null;
  private lastSeq: number | undefined;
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

  constructor(private readonly deps: RoomDeps) {
    this.now = deps.now ?? Date.now;
    this.holdMs = deps.holdMs ?? HOLD_MS;
    this.maxAgeMs = deps.maxAgeMs ?? MAX_AGE_MS;
    this.retryMs = deps.retryMs ?? RETRY_MS;
  }

  get chatId(): string { return this.deps.chatId; }
  get tripId(): string { return this.deps.tripId; }
  get queued(): number { return this.queue.length; }
  /** The seq of the turn in flight, if any. */
  get inFlightSeq(): number | undefined { return this.inflight?.seq; }
  /** The seq the companion's next message answers when it names none: the turn in flight, else the last one forwarded. */
  get replyTarget(): number | undefined { return this.inflight?.seq ?? this.lastSeq; }

  /** Adds one row, in the order the site gave it. */
  enqueue(item: { kind: "context" | "turn"; row: RoomRow }): void {
    if (this.stopped) return;
    this.queue.push({ kind: item.kind, row: item.row });
    void this.pump();
  }

  /**
   * The companion sent (`sent`) or deliberately said nothing (`silent`: the sentinel, the leak filter, the moments guard) in this
   * room: the turn in flight is over and the next may go. The row is SETTLED here, once its ack has landed, because the site's own
   * `messages` route only marks a row answered when the message names it AND it is already delivered: a silence, a reply that named
   * another row, or a message that overtook the ack would leave it `delivered` for ever ("the companion is writing"). So `sent`
   * moves it to `answered` and `silent` to `unanswered`; both are allowed from `delivered`, and a repeat is a no-op.
   */
  replied(kind: "sent" | "silent" = "sent"): void {
    if (this.stopped || !this.inflight) return;
    const seq = this.inflight.seq;
    clearTimeout(this.inflight.timer);
    const done = this.acking ?? Promise.resolve();
    void done.then(async () => {
      if (this.stopped) return;
      if (this.inflight?.seq === seq) this.inflight = null;
      await this.deps.mark(seq, kind === "sent" ? "answered" : "unanswered");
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
      this.inflight = { seq, timer: this.startHoldTimer(seq) };
      const acking = this.deps.ack(seq, head.built.readAttachments).then((result) => {
        if (result === "late") this.deps.log(structuredLog("info", "relay.web_chat_ack_late", {}));
        if (result === "failed") this.deps.log(structuredLog("warn", "relay.web_chat_ack_failed", {}));
      });
      this.acking = acking;
      await acking;
      if (this.acking === acking) this.acking = null;
    }
  }

  private noteWaiting(reason: string): void {
    if (this.waitingNoted) return;
    this.waitingNoted = true;
    this.deps.log(structuredLog("warn", "relay.web_chat_turn_waiting", { reason, effect: "the member's message stays pending at the site (the room shows the companion as offline) until it is delivered or ten minutes old" }));
  }

  private startHoldTimer(seq: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      if (this.stopped || this.inflight?.seq !== seq) return;
      this.deps.log(structuredLog("warn", "relay.web_chat_turn_unanswered", { after_ms: this.holdMs }));
      this.inflight = null;
      void (this.acking ?? Promise.resolve()).then(() => this.deps.mark(seq, "unanswered")).catch(() => {}).then(() => this.pump());
    }, this.holdMs);
    timer.unref?.();
    return timer;
  }
}

/** The rooms of this process, by chat id: what the loop writes and the outbound transport reads. */
export class WebRooms {
  private readonly rooms = new Map<string, WebRoom>();

  get(chatId: string): WebRoom | undefined { return this.rooms.get(chatId); }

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
  replied(chatId: string, kind: "sent" | "silent" = "sent"): void { this.rooms.get(chatId)?.replied(kind); }
}
