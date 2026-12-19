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
 * THE WORKING INDICATOR (same file, same turns, same settling). A line that arrives 12 s in is one signal; people also want to SEE that
 * something is happening from the first second. For a turn that armed an interim, a Telegram chat or a WhatsApp chat is kept "typing..."
 * by the relay itself, every few seconds, from the turn being handed over until its first send (or the cap, WORKING_CAP_MS, or shutdown),
 * whatever Hermes' own typing pings do. ONE ticker per chat, not per turn; ticks never overlap; a ticker that fails WORKING_FAILURES_MAX
 * times in a row stops and says so once. While it is live the connector acknowledges Hermes' own `typing` ops without forwarding them
 * (the same call twice a second is rate-limit pressure, not a better indicator). The web room has no ticker: its animation is drawn by the
 * browser from the rows' own `delivered` state (trip-web ChatDock), so the site and the relay carry nothing new for it. This is never a
 * message and never an answer: it is a presence signal.
 *
 * A send for the chat takes the chat's ticker down whatever turn it names: a message Hermes interrupted or folded into the next one is
 * answered by the later message's id and never by its own, so only the notice's own ceiling and the cap bound it, and the ticker must not
 * wait for it. From then on Hermes' own pings are forwarded again and carry any turn that is still running.
 *
 * ONE PER TURN, CANCELLED BY THE FIRST SEND. The first `send` for the chat that names the turn (or, when it names none or one the
 * relay does not hold, any turn of that chat) settles it, whatever became of that send: delivered, the silence sentinel, a leak
 * suppression, a moments hold-back, a reset-banner replacement. A turn that never gets a send has its NOTICE taken back after
 * INTERIM_RETIRE_MS (the web room's own hold is 120 s); the turn itself, and so its working indicator, lives to WORKING_CAP_MS, so an
 * answer that is merely late still ends what is on screen and is delivered as ever. Nothing here outlives `shutdown()`.
 */

/** How long a turn may go unanswered before the interim goes out. One constant: the owner's number (2026-12-05). */
export const INTERIM_DELAY_MS = 12_000;
/** Measured from the turn being handed over: the longest an interim is kept for a turn that never gets a send. */
export const INTERIM_RETIRE_MS = 120_000;
/** The longest anything shows that the companion is working on one turn: one constant, whatever the channel (the owner's number, 2026-12-05). */
export const WORKING_CAP_MS = 5 * 60_000;
/**
 * How often the relay renews the platform's own "typing..." for a chat. Telegram's lasts about 5 s, so 3 s leaves room for one slow call;
 * WhatsApp's lasts about 25 s (the comment in connector.ts, observed, not documented by the bridge), so 8 s survives two missed ticks. The web
 * room has no entry: it needs no ticker.
 */
export const WORKING_RENEW_MS: Readonly<Partial<Record<InterimPlatform, number>>> = { telegram: 3_000, whatsapp: 8_000 };
/** Consecutive failed ticks after which a chat's indicator stops (and says so once). */
export const WORKING_FAILURES_MAX = 3;
/** How long the web room is told the companion is checking: the retire time and a margin; the site expires it by itself after that. */
export const WEB_STATUS_SECONDS = 150;
/** The status keys the web room knows. A closed set: the site refuses any other word. */
export const WEB_STATUS_KEYS = ["checking"] as const;
export type WebStatusKey = (typeof WEB_STATUS_KEYS)[number];

export type InterimPlatform = "telegram" | "whatsapp" | "web";
/** What the relay knows of a turn's chat, read once when the turn is armed: the transport it goes through and the trip it belongs to. */
export interface InterimContext { platform: InterimPlatform; tripId: string }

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
  /**
   * Reads the turn's chat once, when it is armed: which transport it goes through and which trip it belongs to. Null: not a chat the
   * relay answers for (nothing is shown, and the logs carry no platform). Absent: no working indicator and no platform in the logs.
   */
  resolve?(turn: InterimTurn): Promise<InterimContext | null>;
  /** One "typing..." for a chat. A rejection or "failed" counts against WORKING_FAILURES_MAX. Absent: no working indicator. */
  pulse?(chatId: string, ctx: InterimContext): Promise<"ok" | "failed">;
  /** The chat's last turn is over: take down what the pulses put up (WhatsApp "paused"). Called again if a tick was in flight. */
  stopPulse?(chatId: string, ctx: InterimContext): Promise<void>;
  scheduler?: InterimScheduler;
  delayMs?: number;
  retireMs?: number;
  /** Tests only. */
  capMs?: number;
  renewMs?: Readonly<Partial<Record<InterimPlatform, number>>>;
  /** One fixed-word line per outcome; the connector's logger. Never an id or a word. `ctx` is what is known of the chat, or null. */
  log?: (event: "shown" | "retracted" | "failed" | "skipped", ctx: InterimContext | null) => void; // shown: it went out; skipped: nothing went out; failed: it threw
  /** The working indicator's own two lines per chat: it started, and why it stopped. Counts and fixed words only. */
  logWorking?: (event: "started" | "stopped", info: { ctx: InterimContext; reason?: WorkingStop; pulses: number }) => void;
}

