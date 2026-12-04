/**
 * Whether the relay is in the middle of a chat (#753).
 *
 * The relay has no single "turn in flight" record: a Telegram update is handled
 * in the poller (an interview router with model calls, a document reading, a
 * judge call parked in a chat's lane), a gateway's reply arrives on the
 * connector, and the WhatsApp and web loops queue work of their own. Anything
 * that wants to stop the process on its own (the document store self-restart,
 * `store-self-heal.ts`) needs one answer to "may I, right now?", so this is it.
 *
 * Three signals, all cheap, none of them a lock:
 *
 *  - `begin()` / the function it returns: a piece of work is open. The Telegram
 *    poller wraps each update and each parked judge call; the connector wraps
 *    each gateway op it is performing.
 *  - `hold(key, ttl)` / `release(key)`: a turn handed to a companion is open until the
 *    companion's reply for that chat comes back (or `ttl` passes). A companion can think
 *    for minutes with nothing in this process open and nothing sent, so a turn that is
 *    only "recent" for a minute would let the relay exit in the middle of it (#753 review).
 *  - `note()`: something just happened (a turn reached a gateway). The relay is
 *    "quiet" only after `quietMs` without one, which covers the seconds in which
 *    a companion is thinking and nothing in this process is open.
 *  - `addProbe(fn)`: a place that keeps its own queue (the WhatsApp lanes, the web
 *    rooms, the post-confirmation document readings) says whether it is busy.
 *
 * Exiting in the middle of a turn loses it: Telegram's offset moves when an update
 * is received, so a killed update is not redelivered (poller.ts, `judgeLanes`).
 * That is why a self-restart waits for quiet instead of firing on a timer.
 */
export class RelayActivity {
  private open = 0;
  /** Turns forwarded to a companion and not yet answered: key -> when the hold lapses. */
  private readonly held = new Map<string, number>();
  private lastAt: number;
  private readonly probes: Array<() => boolean> = [];

  constructor(private readonly now: () => number = Date.now) {
    // A process that has only just started has not been quiet for any time yet.
    this.lastAt = this.now();
  }

  /** Marks work open until the returned function is called (idempotent). */
  begin(): () => void {
    this.open += 1;
    this.lastAt = this.now();
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.open -= 1;
      this.lastAt = this.now();
    };
  }

  /**
   * A turn reached a companion for `key` (the chat): open until `release(key)`, or `ttlMs` at most. Holding the same key again
   * restarts its time, because a newer turn for the chat is a newer wait.
   */
  hold(key: string, ttlMs: number): void {
    this.held.set(key, this.now() + ttlMs);
    this.lastAt = this.now();
  }

  /** The companion answered for `key`. */
  release(key: string): void {
    this.held.delete(key);
    this.lastAt = this.now();
  }

  /** Something happened just now. */
  note(): void {
    this.lastAt = this.now();
  }

  /** A queue kept elsewhere. A probe that throws counts as busy: unknown is not idle. */
  addProbe(busy: () => boolean): void {
    this.probes.push(busy);
  }

  /** Open work right now, from `begin()` and from the probes. */
  busy(): boolean {
    if (this.open > 0) return true;
    for (const [key, until] of this.held) {
      if (until > this.now()) return true;
      this.held.delete(key);
    }
    for (const probe of this.probes) {
      try {
        if (probe()) return true;
      } catch {
        return true;
      }
    }
    return false;
  }

  /** Nothing open and nothing happening for `quietMs`. */
  idle(quietMs: number): boolean {
    return !this.busy() && this.now() - this.lastAt >= quietMs;
  }
}
