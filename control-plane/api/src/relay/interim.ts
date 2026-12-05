/**
 * "One moment, checking..." - the relay's own short word to a member whose question is taking a while.
 *
 * A companion turn can take a minute (the longest seen: 66 s and 18 tool calls). A family sees only "typing..." (Telegram,
 * WhatsApp) or the generic "the companion is writing..." (the web room) and reads it as the companion not answering. This file is the
 * relay's answer: once a turn the companion MUST answer is still unanswered after INTERIM_DELAY_MS, say so once, in the trip's
 * language, in words the relay owns.
 *
 * WHAT THIS IS NOT. It is not the companion speaking: it is never model output and never names a tool (the words below are a fixed
 * list), and it is not driven by Hermes tool progress (that is switched off on purpose, and a model that is slow is exactly when it has
 * nothing to report). It never goes through the connector's `send` handler, so it is never an answer: it opens no "?" window, renews
 * no conversation window, pairs with no group exchange, is not an assistant event and does not settle the web room's turn.
 *
 * WHICH TURNS. Armed by the connector for a turn it has just handed to a gateway (`RelayConnector.pushInbound`): a private chat, and
 * a group turn that EXPLICITLY addressed the companion (its name, an @mention, a reply to it, the web room's own "Ask companion"
 * switch). Never an overheard turn, never one the relay answers itself (a command, a trip-moment save: those never reach the
 * gateway, or carry the relay's own synthetic id), and never a turn let in only by a window or the group judge: those may end in the
 * silence sentinel, which on WhatsApp (no delete route) would leave an orphaned "checking..." for nothing.
 *
 * ONE PER TURN, CANCELLED BY THE FIRST SEND. The first `send` for the chat that names the turn (or, when it names none or one the
 * relay does not hold, any turn of that chat) settles it, whatever became of that send: delivered, the silence sentinel, a leak
 * suppression, a moments hold-back, a reset-banner replacement. A turn that never gets a send is retired after INTERIM_RETIRE_MS (the
 * web room's own hold is 120 s). Nothing here outlives `shutdown()`.
 */

/** How long a turn may go unanswered before the interim goes out. One constant: the owner's number (2026-12-05). */
export const INTERIM_DELAY_MS = 12_000;
/** Measured from the turn being handed over: the longest an interim is kept for a turn that never gets a send. */
export const INTERIM_RETIRE_MS = 120_000;
/** How long the web room is told the companion is checking: the retire time and a margin; the site expires it by itself after that. */
export const WEB_STATUS_SECONDS = 150;
/** The status keys the web room knows. A closed set: the site refuses any other word. */
export const WEB_STATUS_KEYS = ["checking"] as const;
export type WebStatusKey = (typeof WEB_STATUS_KEYS)[number];

export type InterimLanguage = "he" | "en";

/**
 * The fixed list. Hebrew is gender-neutral on purpose: the relay cannot read the companion's assigned grammatical gender (it lives
 * in the profile's handoff, not in anything the relay holds), and "בודק" / "בודקת" would be wrong for one of them. These say
 * "it is being checked" instead of "I am checking". No tool, no field, no number.
 */
export const INTERIM_WORDS: Readonly<Record<InterimLanguage, readonly string[]>> = {
  he: ["רק רגע, בבדיקה… ⏳", "עוד רגע, זה בבדיקה… ⏳", "רגע אחד, בבדיקה… ⏳"],
  en: ["One moment, checking… ⏳", "Just a moment, looking into it… ⏳", "Hang on, checking… ⏳"],
};

/** The words for a turn: stable for one message id (a test, and a retry, read the same), spread over the list across turns. */
export function interimText(language: InterimLanguage, seed: string): string {
  const list = INTERIM_WORDS[language] ?? INTERIM_WORDS.en;
  let sum = 0;
  for (let i = 0; i < seed.length; i += 1) sum = (sum + seed.charCodeAt(i)) % 9973;
  return list[sum % list.length]!;
}

