/**
 * Failed-key limiter for the shared admin key and the operator key (owner dashboard F8, docs/specs/sprint-10/x-owner-f8-admin-housekeeping.md,
 * section 4 rule 6). Ten WRONG keys from one client address inside a minute, and that address is answered 429 for the rest of the minute,
 * right key or not.
 *
 *   - ONLY A WRONG KEY COUNTS. A right key never does, so a monitor that polls with the right key can never trip it. A request with no key
 *     (or an empty one) is not a guess and is not counted either: it keeps its existing 401, and counting it would let anyone who can
 *     reach the route lock out an address that never guessed anything.
 *   - THE ADDRESS IS WHATEVER THE CALLER GIVES US (`request.ip`). The app builds Fastify with `trustProxy` only when the profile lists
 *     the proxies in front of it, so a header the client sets never names its own address. With no `trust_proxy` every caller behind the
 *     portal's proxy shares one address, and so one budget: ten wrong keys from anyone then lock the real key out for the rest of the minute.
 *     That is why the runbook sets `public_api.trust_proxy` with the owner block.
 *   - IN MEMORY AND BOUNDED. One entry per address that has failed at least once, at most `maxEntries`; a new address in a full map first
 *     drops entries whose minute is over, then the OLDEST one. A flood of distinct addresses therefore cannot grow the process, and cannot
 *     refuse a new address; the cost is that such a flood can make the map forget an address that was close to its limit.
 *   - A RESTART FORGETS. That is a minute of leniency at worst, and the key itself is the credential.
 *   - NOTHING HERE SEES A KEY. `recordFailure` and `isBlocked` take the address only, so no line this file could write could carry a key
 *     or part of one, and it writes none.
 *   - THE CLOCK IS INJECTABLE for tests; the default reads `Date.now()` at each call (not a captured reference), so a mocked clock works.
 */
export interface KeyAttemptLimiter {
  /** True once this address has used up its failures for the current window. Does not count anything. */
  isBlocked(address: string): boolean;
  /** Counts one wrong key from this address. */
  recordFailure(address: string): void;
  /** Whole seconds until this address's window ends (at least 1), for a Retry-After header. */
  retryAfterSeconds(address: string): number;
  /** How many addresses are held (tests: proves the bound). */
  size(): number;
}

export interface KeyAttemptLimiterOptions {
  /** Wrong keys allowed per window; the next request after this many is refused. Default 10. */
  maxFailures?: number;
  /** Window length in milliseconds, from the first failure of the window. Default 60 000. */
  windowMs?: number;
  /** Most addresses held at once. Default 4096. */
  maxEntries?: number;
  now?: () => number;
}

export const KEY_ATTEMPT_MAX_FAILURES = 10;
export const KEY_ATTEMPT_WINDOW_MS = 60_000;
export const KEY_ATTEMPT_MAX_ENTRIES = 4096;

export function createKeyAttemptLimiter(options: KeyAttemptLimiterOptions = {}): KeyAttemptLimiter {
  const maxFailures = options.maxFailures ?? KEY_ATTEMPT_MAX_FAILURES;
  const windowMs = options.windowMs ?? KEY_ATTEMPT_WINDOW_MS;
  const maxEntries = options.maxEntries ?? KEY_ATTEMPT_MAX_ENTRIES;
  const now = options.now ?? (() => Date.now());
  // Map iteration order is insertion order, and an entry is only ever inserted when its window starts, so the first entry is the oldest.
  const entries = new Map<string, { failures: number; endsAt: number }>();

  const live = (address: string, at: number): { failures: number; endsAt: number } | undefined => {
    const entry = entries.get(address);
    if (!entry) return undefined;
    if (entry.endsAt <= at) { entries.delete(address); return undefined; }
    return entry;
  };

  return {
    isBlocked(address) {
      const entry = live(address, now());
      return entry !== undefined && entry.failures >= maxFailures;
    },
    recordFailure(address) {
      const at = now();
      const entry = live(address, at);
      if (entry) { entry.failures += 1; return; }
      if (entries.size >= maxEntries) {
        for (const [key, held] of entries) if (held.endsAt <= at) entries.delete(key);
        while (entries.size >= maxEntries) {
          const oldest = entries.keys().next();
          if (oldest.done) break;
          entries.delete(oldest.value);
        }
      }
      entries.set(address, { failures: 1, endsAt: at + windowMs });
    },
    retryAfterSeconds(address) {
      const entry = entries.get(address);
      return entry ? Math.max(1, Math.ceil((entry.endsAt - now()) / 1000)) : 1;
    },
    size: () => entries.size,
  };
}
