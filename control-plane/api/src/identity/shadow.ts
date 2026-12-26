/**
 * THE SHADOW OF THE OLD WRITERS AND THE DUAL READ (single-message-identity project, PR 3 of 8; spec section 7 step 3).
 *
 * The old write sites (the presence note, the two claim writers, Release, "not a member", the site sync, the roster clean-ups) still do
 * exactly what they did. After each one has finished, they hand the same fact to this module, which writes it to `trip_identities` through
 * `write.ts` ONLY when the trip's `single_identity` switch is on. The old resolvers still answer; where they are wired (dispatch, the relay
 * server, the WhatsApp poller) `wrapResolver` returns the OLD answer unchanged and, with the switch on, ALSO asks the new resolver and logs
 * the difference, by kind only.
 *
 * THE PROMISE TO THE OLD PATH, and what it is NOT. Nothing here throws (a log sink that throws is swallowed too), and nothing here is awaited by
 * an old path: every method queues one background task and returns. A failure in the new path (a missing table, a unique violation, a refused
 * CHECK, a switch that cannot be read) is one log line of FIXED WORDS (an operation name, an outcome kind, a SQLSTATE) and nothing else: never
 * a sender key, a username, a name or a driver message (a 23505 detail prints the key). The old path's RESULT is the same whether this module
 * works, fails or does not exist. Its TIMING is not promised to be untouched: the new path shares the old path's connection pool, so it is
 * BOUNDED instead: at most two shadow tasks run at once per pool (the other connections stay for the old path), tasks of one trip run one at
 * a time and in order, an in-flight switch read is shared, and a queue that grows past its limit drops the newest task with one fixed log
 * line (a shadow write lost is repaired by the PR 4 backfill; an old path stalled is not repaired by anything).
 * Always called AFTER the old path's own COMMIT and on the pool, never on the old transaction's client: a database error on that client
 * would abort the old transaction, and a second connection taking the per-trip lock inside it would wait on it.
 *
 * SWITCH OFF costs one cached switch read per trip per 30 seconds (the cache `presence.ts` already uses for its own switch), and writes and
 * reads nothing else. The cache is per pool, so two databases never share an answer; the price is that a switch takes up to half a minute to
 * reach a running relay.
 */
import type pg from "pg";
import { featureEnabled } from "../feature-switches.js";
import { structuredLog } from "../redaction.js";
import { scheduleIdentityMirrorPush } from "./mirror.js";
import {
  SENDER_KEY_SHAPES, SINGLE_IDENTITY_SWITCH, shadowCompare, shadowLogLine,
  type DecidedBy, type IdentityChannel, type OldResolverPerson,
} from "./resolve.js";
import {
  clearLink, followSiteDecision, ignoreSender, markLeft, reconcileRoster, recordSighting, setAccountLink, setIdentity,
  type SetInput, type WriteOptions, type WriteOutcome,
} from "./write.js";

export const SHADOW_SWITCH_CACHE_MS = 30_000;
/** A difference already logged for the same sender is not logged again for this long (a chatty group would repeat it on every message). */
export const SHADOW_DIFF_REPEAT_MS = 10 * 60_000;
const MAX_REMEMBERED = 5000;

export interface ShadowContext {
  log?: (line: string) => void;
  now?: () => number;
}

/** At most this many shadow tasks run at once per pool; the rest wait (a pool has 10 connections by default, and the old path needs its own). */
export const SHADOW_MAX_ACTIVE = 2;
/** One TRIP's waiting tasks beyond this are dropped (the newest first; one fixed log line): a chatty trip cannot fill the queue for the others. */
export const SHADOW_MAX_QUEUED = 2000;
/** The whole queue of a pool beyond this drops the newest task too: twice one trip's limit, so a second trip still has room when one is full. */
export const SHADOW_MAX_QUEUED_TOTAL = 2 * SHADOW_MAX_QUEUED;