/** The clock's timers, injected so a test can move time without touching the global `setTimeout` the rest of the harness uses. */
export interface InterimScheduler {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export const realScheduler: InterimScheduler = {
  set: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    // A pending interim must never keep a process (or a test run) alive.
    handle.unref?.();
    return handle;
  },
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** What the transport is told: the turn, and whether it is a group (an interim there is a reply to the member's message). */
export interface InterimTurn {
  chatId: string;
  messageId: string;
  group: boolean;
}

/** Takes the interim back (a Telegram delete, the web status cleared). A transport with no way to do so returns null from `deliver`. */
export type InterimRetract = () => Promise<void>;

/** What a transport reports: null when NOTHING went out; otherwise how to take it back, itself null when there is no way (WhatsApp has no delete route). */
export type InterimDelivery = { retract: InterimRetract | null } | null;

export interface InterimOptions {
  /**
   * Delivers the interim for a turn. Rejections are caught: a failed interim is a missing courtesy, never a failed turn.
   */
  deliver(turn: InterimTurn): Promise<InterimDelivery>;
  scheduler?: InterimScheduler;
  delayMs?: number;
  retireMs?: number;
  /** One fixed-word line per outcome; the connector's logger. Never an id or a word. */
  log?: (event: "shown" | "retracted" | "failed" | "skipped") => void; // shown: it went out; skipped: nothing went out; failed: it threw
}

type Phase = "armed" | "sending" | "shown";

interface Entry {
  key: string;
  turn: InterimTurn;
  phase: Phase;
  delayTimer: unknown;
  retireTimer: unknown;
  /** Set once the turn has ended while the interim was still being sent: the retract runs when the send resolves. */
  settled: boolean;
  retract: InterimRetract | null;
  sending: Promise<void> | null;
}

export class InterimNotices {
  private readonly entries = new Map<string, Entry>();
  private readonly scheduler: InterimScheduler;
  private readonly delayMs: number;
  private readonly retireMs: number;
  private stopped = false;

  constructor(private readonly options: InterimOptions) {
    this.scheduler = options.scheduler ?? realScheduler;
    this.delayMs = options.delayMs ?? INTERIM_DELAY_MS;
    this.retireMs = options.retireMs ?? INTERIM_RETIRE_MS;
  }

  /** Turns being waited on, shown or sent: what a test reads to prove nothing is left behind. */
  get pending(): number { return this.entries.size; }

  private static keyOf(chatId: string, messageId: string): string { return `${chatId}\n${messageId}`; }

  /** Starts the clock for one turn. A second arm for the same turn does nothing: one interim per turn, whatever the retries. */
  arm(turn: InterimTurn): void {
    if (this.stopped) return;
    const key = InterimNotices.keyOf(turn.chatId, turn.messageId);
    if (this.entries.has(key)) return;
    const entry: Entry = { key, turn, phase: "armed", delayTimer: null, retireTimer: null, settled: false, retract: null, sending: null };
    entry.delayTimer = this.scheduler.set(() => this.fire(entry), this.delayMs);
    entry.retireTimer = this.scheduler.set(() => { void this.finish(entry); }, this.retireMs);
    this.entries.set(key, entry);
  }

  private fire(entry: Entry): void {
    // Cleared and replaced by a later arm, or already settled: nothing to say.
    if (this.stopped || this.entries.get(entry.key) !== entry || entry.phase !== "armed") return;
    entry.phase = "sending";
    entry.sending = (async () => {
      try {
        const delivery = await this.options.deliver(entry.turn);
        entry.retract = delivery?.retract ?? null;
        this.options.log?.(delivery ? "shown" : "skipped");
      } catch {
        entry.retract = null;
        this.options.log?.("failed");
      }
    })().then(async () => {
      // The answer overtook the interim: take it back now that there is something to take back.
      if (entry.settled) { await this.takeBack(entry); return; }
      entry.phase = "shown";
    });
  }

  private async takeBack(entry: Entry): Promise<void> {
    const retract = entry.retract;
    entry.retract = null;
    if (!retract) return;
    try {
      await retract();
      this.options.log?.("retracted");
    } catch {
      this.options.log?.("failed");
    }
  }

  /** Ends one turn's interim, whatever phase it is in. Never throws. */
  private async finish(entry: Entry): Promise<void> {
    if (this.entries.get(entry.key) !== entry) return;
    this.entries.delete(entry.key);
    this.scheduler.clear(entry.delayTimer);
    this.scheduler.clear(entry.retireTimer);
    entry.settled = true;
    // Still being sent: the send's own continuation takes it back. Armed: nothing went out. Shown: take it back now.
    if (entry.phase === "shown") await this.takeBack(entry);
  }

  /**
   * The companion's `send` for this chat: ends the turn it names, or - the gateway named none, or one the relay does not hold - every
   * turn of the chat (an interim left up is worse than one never shown). Resolves once what was shown has been taken back.
   */
  async settle(chatId: string, replyTo?: string): Promise<void> {
    if (this.entries.size === 0) return;
    const named = replyTo !== undefined ? this.entries.get(InterimNotices.keyOf(chatId, replyTo)) : undefined;
    const targets = named ? [named] : [...this.entries.values()].filter((entry) => entry.turn.chatId === chatId);
    await Promise.all(targets.map((entry) => this.finish(entry)));
  }

  /**
   * The relay is going away: no timer is left, and what is up is taken back if that can be done quickly. Bounded by `waitMs`: a
   * transport that hangs must not hold the process.
   */
  async shutdown(waitMs = 1_000): Promise<void> {
    this.stopped = true;
    const all = [...this.entries.values()];
    let giveUp: unknown;
    const bound = new Promise<void>((resolve) => { giveUp = this.scheduler.set(resolve, waitMs); });
    await Promise.race([Promise.all(all.map((entry) => this.finish(entry))), bound]);
    this.scheduler.clear(giveUp);
    this.entries.clear();
  }
}