/** Why a chat's indicator stopped: the turn got its send, the cap, the relay going away, or too many failed ticks. */
export type WorkingStop = "settled" | "cap" | "shutdown" | "failures";

type Phase = "armed" | "sending" | "shown";

interface Entry {
  key: string;
  turn: InterimTurn;
  phase: Phase;
  ctx: InterimContext | null;
  delayTimer: unknown;
  retireTimer: unknown;
  capTimer: unknown;
  /** Set once the NOTICE is over (the turn ended, or it was retired): if it was still being sent, the retract runs when the send resolves. */
  noticeOver: boolean;
  retract: InterimRetract | null;
  sending: Promise<void> | null;
}

/** One chat's ticker: shared by every live turn of the chat. */
interface Work {
  chatId: string;
  ctx: InterimContext;
  turns: Set<Entry>;
  timer: unknown;
  active: boolean;
  busy: boolean;
  failures: number;
  pulses: number;
}

export class InterimNotices {
  private readonly entries = new Map<string, Entry>();
  private readonly works = new Map<string, Work>();
  private readonly scheduler: InterimScheduler;
  private readonly delayMs: number;
  private readonly retireMs: number;
  private readonly capMs: number;
  private readonly renewMs: Readonly<Partial<Record<InterimPlatform, number>>>;
  private stopped = false;

  constructor(private readonly options: InterimOptions) {
    this.scheduler = options.scheduler ?? realScheduler;
    this.delayMs = options.delayMs ?? INTERIM_DELAY_MS;
    this.retireMs = options.retireMs ?? INTERIM_RETIRE_MS;
    this.capMs = options.capMs ?? WORKING_CAP_MS;
    this.renewMs = options.renewMs ?? WORKING_RENEW_MS;
  }

  /** Turns being waited on, shown or sent: what a test reads to prove nothing is left behind. */
  get pending(): number { return this.entries.size; }

  /** Whether the relay itself is keeping this chat's "typing..." up right now (so Hermes' own pings are redundant). */
  workingFor(chatId: string): boolean { return this.works.get(chatId)?.active === true; }

  private static keyOf(chatId: string, messageId: string): string { return `${chatId}\n${messageId}`; }

  /** Starts the clock for one turn. A second arm for the same turn does nothing: one interim per turn, whatever the retries. */
  arm(turn: InterimTurn): void {
    if (this.stopped) return;
    const key = InterimNotices.keyOf(turn.chatId, turn.messageId);
    if (this.entries.has(key)) return;
    const entry: Entry = { key, turn, phase: "armed", ctx: null, delayTimer: null, retireTimer: null, capTimer: null, noticeOver: false, retract: null, sending: null };
    entry.delayTimer = this.scheduler.set(() => this.fire(entry), this.delayMs);
    entry.retireTimer = this.scheduler.set(() => { void this.retire(entry); }, this.retireMs);
    entry.capTimer = this.scheduler.set(() => { void this.finish(entry, "cap"); }, this.capMs);
    this.entries.set(key, entry);
    const resolve = this.options.resolve;
    if (!resolve) return;
    // Once per turn, never per tick. A turn that ended before the answer came back has nothing to join.
    void resolve(turn).then((ctx) => {
      if (!ctx || this.stopped || this.entries.get(key) !== entry) return;
      entry.ctx = ctx;
      this.join(entry);
    }).catch(() => undefined);
  }

