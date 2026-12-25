/**
 * Usage limits, the relay's half (docs/specs/sprint-10/x-owner-f4-strategy-profiles.md sections 3 and 4): before a call starts, is
 * the person or the trip over a limit, and if so does the call stop, or is it served by a cheaper chain?
 *
 * The store (strategy-profiles.ts) says what applies and what was used; this decides. The switchable runner asks it at the top of
 * `run` (model-task-settings.ts `RunLimits`), and the companion gate asks `decideService` before a turn is handed over.
 *
 * THE CHOICES THAT ARE NOT IN THE SPEC, written down:
 *  - A limit is REACHED at `used >= amount` (and a stop amount at `used >= stopAmount`). "From the amount on" is what the spec says of
 *    a switch ("at the stop amount"); a limit of 1000 tokens that stops at 1001 would let the person spend what the owner said not to.
 *  - Several limits reached at once: a stop beats a switch (rule 9). Among stops the one that tells the person the longest truth wins:
 *    a month before a day ("continue tomorrow" would be false if the month is also spent), then the narrower scope (person over trip,
 *    a named service over `all`). Every stop reached is recorded and counts the call as refused; only the winner's event is returned,
 *    so the person gets one message. Among switches only the winner (the same scope order) is served and recorded; a switch a stop
 *    beat is not recorded as reached.
 *  - A call whose service is not one of the four the relay gates (plan review, the interview sidecar, enrichment, Hermes one-shots) is
 *    never stopped or switched, whatever the limits say: they are counted under `all`, not gated by it (spec section 4).
 *  - With the usage ledger off in this process the gate reads nothing and allows: the table holds only what an earlier run wrote, and
 *    a total built on part of the usage must never stop anybody (AC-F4-3). The pages say so from `ledger_on`.
 *  - A usage read that fails or takes over 2 seconds answers `allow`, never `stop` and never zero (F4-5), and says why (the reason
 *    word the relay writes with its enforcement state). The failure is remembered for a short while so a broken ledger costs one
 *    wait, not one per call: the group judge's whole call is 3 seconds.
 *  - A stop whose event could not be recorded is still a stop, with no event id. Nobody is told in that case: the person's message is
 *    claimed on the event, and with no event there is no once-only to hold it to. Silence is the safe side of that.
 */
import { structuredLog } from "./redaction.js";
import { serviceForTask } from "./usage-ledger.js";
import {
  limitKeyOf, loadStrategy, recordLimitEvent, resolveFor, usageTotals, usedOf, writeEnforcementState,
  type AppliedLimit, type LimitAction, type LimitPeriod, type Strategy, type UsageTotals,
} from "./strategy-profiles.js";
import { SWITCHABLE_TASKS, type BindingWho, type LimitDecision, type ProfileChains, type RunLimits, type TaskBinding } from "./model-task-settings.js";
import type pg from "pg";

/** How long one subject's totals are trusted. The spec's rule 5: a limit can be passed by what is used in this time. */
export const USAGE_CACHE_MS = 30_000;
/** How long a failed read is remembered. Shorter: a database that came back should be noticed soon. */
export const USAGE_FAILURE_MS = 10_000;
/** A read slower than this answers `allow`. */
export const USAGE_READ_TIMEOUT_MS = 2_000;
/** Subjects held at once; the oldest goes first. */
export const USAGE_CACHE_ENTRIES = 500;

/** The ledger services a limit can stop or switch (spec section 4). The others are only ever counted. */
const GATED_SERVICES: ReadonlySet<string> = new Set(["relay.interpret", "relay.extract", "relay.vision", "relay.judge"]);

export const USAGE_READ_FAILED = "usage_read_failed";
export const USAGE_READ_TIMEOUT = "usage_read_timeout";

export interface LimitGate extends RunLimits {
  /** Replace the strategy in force. Affects calls that START after this. */
  applyStrategy(strategy: Strategy): void;
  /** The companion's turn (F4-7): a per-trip limit on `companion` or `all`, stop only. */
  decideService(service: string, who: BindingWho, now: Date): Promise<LimitDecision>;
  /** The latest reason a limit could not be checked since the last call to this, and forget it. */
  takeReason(): string | null;
}