interface SwitchCache { values: Map<string, { on: boolean; until: number }>; pending: Map<string, Promise<boolean>> }
interface Work { trip: string; run: () => Promise<void>; done: () => void }
interface Queue { active: number; busy: Set<string>; waiting: Work[] }

const switchCaches = new WeakMap<object, SwitchCache>();
const queues = new WeakMap<object, Queue>();
const diffLogged = new Map<string, number>();
const inFlight = new Set<Promise<void>>();

/** Starts the waiting tasks that may start: fewer than the limit running, and none of the task's trip running already. */
function pump(queue: Queue): void {
  while (queue.active < SHADOW_MAX_ACTIVE) {
    const at = queue.waiting.findIndex((work) => !queue.busy.has(work.trip));
    if (at < 0) return;
    const [work] = queue.waiting.splice(at, 1) as [Work];
    queue.active += 1;
    queue.busy.add(work.trip);
    void work.run().finally(() => { queue.active -= 1; queue.busy.delete(work.trip); work.done(); pump(queue); });
  }
}

/** Waits for every background shadow task started so far (tests; the relay never waits). */
export async function shadowSettled(): Promise<void> {
  while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
}

/** Forgets the remembered switch answers of one pool and the repeat-suppression of the diff log (a test, a switch change). */
export function resetShadowCaches(db?: object): void {
  if (db) switchCaches.delete(db);
  diffLogged.clear();
}

const errorCode = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
  return error instanceof Error && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : "UNKNOWN";
};

export class IdentityShadow {
  private readonly log: (line: string) => void;
  private readonly now: () => number;

  constructor(private readonly db: pg.Pool, ctx: ShadowContext = {}) {
    this.log = ctx.log ?? (() => {});
    this.now = ctx.now ?? Date.now;
  }

  /** One log line; a sink that throws is the sink's problem, never the caller's (and never an unhandled rejection). */
  private say = (line: string): void => { try { this.log(line); } catch { /* the log is not the shadow's to repair */ } };

  /** Whether a switch is on for a trip, remembered for half a minute; one read at a time per (trip, name). Never throws; anything unreadable is off. */
  async switchOn(tripId: string, name: string): Promise<boolean> {
    let cache = switchCaches.get(this.db);
    if (!cache) { cache = { values: new Map(), pending: new Map() }; switchCaches.set(this.db, cache); }
    const key = `${tripId}\u0000${name}`;
    const at = this.now();
    const hit = cache.values.get(key);
    if (hit && hit.until > at) return hit.on;
    const reading = cache.pending.get(key);
    if (reading) return reading;
    const { values, pending } = cache;
    const read = (async () => {
      let on = false;
      try { on = await featureEnabled(this.db, tripId, name, this.say); } catch { on = false; }
      values.set(key, { on, until: at + SHADOW_SWITCH_CACHE_MS });
      while (values.size > MAX_REMEMBERED) values.delete(values.keys().next().value as string);
      return on;
    })().finally(() => { pending.delete(key); });
    pending.set(key, read);
    return read;
  }

  private options(): WriteOptions {
    return { log: this.say, switchOn: (tripId, name) => this.switchOn(tripId, name) };
  }

