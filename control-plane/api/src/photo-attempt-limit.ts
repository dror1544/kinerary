/**
 * A small per-account limit on the two photo-library routes that make an outbound call to an address a person typed
 * (#699): connect (`POST /v1/photo-connections/immich`) and test (`POST /v1/photo-connections/:id/test`). Without it one
 * signed-in account could make the API hammer any address, or the library's own API, in a loop.
 *
 * The one place the numbers live. Attempts are counted, not successes: an attempt the library or the address guard
 * refuses spends allowance too, because the outbound call is the thing being bounded. Keyed by the session's user id
 * (never by IP), and only ever keyed after the session has been verified, so a caller cannot fill the map with junk keys.
 *
 * State is in this process's memory. A restart resets every account's count; that is accepted (the limit bounds a loop,
 * not a quota, and an account cannot cause a restart).
 */

/** Rolling window, in milliseconds, shared by both limits. */
export const PHOTO_ATTEMPT_WINDOW_MS = 10 * 60_000;
/** Connect attempts one account may make inside the window. */
export const PHOTO_CONNECT_ATTEMPT_LIMIT = 5;
/** Test attempts one account may make inside the window (a test is cheaper and a person re-checks more often). */
export const PHOTO_TEST_ATTEMPT_LIMIT = 10;

export type AttemptDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export interface PhotoAttemptLimiter {
  /**
   * Records one attempt for `userId` and says whether it may proceed. An attempt the limiter itself refuses is not
   * recorded, so Retry-After is honest: the oldest counted attempt leaving the window frees a slot.
   */
  admit(userId: string): AttemptDecision;
}

/** A true sliding window: the attempts of the last `windowMs`, oldest first, per user. */
export function createPhotoAttemptLimiter(
  limit: number,
  windowMs: number = PHOTO_ATTEMPT_WINDOW_MS,
  now: () => number = () => Date.now(),
): PhotoAttemptLimiter {
  const attempts = new Map<string, number[]>();
  return {
    admit(userId: string): AttemptDecision {
      const at = now();
      const cutoff = at - windowMs;
      // Forget what has aged out, for everyone, so the map holds only accounts that attempted inside the window.
      for (const [key, times] of attempts) {
        while (times.length > 0 && times[0]! <= cutoff) times.shift();
        if (times.length === 0) attempts.delete(key);
      }
      const times = attempts.get(userId) ?? [];
      if (times.length >= limit) {
        return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((times[0]! + windowMs - at) / 1000)) };
      }
      times.push(at);
      attempts.set(userId, times);
      return { allowed: true };
    },
  };
}