export interface LimitGateOptions {
  /** Whether the usage ledger is on in this process. Off: nothing is read, nothing is stopped. */
  ledgerOn: () => boolean;
  log?: (line: string) => void;
  /** Tests: shorter clocks. */
  readTimeoutMs?: number;
  /** Tests: where the totals come from. */
  totals?: (subject: "user" | "trip", id: string, now: Date) => Promise<UsageTotals>;
}

/** `resolveFor(...).chains`, in the shape the switchable runner takes. */
export const profileChainsOf: ProfileChains = (strategy, who) => resolveFor(strategy, who).chains;

/** Every chain a strategy can put a call on, for the codex isolation probe: profile chains and limit switch chains. */
export function strategyChains(strategy: Strategy): Map<string, TaskBinding> {
  const out = new Map<string, TaskBinding>();
  for (const profile of strategy.profiles.values()) {
    for (const task of SWITCHABLE_TASKS) {
      const binding = profile.chains[task];
      if (binding) out.set(`profile:${profile.id}:${task}`, binding);
    }
    for (const limit of profile.limits) if (limit.switchChain) out.set(`profile:${profile.id}:limit:${limitKeyOf(limit)}`, limit.switchChain);
  }
  for (const [userId, limits] of strategy.accountLimits) {
    for (const limit of limits) if (limit.switchChain) out.set(`user:${userId}:limit:${limitKeyOf(limit)}`, limit.switchChain);
  }
  return out;
}

type Reached = { applied: AppliedLimit; action: "stop" | "switch"; used: number; estimated: boolean; amount: number };

const dayKey = (now: Date): string => now.toISOString().slice(0, 10);
const periodRank = (period: LimitPeriod): number => (period === "month" ? 0 : 1);
const subjectRank = (applied: AppliedLimit): number => (applied.limit.subject === "user" ? 0 : 1);
const serviceRank = (applied: AppliedLimit): number => (applied.limit.service === "all" ? 1 : 0);
const strongest = (a: Reached, b: Reached): number =>
  periodRank(a.applied.limit.period) - periodRank(b.applied.limit.period)
  || subjectRank(a.applied) - subjectRank(b.applied)
  || serviceRank(a.applied) - serviceRank(b.applied)
  || limitKeyOf(a.applied.limit).localeCompare(limitKeyOf(b.applied.limit));
const narrowest = (a: Reached, b: Reached): number =>
  subjectRank(a.applied) - subjectRank(b.applied)
  || serviceRank(a.applied) - serviceRank(b.applied)
  || periodRank(a.applied.limit.period) - periodRank(b.applied.limit.period)
  || limitKeyOf(a.applied.limit).localeCompare(limitKeyOf(b.applied.limit));