  private fire(entry: Entry): void {
    // Cleared and replaced by a later arm, or already settled: nothing to say.
    if (this.stopped || this.entries.get(entry.key) !== entry || entry.phase !== "armed" || entry.noticeOver) return;
    entry.phase = "sending";
    entry.sending = (async () => {
      try {
        const delivery = await this.options.deliver(entry.turn);
        entry.retract = delivery?.retract ?? null;
        this.options.log?.(delivery ? "shown" : "skipped", entry.ctx);
      } catch {
        entry.retract = null;
        this.options.log?.("failed", entry.ctx);
      }
    })().then(async () => {
      // The answer overtook the interim: take it back now that there is something to take back.
      if (entry.noticeOver) { await this.takeBack(entry); return; }
      entry.phase = "shown";
    });
  }

  private async takeBack(entry: Entry): Promise<void> {
    const retract = entry.retract;
    entry.retract = null;
    if (!retract) return;
    try {
      await retract();
      this.options.log?.("retracted", entry.ctx);
    } catch {
      this.options.log?.("failed", entry.ctx);
    }
  }

  /** The notice's own ceiling: it is taken back (or never sent). The turn, and its working indicator, go on to the cap. */
  private async retire(entry: Entry): Promise<void> {
    if (this.entries.get(entry.key) !== entry || entry.noticeOver) return;
    entry.noticeOver = true;
    this.scheduler.clear(entry.delayTimer);
    this.scheduler.clear(entry.retireTimer);
    if (entry.phase === "shown") await this.takeBack(entry);
  }

  /** Ends one turn, whatever phase it is in. Never throws. */
  private async finish(entry: Entry, reason: WorkingStop): Promise<void> {
    if (this.entries.get(entry.key) !== entry) return;
    this.entries.delete(entry.key);
    this.scheduler.clear(entry.delayTimer);
    this.scheduler.clear(entry.retireTimer);
    this.scheduler.clear(entry.capTimer);
    entry.noticeOver = true;
    // Still being sent: the send's own continuation takes it back. Armed: nothing went out. Shown: take it back now.
    await Promise.all([entry.phase === "shown" ? this.takeBack(entry) : Promise.resolve(), this.leave(entry, reason)]);
  }

  // ── the working indicator ────────────────────────────────────────────────────────────────────────────

  private join(entry: Entry): void {
    const ctx = entry.ctx;
    if (!ctx || !this.options.pulse || !this.renewMs[ctx.platform]) return;
    const chatId = entry.turn.chatId;
    const existing = this.works.get(chatId);
    if (existing) { existing.turns.add(entry); return; }
    const work: Work = { chatId, ctx, turns: new Set([entry]), timer: null, active: true, busy: false, failures: 0, pulses: 0 };
    this.works.set(chatId, work);
    this.options.logWorking?.("started", { ctx, pulses: 0 });
    void this.tick(work);
  }

  /** One tick, and the next one chained after it: ticks never overlap and a slow call pushes the next back instead of piling up. */
  private async tick(work: Work): Promise<void> {
    work.timer = null;
    if (!work.active || work.busy) return;
    work.busy = true;
    let result: "ok" | "failed";
    try { result = await this.options.pulse!(work.chatId, work.ctx); } catch { result = "failed"; }
    work.busy = false;
    // The last turn ended while the tick was in the air: what it put up is taken down again, after it.
    if (!work.active) { await this.stopQuietly(work); return; }
    if (result === "ok") {
      work.pulses += 1;
      work.failures = 0;
    } else {
      work.failures += 1;
      if (work.failures >= WORKING_FAILURES_MAX) {
        work.active = false;
        this.options.logWorking?.("stopped", { ctx: work.ctx, reason: "failures", pulses: work.pulses });
        await this.stopQuietly(work);
        return;
      }
    }
    work.timer = this.scheduler.set(() => { void this.tick(work); }, this.renewMs[work.ctx.platform]!);
  }