  /** Queues one background task for a trip; its outcome and any failure become one fixed line. Returns at once (the old path never waits for it). */
  private background(op: string, tripId: string, task: () => Promise<WriteOutcome | number | void>): void {
    // The switch AS IT IS WHEN THE OLD PATH HANDS THE FACT OVER, resolved now (a cache hit, or one read started now) and not when the task
    // finally runs: a task queued while the switch was off describes a moment the switch did not cover, and running it after the switch is on
    // (behind a slow task, after a backfill) would apply a stale fact over what the backfill and the live writers have decided since.
    const onWhenQueued = this.switchOn(tripId, SINGLE_IDENTITY_SWITCH);
    void onWhenQueued.catch(() => undefined);
    let queue = queues.get(this.db);
    if (!queue) { queue = { active: 0, busy: new Set(), waiting: [] }; queues.set(this.db, queue); }
    if (queue.waiting.length >= SHADOW_MAX_QUEUED_TOTAL || queue.waiting.filter((work) => work.trip === tripId).length >= SHADOW_MAX_QUEUED) { this.say(structuredLog("warn", "identity.shadow_dropped", { op })); return; }
    let done!: () => void;
    const finished = new Promise<void>((resolve) => { done = resolve; });
    inFlight.add(finished);
    void finished.then(() => { inFlight.delete(finished); });
    queue.waiting.push({
      trip: tripId,
      done,
      run: async () => {
        try {
          // Not in the caller's own tick: the old path returns its answer first, and ours never starts inside its synchronous run.
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (!(await onWhenQueued.catch(() => false))) { this.say(structuredLog("info", "identity.shadow_skipped", { op, reason: "switch_off_when_queued" })); return; }
          const out = await task();
          // A row changed: the site's mirror follows (debounced, after this task's own commit, outside the trip lock; a no-op where no mirror is configured).
          if (out && typeof out === "object" && out.kind === "written") scheduleIdentityMirrorPush(this.db, tripId);
          if (out && typeof out === "object") {
            // Fixed words only: the kind, and the reason where there is one. A diverged legitimate claim leaves a trace without a key or a name.
            if (out.kind === "taken" || out.kind === "rejected") {
              this.say(structuredLog("warn", "identity.shadow_write_refused", { op, outcome: out.kind, ...(out.kind === "rejected" ? { reason: out.reason } : {}) }));
            } else if (out.kind === "superseded" && out.reason === "removed") {
              this.say(structuredLog("warn", "identity.shadow_write_refused", { op, outcome: out.kind, reason: out.reason }));
            }
          }
        } catch (error) {
          this.say(structuredLog("warn", "identity.shadow_write_failed", { op, safe_error_code: errorCode(error) }));
        }
      },
    });
    pump(queue);
  }

  // ── the writes (each is the shadow of one old write site) ────────────────────────────────────────────────────────────

  sighting(tripId: string, channel: IdentityChannel, senderKey: string, input: { at: Date; displayName?: string | null; photo?: boolean }): void {
    this.background("sighting", tripId, () => recordSighting(this.db, tripId, channel, senderKey, input, this.options()));
  }

  /**
   * A signed-in site user wrote in the trip's web chat (single-message-identity PR 5, owner decision 4). The sender key is the relay's HMAC of the
   * user; the username is the site SESSION's, never anything in the message. ONE background task: the row is named FIRST (`setIdentity`: via
   * `site_login`, decided by `system`, the lowest rank, so it never overrides an organizer or a person's own decision and the writers' removal guard
   * applies), and the sighting is recorded only if the naming was not refused (`recordSighting` has no removal guard of its own: a removed member
   * with a live session must not get a row from it). No prompt, no claim, nothing sent to anyone.
   */
  webSighting(tripId: string, senderKey: string, username: string, at: Date): void {
    this.background("web_sighting", tripId, async () => {
      const named = await setIdentity(this.db, tripId, "web", senderKey, { username, decidedBy: "system", verifiedVia: "site_login", at }, this.options());
      if (named.kind === "disabled" || named.kind === "rejected" || named.kind === "taken" || (named.kind === "superseded" && named.reason === "removed")) return named;
      const seen = await recordSighting(this.db, tripId, "web", senderKey, { at }, this.options());
      return named.kind === "written" ? named : seen;
    });
  }

  left(tripId: string, channel: IdentityChannel, senderKey: string): void {
    this.background("left", tripId, () => markLeft(this.db, tripId, channel, senderKey, this.options()));
  }

  /** A claim, an assign or (`username: null`) a Release / an unblock. */
  set(tripId: string, channel: IdentityChannel, senderKey: string, input: SetInput): void {
    this.background("set", tripId, () => setIdentity(this.db, tripId, channel, senderKey, input, this.options()));
  }