export function limitGate(db: Pick<pg.Pool, "query">, options: LimitGateOptions): LimitGate {
  const log = options.log ?? (() => {});
  const readTimeoutMs = options.readTimeoutMs ?? USAGE_READ_TIMEOUT_MS;
  const readTotals = options.totals ?? ((subject, id, now) => usageTotals(db, subject, id, now));
  let strategy: Strategy | undefined;
  let reason: string | null = null;
  const note = (word: string) => { reason = word; };

  // One entry per subject and UTC day: a read made before midnight is never served after it, whatever its age.
  interface Entry { at: number; failed: boolean; word: string; totals: Promise<UsageTotals | null> }
  const cache = new Map<string, Entry>();
  const fresh = (entry: Entry, now: Date): boolean => now.getTime() - entry.at < (entry.failed ? USAGE_FAILURE_MS : USAGE_CACHE_MS);

  const totalsFor = (subject: "user" | "trip", id: string, now: Date): Promise<UsageTotals | null> => {
    const key = `${subject}:${id}:${dayKey(now)}`;
    const have = cache.get(key);
    if (have && fresh(have, now)) {
      // A remembered failure is a failure again: the reason is said again, so the state the pages read stays true while it lasts.
      if (have.failed) note(have.word);
      return have.totals;
    }
    cache.delete(key);
    if (cache.size >= USAGE_CACHE_ENTRIES) {
      for (const [k, entry] of cache) if (!fresh(entry, now)) cache.delete(k);
      while (cache.size >= USAGE_CACHE_ENTRIES) cache.delete(cache.keys().next().value as string);
    }
    const entry: Entry = { at: now.getTime(), failed: false, word: USAGE_READ_FAILED, totals: Promise.resolve(null) };
    entry.totals = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const read = readTotals(subject, id, now);
        // A read that loses the race still settles later: its rejection must land somewhere.
        read.catch(() => {});
        const timeout = new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), readTimeoutMs);
          timer.unref?.();
        });
        const got = await Promise.race([read, timeout]);
        if (got === "timeout") {
          entry.failed = true;
          entry.word = USAGE_READ_TIMEOUT;
          note(USAGE_READ_TIMEOUT);
          return null;
        }
        return got;
      } catch {
        entry.failed = true;
        note(USAGE_READ_FAILED);
        return null;
      } finally {
        if (timer) clearTimeout(timer);
      }
    })();
    cache.set(key, entry);
    return entry.totals;
  };

  /** Which limits this call has reached, read from the totals of the person and the trip it is attributed to. */
  async function reached(service: string, who: BindingWho, now: Date, stopOnly: boolean): Promise<Reached[]> {
    if (!strategy) return [];
    const applying = resolveFor(strategy, who).limits.filter((applied) => applied.limit.service === service || applied.limit.service === "all");
    // Nothing applies: the cache and the database are not touched (AC-F4-1).
    if (applying.length === 0) return [];
    // A ledger that is off holds a part of the usage at best: nothing is stopped on it (AC-F4-3).
    if (!options.ledgerOn()) return [];
    const subjects = new Map<string, { subject: "user" | "trip"; id: string }>();
    for (const applied of applying) subjects.set(`${applied.limit.subject}:${applied.subjectId}`, { subject: applied.limit.subject, id: applied.subjectId });
    const read = new Map<string, UsageTotals | null>();
    await Promise.all([...subjects].map(async ([key, { subject, id }]) => { read.set(key, await totalsFor(subject, id, now)); }));
    const out: Reached[] = [];
    for (const applied of applying) {
      const totals = read.get(`${applied.limit.subject}:${applied.subjectId}`);
      // Unreadable: never a stop and never zero, only a limit that is not being checked (the reason is already noted).
      if (!totals) continue;
      const { limit } = applied;
      const use = usedOf(totals, limit, applied.unpricedUsdPerMillion);
      if (limit.atLimit === "stop") {
        if (use.used >= limit.amount) out.push({ applied, action: "stop", used: use.used, estimated: use.estimated, amount: limit.amount });
      } else if (limit.stopAmount !== undefined && use.used >= limit.stopAmount) {
        out.push({ applied, action: "stop", used: use.used, estimated: use.estimated, amount: limit.stopAmount });
      } else if (!stopOnly && use.used >= limit.amount) {
        // The companion's chain changes only through a rollout (F4-7), and the judge is never switched (F4-8): a switch limit on
        // `all` reaches either one at its stop amount alone.
        out.push({ applied, action: "switch", used: use.used, estimated: use.estimated, amount: limit.amount });
      }
    }
    return out;
  }

  /** The limit event, or null when it could not be written (said once per failure, reason only). */
  async function record(hit: Reached, who: BindingWho, now: Date, action: LimitAction, refused: boolean): Promise<string | null> {
    try {
      const { limit } = hit.applied;
      const event = await recordLimitEvent(db, {
        key: { service: limit.service, subject: limit.subject, unit: limit.unit, period: limit.period },
        subjectId: hit.applied.subjectId, now, action, amount: hit.amount, used: hit.used, estimated: hit.estimated,
        userId: who.userId ?? null, tripId: who.tripId ?? null, profileId: hit.applied.profileId, refused,
      });
      return event.id;
    } catch (error) {
      log(structuredLog("warn", "relay.limit_event_failed", { reason: String((error as { code?: string })?.code ?? "write_failed").slice(0, 40) }));
      return null;
    }
  }

  async function stopped(stops: Reached[], who: BindingWho, now: Date): Promise<LimitDecision> {
    const ordered = [...stops].sort(strongest);
    const ids = await Promise.all(ordered.map((hit) => record(hit, who, now, "stop", true)));
    return { kind: "stop", eventId: ids[0] ?? null, period: ordered[0]!.applied.limit.period };
  }

  return {
    applyStrategy(next) {
      strategy = next;
    },
    takeReason() {
      const out = reason;
      reason = null;
      return out;
    },
    async decide(task, who, now, canBuild) {
      const service = serviceForTask(task);
      if (!GATED_SERVICES.has(service)) return { kind: "allow" };
      const hits = await reached(service, who, now, service === "relay.judge");
      const stops = hits.filter((hit) => hit.action === "stop");
      if (stops.length > 0) return stopped(stops, who, now);
      const winner = hits.filter((hit) => hit.action === "switch").sort(narrowest)[0];
      if (!winner) return { kind: "allow" };
      const binding = winner.applied.limit.switchChain!;
      // A chain that cannot be built here (no key, an unknown runner): the call is served as usual and the limit says it is not enforced.
      if (canBuild && !canBuild(binding)) {
        await record(winner, who, now, "unenforced", false);
        return { kind: "allow" };
      }
      await record(winner, who, now, "switch", false);
      return { kind: "switch", binding };
    },
    async decideService(service, who, now) {
      // Only the companion has a turn of its own, and only a trip's limit reaches it: it has no person (F4-7).
      if (service !== "companion" || !who.tripId) return { kind: "allow" };
      const stops = (await reached(service, { tripId: who.tripId }, now, true)).filter((hit) => hit.action === "stop");
      return stops.length > 0 ? stopped(stops, { tripId: who.tripId }, now) : { kind: "allow" };
    },
  };
}