  private async stopQuietly(work: Work): Promise<void> {
    try { await this.options.stopPulse?.(work.chatId, work.ctx); } catch { /* cosmetic */ }
  }

  /** A turn leaves its chat's ticker; the last one out stops it. */
  private async leave(entry: Entry, reason: WorkingStop): Promise<void> {
    const work = this.works.get(entry.turn.chatId);
    if (!work || !work.turns.delete(entry) || work.turns.size > 0) return;
    this.works.delete(work.chatId);
    this.scheduler.clear(work.timer);
    work.timer = null;
    const wasActive = work.active;
    work.active = false;
    if (!wasActive) return; // already stopped for its failures, and already said so
    this.options.logWorking?.("stopped", { ctx: work.ctx, reason, pulses: work.pulses });
    await this.stopQuietly(work);
  }

  /**
   * The companion's `send` for this chat: ends the turn it names, or - the gateway named none, or one the relay does not hold - every
   * turn of the chat (an interim left up is worse than one never shown). Resolves once what was shown has been taken back.
   */
  async settle(chatId: string, replyTo?: string): Promise<void> {
    if (this.entries.size === 0) return;
    const named = replyTo !== undefined ? this.entries.get(InterimNotices.keyOf(chatId, replyTo)) : undefined;
    const targets = named ? [named] : [...this.entries.values()].filter((entry) => entry.turn.chatId === chatId);
    await Promise.all([
      ...targets.map((entry) => this.finish(entry, "settled")),
      // ANY real send for the chat takes its ticker down, even while another turn of the chat has had no send of its own. A message that
      // Hermes interrupted or folded into the next one is never answered by name (the answer names the later one), and a ticker held for
      // it would run to the cap with Hermes' own pings swallowed. Once it is down Hermes' pings are forwarded again, so a turn that IS
      // still being worked on keeps its native "typing..." from the companion itself, as it did before this indicator existed.
      this.dropTicker(chatId, "settled"),
    ]);
  }

  /**
   * Ends ONLY the turn this reply names: its notice, its retire timer and its cap, and its place in the chat's ticker (the ticker itself
   * runs on while another turn is on it). For a reply about a message Hermes REFUSED while another turn runs: that message will never be
   * answered, so its "checking" must not fire after the running turn is answered, and the turn that is running is not the one named. A
   * reply that names a turn the relay does not hold ends nothing. A reply that names NO turn (Telegram forum topics carry no reply_to)
   * ends the chat's NEWEST armed turn - the refused message came after the one that is running - and only when the chat has two or more:
   * with one it cannot say whether that one is the refused message or the running turn, so nothing is ended.
   */
  async settleNamed(chatId: string, replyTo?: string): Promise<void> {
    if (replyTo !== undefined) {
      const named = this.entries.get(InterimNotices.keyOf(chatId, replyTo));
      if (named) await this.finish(named, "settled");
      return;
    }
    const ofChat = [...this.entries.values()].filter((entry) => entry.turn.chatId === chatId);
    if (ofChat.length >= 2) await this.finish(ofChat[ofChat.length - 1]!, "settled");
  }

  /** The chat's ticker stops now, whatever turns of the chat are still held; their notices and caps are untouched. */
  private async dropTicker(chatId: string, reason: WorkingStop): Promise<void> {
    const work = this.works.get(chatId);
    if (!work) return;
    this.works.delete(chatId);
    this.scheduler.clear(work.timer);
    work.timer = null;
    work.turns.clear();
    const wasActive = work.active;
    work.active = false;
    if (!wasActive) return;
    this.options.logWorking?.("stopped", { ctx: work.ctx, reason, pulses: work.pulses });
    await this.stopQuietly(work);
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
    await Promise.race([Promise.all(all.map((entry) => this.finish(entry, "shutdown"))), bound]);
    this.scheduler.clear(giveUp);
    for (const work of this.works.values()) { this.scheduler.clear(work.timer); work.active = false; }
    this.works.clear();
    this.entries.clear();
  }
}