  /** The old path deleted this sender's person link (a rebind by code, a dashboard Remove, an ended membership): the sender is undecided again. */
  clear(tripId: string, channel: IdentityChannel, senderKey: string): void {
    const queuedAt = new Date(this.now());
    this.background("clear", tripId, () => clearLink(this.db, tripId, channel, senderKey, { ...this.options(), notDecidedAfter: queuedAt }));
  }

  /** A dashboard code redeemed in a private chat by an ACCOUNT with no roster traveller to name (the owner's own "me" link). */
  accountLink(tripId: string, senderKey: string, input: { accountUserId: string; at: Date; displayName?: string | null }): void {
    const queuedAt = new Date(this.now());
    this.background("account_link", tripId, () => setAccountLink(this.db, tripId, senderKey, input, { ...this.options(), notDecidedAfter: queuedAt }));
  }

  ignore(tripId: string, channel: IdentityChannel, senderKey: string, decidedBy: DecidedBy, at: Date = new Date(this.now())): void {
    this.background("ignore", tripId, () => ignoreSender(this.db, tripId, channel, senderKey, { decidedBy, at }, this.options()));
  }

  /** What the trip site's Photo senders page says about one WhatsApp sender (the sweep, and the organizer opening the list). */
  siteSender(tripId: string, sender: { ref: string; username: string | null; ignored: boolean }): void {
    this.background("site", tripId, () => followSiteDecision(this.db, tripId, sender.ref, { username: sender.username, ignored: sender.ignored }, new Date(this.now()), this.options()));
  }

  /** A traveller no longer on the site's roster. */
  reconcile(tripId: string, channel: IdentityChannel, vias: readonly string[], roster: readonly string[]): void {
    this.background("reconcile", tripId, () => reconcileRoster(this.db, tripId, channel, vias, roster, this.options()));
  }

  // ── the dual read ────────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Wraps an OLD resolver. The caller gets the old answer, exactly as the old resolver gave it, and an old resolver that throws throws the same
   * error (nothing is caught for it). With the switch on, the new resolver is ALSO asked, in the background, for the same sender, and a difference
   * is logged by kind only (`shadowLogLine`). A sender id whose shape does not belong to `channel` is not compared (a Telegram resolver is asked
   * about `wa_` ids and answers nobody by design).
   */
  wrapResolver<T extends OldResolverPerson>(
    channel: IdentityChannel,
    old: (tripId: string, senderId: string) => Promise<T | null>,
  ): (tripId: string, senderId: string) => Promise<T | null> {
    return async (tripId, senderId) => {
      const answer = await old(tripId, senderId);
      this.compare(channel, tripId, senderId, answer);
      return answer;
    };
  }

  private compare(channel: IdentityChannel, tripId: string, senderId: string, answer: OldResolverPerson | null): void {
    if (typeof senderId !== "string" || !SENDER_KEY_SHAPES[channel].test(senderId)) return;
    this.background("compare", tripId, async () => {
      if (!(await this.switchOn(tripId, SINGLE_IDENTITY_SWITCH))) return;
      const diff = await shadowCompare(this.db, tripId, channel, senderId, answer, { log: this.say });
      const line = shadowLogLine(diff);
      if (!line) return;
      const key = `${tripId}\u0000${senderId}\u0000${diff.kinds.join(",")}\u0000${diff.newReason ?? ""}`;
      const at = this.now();
      const last = diffLogged.get(key);
      if (last !== undefined && at - last < SHADOW_DIFF_REPEAT_MS) return;
      diffLogged.delete(key);
      diffLogged.set(key, at);
      while (diffLogged.size > MAX_REMEMBERED) diffLogged.delete(diffLogged.keys().next().value as string);
      this.say(line);
    });
  }
}

export const identityShadow = (db: pg.Pool, ctx: ShadowContext = {}): IdentityShadow => new IdentityShadow(db, ctx);