// ── The relay's refresh ──────────────────────────────────────────────────────

export const STRATEGY_PROFILES_SETTING = "STRATEGY_PROFILES_ENABLED";
export const STRATEGY_LOAD_FAILED = "strategy_load_failed";

/** Only `1` switches strategy profiles on. Anything else is off, and an unrecognised value is said (`unrecognized`). */
export function strategyProfilesSetting(env: NodeJS.ProcessEnv): { enabled: boolean; unrecognized: boolean } {
  const value = (env[STRATEGY_PROFILES_SETTING] ?? "").trim();
  return { enabled: value === "1", unrecognized: value !== "" && value !== "1" && value !== "0" };
}

export interface StrategyTickOptions {
  db: Pick<pg.Pool, "query">;
  /** `STRATEGY_PROFILES_ENABLED=1`. */
  enabled: boolean;
  /** The usage ledger is on in this process. */
  ledgerOn: boolean;
  /** Present exactly when `enabled`. */
  gate?: LimitGate;
  /** Receives every strategy that is about to be in force (the switchable runner's `applyStrategy`). */
  apply?: (strategy: Strategy) => void;
  /** The codex isolation check for every chain the strategy can put a call on (verifyCodexOverrides), run before `apply`. */
  verify?: (chains: ReadonlyMap<string, TaskBinding>) => Promise<void>;
  log: (line: string) => void;
  /** Tests. */
  load?: (db: Pick<pg.Pool, "query">) => Promise<Strategy>;
  report?: (db: Pick<pg.Pool, "query">, process: string, state: { enabled: boolean; ledgerOn: boolean; error?: string | null }) => Promise<void>;
}

/**
 * One step of the relay's 30-second refresh. Switched off it loads nothing and says only that (`enabled: false`) so the pages can say
 * that nothing is enforced. Switched on it loads the strategy and applies it to the gate and the runner, and a failed load keeps the
 * strategy already in force and says why. Either way it writes the relay's own word on whether limits are enforced; a failure to write
 * that is logged and changes nothing.
 */
export function strategyTick(options: StrategyTickOptions): () => Promise<void> {
  return async () => {
    let error: string | null = null;
    if (options.enabled && options.gate) {
      try {
        const next = await (options.load ?? defaultLoad)(options.db);
        await options.verify?.(strategyChains(next));
        options.gate.applyStrategy(next);
        options.apply?.(next);
      } catch (cause) {
        error = STRATEGY_LOAD_FAILED;
        warn(options, "relay.strategy_refresh_failed", { reason: String((cause as { code?: string })?.code ?? "read_failed").slice(0, 40) });
      }
      error = options.gate.takeReason() ?? error;
    }
    try {
      await (options.report ?? defaultReport)(options.db, "relay", { enabled: options.enabled, ledgerOn: options.ledgerOn, error });
    } catch (cause) {
      warn(options, "relay.limit_state_failed", { reason: String((cause as { code?: string })?.code ?? "write_failed").slice(0, 40) });
    }
  };
}

const warn = (options: StrategyTickOptions, event: string, fields: Record<string, unknown>) => options.log(structuredLog("warn", event, fields));

const defaultLoad = loadStrategy;
const defaultReport = writeEnforcementState;
